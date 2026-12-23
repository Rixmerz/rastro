// CLI/MCP-facing client: connects to a session's daemon socket, auto-spawning
// the daemon on first use and retrying once if the socket was stale.

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createConnection } from 'node:net';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RastroError } from '../core/types.ts';
import type { RpcMethod, RpcResponse, RpcResult } from '../core/types.ts';
import { VERSION } from '../version.ts';
import { assertSocketPathFits, ensurePrivateDir, rastroHome, removeSocket, runtimeDir, sessionPaths } from '../core/paths.ts';
import { openPrivateLog } from '../core/files.ts';

export interface CallOptions {
  /** Set to false to fail instead of spawning a daemon (used by `close`, `status`). */
  spawn?: boolean;
  timeoutMs?: number;
  /** Limit for the action itself, applied by the session (`--timeout-ms`). */
  actionTimeoutMs?: number;
  /** Aborting it hangs up, which cancels the call in the session too. */
  signal?: AbortSignal;
}

let nextId = 1;

/** How long a caller outwaits the limit it gave a run, so the run's own account of where it stopped arrives. */
const RUN_GRACE_MS = 60_000;

/** The params and the wait of a call that runs a whole flow: the daemon stops it at `limitMs`, and says so. */
export function timedRun(limitMs: number): { params: { limitMs: number }; opts: { timeoutMs: number } } {
  return { params: { limitMs }, opts: { timeoutMs: limitMs + RUN_GRACE_MS } };
}

function defaultCallTimeoutMs(): number {
  return Number(process.env.RASTRO_CALL_TIMEOUT_MS) || 120_000;
}

function daemonMainPath(): string {
  const ext = import.meta.filename.endsWith('.ts') ? '.ts' : '.js';
  return fileURLToPath(new URL(`./main${ext}`, import.meta.url));
}

const warned = new Set<string>();

/** After an update, the sessions already open keep running the old code: it
 * does not know the new options and ignores them without a word. */
function warnOtherVersion(session: string, version: string | undefined): void {
  if (warned.has(session)) return;
  warned.add(session);
  console.error(`warning: session ${session} still runs ${version === undefined ? 'an older rastro' : `rastro ${version}`} and this is ${VERSION}: rastro -s ${session} close, then open it again`);
}

/** One request/response round trip over an already-open socket. */
function roundTrip(session: string, method: RpcMethod, params: Record<string, unknown>, opts: CallOptions): Promise<RpcResult> {
  const timeoutMs = opts.timeoutMs ?? defaultCallTimeoutMs();
  const paths = sessionPaths(session);
  return new Promise((resolve, reject) => {
    const socket = createConnection(paths.socket);
    const id = nextId++;
    let buffer = '';
    let connected = false;
    // Hanging up is what cancels the call: the session stops what it was doing.
    const hangUp = (reason: Error): void => {
      reject(reason);
      socket.destroy();
    };
    const timer = setTimeout(() => {
      hangUp(new RastroError(`timed out waiting for ${method} after ${timeoutMs}ms; cancelled`, 'before retrying, rastro history shows what it did', 'timeout'));
    }, timeoutMs);
    const onAbort = (): void => hangUp(new RastroError(`${method} cancelled`));
    if (opts.signal?.aborted) onAbort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    socket.on('connect', () => {
      connected = true;
      const timeout = opts.actionTimeoutMs === undefined ? {} : { timeoutMs: opts.actionTimeoutMs };
      socket.write(`${JSON.stringify({ id, method, params, ...timeout })}\n`);
    });
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      const line = buffer.slice(0, newline);
      socket.end();
      let response: RpcResponse;
      try {
        response = JSON.parse(line) as RpcResponse;
      } catch (err) {
        reject(new Error(`invalid daemon response: ${String(err)}`));
        return;
      }
      if (response.version !== VERSION) warnOtherVersion(session, response.version);
      if (response.ok) resolve(response.result);
      else reject(new RastroError(response.error.message, response.error.hint, response.error.kind));
    });
    socket.on('error', reject);
    // After an answer or an error this changes nothing: the promise is settled.
    socket.on('close', () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (connected) reject(new RastroError(`the daemon of session ${session} stopped before answering ${method}`, `see ${paths.root}/daemon.log; rastro history shows what it did`));
    });
  });
}

function waitForReady(child: ChildProcess, logPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new RastroError('daemon did not become ready in time', `on a busy machine it may still be starting: run the command again; or see ${logPath}, or rastro doctor`));
    }, 20_000);
    let buffer = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (buffer.includes('ready')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new RastroError(`daemon exited before becoming ready (code ${String(code)})`, `see ${logPath}, or run rastro doctor`));
    });
  });
}

async function spawnDaemon(session: string): Promise<void> {
  const paths = sessionPaths(session);
  ensurePrivateDir(paths.root);
  const logFd = openPrivateLog(`${paths.root}/daemon.log`);
  const child = spawn(process.execPath, [daemonMainPath(), session], {
    stdio: ['ignore', 'pipe', logFd],
    detached: true,
    windowsHide: true,
    env: process.env,
  });
  try {
    await waitForReady(child, `${paths.root}/daemon.log`);
  } finally {
    child.stdout?.removeAllListeners('data');
    child.stdout?.destroy();
    child.unref();
  }
}

function answers(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection(socketPath);
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
  });
}

/** Only one client starts the daemon: an exclusive lock file, and the others wait for its socket. */
async function startOnce(session: string, socketPath: string): Promise<void> {
  const paths = sessionPaths(session);
  ensurePrivateDir(paths.root);
  const lock = `${paths.root}/start.lock`;
  const giveUp = Date.now() + 20_000;
  for (;;) {
    if (await answers(socketPath)) return;
    try {
      writeFileSync(lock, `${String(process.pid)}\n`, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const owner = Number(readFileSync(lock, 'utf8').trim() || 0);
      let alive = true;
      try { process.kill(owner, 0); } catch { alive = false; }
      if (!alive) { rmSync(lock, { force: true }); continue; }
      if (Date.now() > giveUp) throw new RastroError('another command is still starting this session', `if it is stuck, delete ${lock}`);
      await new Promise((r) => setTimeout(r, 50));
      continue;
    }
    try {
      if (await answers(socketPath)) return;
      removeSocket(socketPath);
      await spawnDaemon(session);
      return;
    } finally {
      rmSync(lock, { force: true });
    }
  }
}

/** Calls `method` on `session`'s daemon, spawning it first if needed. */
export async function call(
  session: string,
  method: RpcMethod,
  params: Record<string, unknown>,
  opts: CallOptions = {},
): Promise<RpcResult> {
  const paths = sessionPaths(session);
  assertSocketPathFits(paths.socket);
  const allowSpawn = opts.spawn !== false;

  try {
    return await roundTrip(session, method, params, opts);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (!allowSpawn || (code !== 'ENOENT' && code !== 'ECONNREFUSED')) {
      throw err;
    }
    await startOnce(session, paths.socket);
    return roundTrip(session, method, params, opts);
  }
}

/** Pipes leave nothing in the runtime directory: there, the pid files say. */
function sessionsWithSocket(): string[] {
  if (process.platform === 'win32') {
    const dir = join(rastroHome(), 'sessions');
    return existsSync(dir) ? readdirSync(dir).filter((name) => existsSync(join(dir, name, 'daemon.pid'))) : [];
  }
  const dir = runtimeDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.sock')).map((f) => f.slice(0, -'.sock'.length));
}

export type SessionState = 'running' | 'busy' | 'stopped';

/**
 * Lists sessions with a socket, pinging each without spawning.
 *
 * A timeout is NOT death. The daemon serialises requests, so anything slow —
 * a navigation, a flow, a 9-second XHR — leaves `status` waiting, and treating
 * that as dead used to delete the socket of a perfectly healthy daemon. The
 * next command then found no socket, spawned a second daemon on the same
 * browser profile, and the first was orphaned with its Chromium still open:
 * exactly the zombie this function was supposed to report on. Only a refused
 * or absent socket means nobody is listening, and only then is it cleaned up.
 */
export async function listSessions(): Promise<{ session: string; state: SessionState }[]> {
  const results: { session: string; state: SessionState }[] = [];
  for (const session of sessionsWithSocket()) {
    try {
      await call(session, 'status', {}, { spawn: false, timeoutMs: 2_000 });
      results.push({ session, state: 'running' });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ECONNREFUSED') {
        removeSocket(sessionPaths(session).socket);
        if (process.platform === 'win32') rmSync(sessionPaths(session).pid, { force: true });
        results.push({ session, state: 'stopped' });
      } else {
        results.push({ session, state: 'busy' });
      }
    }
  }
  return results;
}
