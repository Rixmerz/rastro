// Unix-socket JSON-RPC server for a single session's daemon. One request is
// processed at a time so actions never interleave; idle timeout and
// SIGTERM/SIGINT shut the engine down and remove the socket.

import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { appendFileSync, chmodSync, rmSync, writeFileSync } from 'node:fs';
import type { Engine, RpcRequest, RpcResponse, RpcResult } from '../core/types.ts';
import { errorKind, RastroError } from '../core/types.ts';
import { assertSocketPathFits, ensurePrivateDir, removeSocket, runtimeDir, sessionPaths } from '../core/paths.ts';
import { maskUrlSecrets, type SecretRegistry } from '../security/redact.ts';

export interface RunDaemonOptions {
  idleMs?: number;
  /** The same for a session on the person's own profile or browser. */
  borrowedIdleMs?: number;
  /** Called once the socket is listening, before any request is handled. */
  onListening?: () => void;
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
    appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Logging is best-effort; a failed write here must not crash the daemon.
  }
}

function toResponse(id: number, result: RpcResult): RpcResponse {
  return { id, ok: true, result };
}

/** Last stop before anything leaves the daemon: a formatter that forgot to
 * mask is a bug here, not a leak. */
function scrub<T>(engine: Engine, value: T): T {
  const secrets = (engine as { secrets?: SecretRegistry }).secrets;
  const clean = (text: string): string => maskUrlSecrets(secrets ? secrets.mask(text) : text);
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return clean(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, walk(v)]));
    }
    return node;
  };
  return walk(value) as T;
}

function errorResponse(id: number, err: unknown): RpcResponse {
  if (err instanceof RastroError) {
    return { id, ok: false, error: { message: err.message, hint: err.hint, kind: errorKind(err) } };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { id, ok: false, error: { message, kind: errorKind(err) } };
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

  await new Promise<void>((resolveListen, rejectListen) => {
    const server: Server = createServer((socket: Socket) => {
      socket.setEncoding('utf8');
      let buffer = '';
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
          if (line.trim().length > 0) {
            handleLine(line, socket);
          }
        }
      });
      socket.on('error', (err) => logLine(logPath, `socket error: ${String(err)}`));
    });

    function handleLine(line: string, socket: Socket): void {
      pending += 1;
      queue = queue.then(() => handle(line, socket)).finally(() => {
        pending -= 1;
        lastUsed = Date.now();
        resetIdle();
      });
    }

    async function handle(line: string, socket: Socket): Promise<void> {
      let request: RpcRequest;
      try {
        request = JSON.parse(line) as RpcRequest;
      } catch (err) {
        logLine(logPath, `bad request: ${String(err)}`);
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
          const result = await fn.call(engine, request.params);
          response = toResponse(request.id, request.params?.['reveal'] === true ? result : scrub(engine, result));
        }
      } catch (err) {
        response = scrub(engine, errorResponse(request.id, err));
        logLine(logPath, scrub(engine, `error handling ${request.method}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`));
      }
      socket.write(`${JSON.stringify(response)}\n`);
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
