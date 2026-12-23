// Unix-socket JSON-RPC server for a single session's daemon. One request is
// processed at a time so actions never interleave; a client that hangs up
// cancels its own; idle timeout and SIGTERM/SIGINT shut the engine down and
// remove the socket.

import { createConnection, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { appendFileSync, chmodSync, closeSync, rmSync, writeFileSync } from 'node:fs';
import type { CallContext, Engine, RpcRequest, RpcResponse, RpcResult } from '../core/types.ts';
import { errorKind, RastroError } from '../core/types.ts';
import { assertSocketPathFits, ensurePrivateDir, removeSocket, runtimeDir, sessionPaths } from '../core/paths.ts';
import { maskDeep, maskText, type SecretRegistry } from '../security/redact.ts';
import { assertMethodAllowed, type Policy } from '../security/policy.ts';
import { openPrivateLog } from '../core/files.ts';
import { VERSION } from '../version.ts';

export interface RunDaemonOptions {
  idleMs?: number;
  /** The same for a session on the person's own profile or browser. */
  borrowedIdleMs?: number;
  /** Called once the socket is listening, before any request is handled. */
  onListening?: () => void;
}

/** What this server uses of an engine beyond its methods. Optional: the
 * engines tests use do without. */
interface EngineHooks {
  setCall?(call: CallContext | undefined): void;
  takeNotice?(): string;
}

/** True when some process already serves this socket. */
function isServed(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createConnection(path);
    probe.on('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.on('error', () => resolve(false));
  });
}

function defaultIdleMs(): number {
  return Number(process.env.RASTRO_IDLE_MS) || 3_600_000;
}

/** Their browser cannot start while a session holds its profile. */
function defaultBorrowedIdleMs(): number {
  return Number(process.env.RASTRO_BORROWED_IDLE_MS) || 900_000;
}

function logLine(logPath: string, line: string): void {
  try {
    const fd = openPrivateLog(logPath);
    try {
      appendFileSync(fd, `${new Date().toISOString()} ${line}\n`);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Logging is best-effort; a failed write here must not crash the daemon.
  }
}

function toResponse(id: number, result: RpcResult): RpcResponse {
  return { id, ok: true, result, version: VERSION };
}

/** Last stop before anything leaves the daemon: a formatter that forgot to
 * mask is a bug here, not a leak. */
function scrub<T>(engine: Engine, value: T): T {
  const secrets = (engine as { secrets?: SecretRegistry }).secrets;
  return maskDeep(value, (text) => maskText(secrets ? secrets.mask(text) : text));
}

function errorResponse(id: number, err: unknown): RpcResponse {
  if (err instanceof RastroError) {
    return { id, ok: false, error: { message: err.message, hint: err.hint, kind: errorKind(err) }, version: VERSION };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { id, ok: false, error: { message, kind: errorKind(err) }, version: VERSION };
}

/**
 * Runs the daemon for `session` until idle timeout, `close`, or a termination
 * signal. Resolves once the socket is removed and the engine is shut down.
 */
export async function runDaemon(
  session: string,
  engine: Engine & { shutdown(): Promise<void> },
  opts: RunDaemonOptions = {},
): Promise<void> {
  const paths = sessionPaths(session);
  assertSocketPathFits(paths.socket);
  const idleMs = opts.idleMs ?? defaultIdleMs();
  const borrowedIdleMs = Math.min(idleMs, opts.borrowedIdleMs ?? defaultBorrowedIdleMs());
  const logPath = `${paths.root}/daemon.log`;

  ensurePrivateDir(paths.root);
  ensurePrivateDir(runtimeDir());
  // Two clients can still start two daemons (a start lock left by hand, an
  // older client that has none). The second must not take the socket away from
  // the first, which would live on with its browser and nobody to stop it.
  if (await isServed(paths.socket)) {
    await engine.shutdown();
    throw new RastroError(`session ${session} is already served by another daemon`);
  }
  removeSocket(paths.socket);

  // The pid is what makes a wedged daemon manageable: a socket that nobody
  // answers says nothing about whether a process is still holding a browser.
  writeFileSync(paths.pid, `${String(process.pid)}\n`, { mode: 0o600 });
  // And this is what makes it findable in `ps` without decoding an argv.
  process.title = `rastro[${session}]`;

  let idleTimer: ReturnType<typeof setTimeout>;
  let queue = Promise.resolve();
  let shuttingDown = false;
  let pending = 0;
  let lastUsed = Date.now();
  const hooks = engine as EngineHooks;

  await new Promise<void>((resolveListen, rejectListen) => {
    const server: Server = createServer((socket: Socket) => {
      socket.setEncoding('utf8');
      let buffer = '';
      // A client that goes away (Ctrl-C, an agent's own time limit) no longer
      // wants the answer: what it queued is dropped, what runs is stopped.
      const gone = new AbortController();
      socket.on('close', () => gone.abort());
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
          if (line.trim().length > 0) {
            handleLine(line, socket, gone.signal);
          }
        }
      });
      socket.on('error', (err) => logLine(logPath, `socket error: ${String(err)}`));
    });

    function handleLine(line: string, socket: Socket, signal: AbortSignal): void {
      pending += 1;
      queue = queue.then(() => handle(line, socket, signal)).finally(() => {
        pending -= 1;
        lastUsed = Date.now();
        resetIdle();
      });
    }

    async function handle(line: string, socket: Socket, signal: AbortSignal): Promise<void> {
      let request: RpcRequest;
      try {
        request = JSON.parse(line) as RpcRequest;
      } catch (err) {
        logLine(logPath, `bad request: ${String(err)}`);
        return;
      }
      if (signal.aborted) {
        logLine(logPath, `dropped ${request.method}: its client left before its turn`);
        return;
      }
      let response: RpcResponse;
      try {
        if (request.method === 'close') {
          const result = await engine.close(request.params);
          response = toResponse(request.id, result);
          socket.write(`${JSON.stringify(response)}\n`);
          // engine.close() already shut the engine itself down (R17) — the
          // daemon only has its own socket/timers left to tear down.
          await shutdown({ engineAlreadyShutDown: true });
          return;
        }
        const fn = engine[request.method as keyof Engine] as
          | ((params: Record<string, unknown>) => Promise<RpcResult>)
          | undefined;
        if (typeof fn !== 'function') {
          response = { id: request.id, ok: false, error: { message: `unknown method ${request.method}` } };
        } else {
          // Here, and not in each method: a new `reveal` cannot forget it.
          const policy = (engine as { policy?: Policy }).policy;
          if (policy) assertMethodAllowed(policy, request.method, request.params ?? {});
          hooks.setCall?.({ signal, ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }) });
          const result = await fn.call(engine, request.params);
          // What happened meanwhile, whatever this call asked about.
          const notice = signal.aborted ? undefined : hooks.takeNotice?.();
          if (notice) result.text = `${notice}${result.text}`;
          response = toResponse(request.id, request.params?.['reveal'] === true ? result : scrub(engine, result));
        }
      } catch (err) {
        response = scrub(engine, errorResponse(request.id, err));
        // Kept for the next client when this one is not there to read it.
        const notice = signal.aborted ? undefined : hooks.takeNotice?.();
        if (notice && !response.ok) response.error.message = `${notice}${response.error.message}`;
        logLine(logPath, scrub(engine, `error handling ${request.method}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`));
      } finally {
        hooks.setCall?.(undefined);
      }
      if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`);
    }

    function resetIdle(ms = borrowedIdleMs): void {
      clearTimeout(idleTimer);
      if (shuttingDown) return;
      idleTimer = setTimeout(() => {
        void onIdle();
      }, ms);
    }

    // An open browser expires like everything else: nobody comes back to say
    // "close" for an agent that finished, and a borrowed profile keeps its
    // owner out of their own browser meanwhile. R14: except when somebody may
    // be sitting in front of it, recording or reading, however quiet it is.
    async function onIdle(): Promise<void> {
      if (pending > 0) return; // its answer starts the clock again
      const quiet = Date.now() - lastUsed;
      try {
        const data = (await engine.status({})).data as { attended?: boolean; borrowed?: boolean } | null | undefined;
        const limit = data?.borrowed ? borrowedIdleMs : idleMs;
        if (pending > 0) return;
        if (data?.attended || quiet < limit) {
          resetIdle(data?.attended ? borrowedIdleMs : limit - quiet);
          return;
        }
      } catch (err) {
        logLine(logPath, `idle status check failed: ${String(err)}`);
      }
      logLine(logPath, `closing after ${String(Math.round(quiet / 1000))} s without a command`);
      await shutdown();
    }

    async function shutdown(opts: { engineAlreadyShutDown?: boolean } = {}): Promise<void> {
      if (shuttingDown) return;
      shuttingDown = true;
      clearTimeout(idleTimer);
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
      server.close();
      removeSocket(paths.socket);
      rmSync(paths.pid, { force: true });
      // R17: engine.close() (the RPC method) already shut the engine down;
      // calling engine.shutdown() again here hit an already-closed database.
      if (!opts.engineAlreadyShutDown) {
        try {
          await engine.shutdown();
        } catch (err) {
          logLine(logPath, `shutdown error: ${String(err)}`);
        }
      }
      resolveListen();
    }

    function onSignal(): void {
      void shutdown();
    }

    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);

    server.on('error', rejectListen);
    server.listen(paths.socket, () => {
      if (process.platform !== 'win32') chmodSync(paths.socket, 0o600);
      resetIdle();
      opts.onListening?.();
    });
  });
}
