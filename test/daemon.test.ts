import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { call, listSessions } from '../src/daemon/client.ts';
import { runDaemon } from '../src/daemon/server.ts';
import { RastroError } from '../src/core/types.ts';
import { parsePolicy } from '../src/security/policy.ts';
import { createEngine as createFakeEngine } from './helpers/fake-engine.ts';
import type { Engine } from '../src/core/types.ts';

const FAKE_ENGINE = new URL('./helpers/fake-engine.ts', import.meta.url).pathname;

let home: string;
let runtime: string;
const openedSessions: string[] = [];

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'rastro-daemon-home-'));
  runtime = mkdtempSync(join(tmpdir(), 'rastro-daemon-run-'));
  process.env.RASTRO_HOME = home;
  process.env.XDG_RUNTIME_DIR = runtime;
  process.env.RASTRO_ENGINE_MODULE = FAKE_ENGINE;
});

afterAll(async () => {
  for (const session of openedSessions) {
    try {
      await call(session, 'close', {}, { spawn: false, timeoutMs: 2000 });
    } catch {
      // Already gone — fine, this is best-effort cleanup.
    }
  }
  rmSync(home, { recursive: true, force: true });
  rmSync(runtime, { recursive: true, force: true });
  delete process.env.RASTRO_HOME;
  delete process.env.XDG_RUNTIME_DIR;
  delete process.env.RASTRO_ENGINE_MODULE;
});

function socketPath(session: string): string {
  return join(runtime, 'rastro', `${session}.sock`);
}

function track(session: string): string {
  openedSessions.push(session);
  return session;
}

/** `close` answers before it finishes removing the socket (see design.md decision 4); poll instead of racing it. */
async function waitUntilGone(path: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`${path} was not removed in time`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('daemon lifecycle', () => {
  test('auto-spawns on first call and reuses the daemon on the second', async () => {
    const session = track('spawn-reuse');
    const first = await call(session, 'view', { a: 1 });
    expect(first.data).toEqual({ method: 'view', params: { a: 1 } });
    expect(existsSync(socketPath(session))).toBe(true);

    // Reusing an already-listening daemon never spawns: the round trip alone
    // must succeed well within the 20s spawn-wait budget.
    const start = Date.now();
    const second = await call(session, 'view', { a: 2 }, { timeoutMs: 2000 });
    expect(second.data).toEqual({ method: 'view', params: { a: 2 } });
    expect(Date.now() - start).toBeLessThan(2000);

    const sockets = readdirSync(join(runtime, 'rastro')).filter((f) => f === `${session}.sock`);
    expect(sockets).toHaveLength(1);
  });

  test('two first commands at once share one daemon (FI1)', async () => {
    const session = track('spawn-race');
    const answers = await Promise.all([1, 2, 3, 4].map((a) => call(session, 'view', { a })));
    expect(answers.map((r) => (r.data as { params: { a: number } }).params.a)).toEqual([1, 2, 3, 4]);
    // Whoever lost the race did not take the socket from the winner.
    await expect(runDaemon(session, await createFakeEngine(session))).rejects.toThrow('already served by another daemon');
    expect((await call(session, 'view', { a: 5 }, { spawn: false })).data).toEqual({ method: 'view', params: { a: 5 } });
  });

  test('a daemon of another version is said, once (FI12)', async () => {
    const session = 'old-daemon';
    const old = createServer((socket) => {
      socket.on('data', (line) => {
        const { id } = JSON.parse(line.toString()) as { id: number };
        socket.end(`${JSON.stringify({ id, ok: true, result: { text: 'hi', data: null }, version: '0.0.1' })}\n`);
      });
    });
    await new Promise<void>((resolve) => old.listen(socketPath(session), resolve));
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect((await call(session, 'view', {})).text).toBe('hi');
      await call(session, 'view', {});
      expect(said.mock.calls).toHaveLength(1);
      expect(said.mock.calls[0]![0]).toMatch(/still runs rastro 0\.0\.1 and this is .*: rastro -s old-daemon close/);
    } finally {
      said.mockRestore();
      await new Promise((resolve) => old.close(resolve));
    }
  });

  test('a daemon outlives the client that gave up waiting for it to start', async () => {
    const session = track('impatient');
    const child = spawn(process.execPath, [new URL('../src/daemon/main.ts', import.meta.url).pathname, session], { stdio: ['ignore', 'pipe', 'ignore'], detached: true, env: process.env });
    child.stdout.destroy();
    const end = Date.now() + 20_000;
    while (!existsSync(socketPath(session))) {
      if (Date.now() > end) throw new Error('it never listened');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // Two calls: the first may still be answered by a process about to die.
    await call(session, 'view', {}, { spawn: false });
    expect((await call(session, 'view', {}, { spawn: false })).text).toContain('view');
    expect(child.exitCode).toBeNull();
    // And once closed, its process ends: nothing may keep it around.
    const exited = new Promise((resolve) => child.once('exit', resolve));
    await call(session, 'close', {}, { spawn: false });
    expect(await exited).toBe(0);
  });

  test('socket file is created with mode 0600', async () => {
    const session = track('socket-mode');
    await call(session, 'view', {});
    const mode = statSync(socketPath(session)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test('a RastroError from the engine propagates with its hint', async () => {
    const session = track('error-hint');
    await call(session, 'view', {});
    await expect(call(session, 'goto', { url: 'x' })).rejects.toMatchObject({
      message: 'boom',
      hint: 'try again',
    });
    await expect(call(session, 'goto', { url: 'x' })).rejects.toBeInstanceOf(RastroError);
  });

  test('unknown method returns an error', async () => {
    const session = track('unknown-method');
    await expect(call(session, 'nope' as never, {})).rejects.toThrow(/unknown method nope/);
  });

  test('a stale socket file is detected and replaced', async () => {
    const session = track('stale-socket');
    const sock = socketPath(session);
    writeFileSync(sock, '');
    const result = await call(session, 'view', {});
    expect(result.data).toEqual({ method: 'view', params: {} });
    expect(existsSync(sock)).toBe(true);
  });

  test('close shuts the daemon down and removes the socket', async () => {
    const session = track('close-session');
    await call(session, 'view', {});
    expect(existsSync(socketPath(session))).toBe(true);

    const result = await call(session, 'close', {}, { spawn: false });
    expect(result.text).toBe('closed');

    await waitUntilGone(socketPath(session));

    // No spawn: an ENOENT/ECONNREFUSED here proves the daemon is gone, not
    // merely that the round trip hasn't happened yet.
    await expect(call(session, 'view', {}, { spawn: false, timeoutMs: 2000 })).rejects.toThrow();
  });

  test('the daemon exits after its idle timeout', async () => {
    // RASTRO_IDLE_MS is read by the daemon process at spawn time (it is a
    // separate `node` process launched by call()), so setting it here only
    // affects daemons spawned after this point.
    const session = track('idle-timeout');
    process.env.RASTRO_IDLE_MS = '300';
    await call(session, 'view', {});
    delete process.env.RASTRO_IDLE_MS;
    expect(existsSync(socketPath(session))).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(existsSync(socketPath(session))).toBe(false);
  });

  test('status lists sessions with liveness and cleans up dead sockets', async () => {
    const session = track('status-session');
    await call(session, 'view', {});
    const before = await listSessions();
    expect(before.find((s) => s.session === session)).toEqual({ session, state: 'running' });

    await call(session, 'close', {}, { spawn: false });
    await waitUntilGone(socketPath(session));
    const after = await listSessions();
    expect(after.find((s) => s.session === session)).toBeUndefined();
  });

  /** Runs a daemon in this process on an engine that says `states` in turn. */
  async function idleDaemon(name: string, states: Record<string, unknown>[], opts: { idleMs: number; borrowedIdleMs?: number }, extra: Record<string, unknown> = {}): Promise<{ session: string; done: Promise<void>; asked(): number }> {
    const session = track(name);
    let asked = 0;
    const engine = {
      status: async () => ({ text: '', data: states[Math.min(asked++, states.length - 1)] }),
      shutdown: async () => undefined,
      ...extra,
    } as unknown as Engine & { shutdown(): Promise<void> };
    let listening = (): void => undefined;
    const ready = new Promise<void>((resolve) => (listening = resolve));
    const done = runDaemon(session, engine, { ...opts, onListening: listening });
    await ready;
    return { session, done, asked: () => asked };
  }

  // R14: a human `record start` can sit quiet for longer than the idle time.
  test('a session somebody may be sitting in front of does not expire (R14)', async () => {
    const attended = { open: true, attended: true };
    const { session, done, asked } = await idleDaemon('idle-attended', [attended, attended, { open: true, attended: false }], { idleMs: 60 });
    await expect.poll(asked).toBeGreaterThanOrEqual(2);
    expect(existsSync(socketPath(session))).toBe(true);
    await done;
    expect(existsSync(socketPath(session))).toBe(false);
  });

  test('an open browser nobody uses expires, and one on a borrowed profile sooner (MC1)', async () => {
    const started = Date.now();
    const borrowed = await idleDaemon('idle-borrowed', [{ open: true, borrowed: true }], { idleMs: 60_000, borrowedIdleMs: 80 });
    await borrowed.done;
    expect(Date.now() - started).toBeLessThan(10_000);
    const own = await idleDaemon('idle-own', [{ open: true, borrowed: false }], { idleMs: 200, borrowedIdleMs: 50 });
    const from = Date.now();
    await own.done;
    expect(Date.now() - from).toBeGreaterThanOrEqual(140);
  });

  test('a command still running is not idleness', async () => {
    let finish = (): void => undefined;
    const working = new Promise<void>((resolve) => (finish = resolve));
    const { session, done, asked } = await idleDaemon('idle-working', [{ open: true }], { idleMs: 50 }, {
      view: async () => {
        await working;
        return { text: 'done', data: null };
      },
    });
    const answer = call(session, 'view', {}, { spawn: false });
    await new Promise((r) => setTimeout(r, 200));
    expect(existsSync(socketPath(session))).toBe(true);
    expect(asked()).toBe(0);
    finish();
    expect((await answer).text).toBe('done');
    await done;
  });

  test('the policy is checked before any method runs, every reveal included', async () => {
    const session = track('policy-gate');
    let ran = 0;
    const engine = {
      policy: parsePolicy('reveal: false', 'policy.yaml'),
      cookies: async () => ({ text: `ran ${String(++ran)}`, data: null }),
      close: async () => ({ text: 'closed', data: null }),
      shutdown: async () => undefined,
    } as unknown as Engine & { shutdown(): Promise<void> };
    let listening = (): void => undefined;
    const ready = new Promise<void>((resolve) => (listening = resolve));
    const done = runDaemon(session, engine, { idleMs: 60_000, onListening: () => listening() });
    await ready;
    await expect(call(session, 'cookies', { reveal: true }, { spawn: false })).rejects.toThrow(/not allowed by the policy/);
    expect(ran).toBe(0);
    expect((await call(session, 'cookies', {}, { spawn: false })).text).toBe('ran 1');
    await call(session, 'close', {}, { spawn: false });
    await done;
  });

  // R17: engine.close() (the RPC method) already shuts the engine down; the
  // daemon used to call engine.shutdown() a second time afterward, which hit
  // an already-closed database. Assert the daemon calls it at most once.
  test('close shuts the engine down exactly once (R17)', async () => {
    const session = track('close-once-session');
    let shutdownCalls = 0;
    const engine = {
      close: async () => {
        // Mirrors the real engine: close() itself performs the shutdown.
        await engine.shutdown();
        return { text: 'closed', data: null };
      },
      status: async () => ({ text: '', data: { open: false } }),
      shutdown: async () => {
        shutdownCalls++;
        if (shutdownCalls > 1) throw new Error('database is not open');
      },
    } as unknown as Engine & { shutdown(): Promise<void> };

    let ready = false;
    const done = runDaemon(session, engine, { idleMs: 60_000, onListening: () => (ready = true) });
    const readyDeadline = Date.now() + 2000;
    while (!ready) {
      if (Date.now() > readyDeadline) throw new Error('daemon never became ready');
      await new Promise((r) => setTimeout(r, 5));
    }

    const result = await call(session, 'close', {}, { spawn: false });
    expect(result.text).toBe('closed');
    await done;
    expect(shutdownCalls).toBe(1);
  });

  // R20: a socket path over the platform's sockaddr_un limit fails with a
  // bare EINVAL; the client must catch it and name the fix.
  test('a too-long socket path is rejected with a hint instead of a bare EINVAL (R20)', async () => {
    const longRuntimeDir = mkdtempSync(join(tmpdir(), 'r'.repeat(80)));
    const previous = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = longRuntimeDir;
    try {
      await expect(call('too-long-path-session', 'view', {}, { spawn: false })).rejects.toMatchObject({
        message: expect.stringContaining('socket path is too long'),
        hint: expect.stringContaining('XDG_RUNTIME_DIR'),
      });
      await expect(call('too-long-path-session', 'view', {}, { spawn: false })).rejects.toBeInstanceOf(RastroError);
    } finally {
      if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = previous;
      rmSync(longRuntimeDir, { recursive: true, force: true });
    }
  });
});
