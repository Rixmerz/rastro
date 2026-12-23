// `rastro mcp` as clients start it: a real process on stdio, spoken to by a
// client of each protocol generation.

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { TasksClientExtension } from '@modelcontextprotocol/client/ext/tasks';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { call } from '../src/daemon/client.ts';
import { runningPid } from '../src/flood/commands.ts';
import { startAgentSite, type AgentSite } from './fixtures/agent-site.ts';

const BIN = fileURLToPath(new URL('../bin/rastro.js', import.meta.url));
const FAKE_ENGINE = fileURLToPath(new URL('./helpers/fake-engine.ts', import.meta.url));

let home: string;
let runtime: string;
const sessions = new Set<string>();
const clients: Client[] = [];

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'rastro-stdio-'));
  runtime = mkdtempSync(join(tmpdir(), 'rstd-'));
  process.env.RASTRO_HOME = home;
  process.env.XDG_RUNTIME_DIR = runtime;
  process.env.RASTRO_FLOWS = join(home, 'flows');
});

afterEach(async () => {
  while (clients.length > 0) await clients.pop()!.close().catch(() => undefined);
  for (const session of sessions) await call(session, 'close', {}, { spawn: false, timeoutMs: 5000 }).catch(() => undefined);
  sessions.clear();
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  rmSync(runtime, { recursive: true, force: true, maxRetries: 5 });
});

type Era = 'legacy' | 'auto';

async function connect(era: Era, opts: { args?: string[]; fake?: boolean; extensions?: TasksClientExtension[] } = {}): Promise<{ client: Client; pid: number }> {
  const client = new Client({ name: 'test', version: '0' }, { versionNegotiation: { mode: era }, ...(opts.extensions ? { extensions: opts.extensions } : {}) });
  const env = { ...process.env, ...(opts.fake === false ? {} : { RASTRO_ENGINE_MODULE: FAKE_ENGINE }) } as Record<string, string>;
  delete env.RASTRO_SESSION;
  const transport = new StdioClientTransport({ command: process.execPath, args: [BIN, ...(opts.args ?? []), 'mcp'], env, stderr: 'ignore' });
  await client.connect(transport);
  clients.push(client);
  return { client, pid: transport.pid! };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function texts(client: Client, name: string, args: Record<string, unknown> = {}): Promise<string[]> {
  const { content } = await client.callTool({ name, arguments: args });
  return (content as { text?: string }[]).map((c) => c.text ?? '');
}

describe.each<Era>(['legacy', 'auto'])('a client that connects the %s way', (era) => {
  test('lists the tools, calls one and leaves no process behind', async () => {
    sessions.add('default');
    const { client, pid } = await connect(era);
    expect(client.getNegotiatedProtocolVersion()).toBe(era === 'auto' ? '2026-07-28' : '2025-11-25');
    expect((await client.listTools()).tools.length).toBeGreaterThan(20);
    expect((await texts(client, 'rastro_view'))[0]).toBe('session: default');
    expect(alive(pid)).toBe(true);
    await client.close();
    await expect.poll(() => alive(pid), { timeout: 5000 }).toBe(false);
    expect(existsSync(join(home, 'sessions', 'default', 'mcp.claim'))).toBe(false);
  });
});

test('two processes that name no session do not share a browser', async () => {
  for (const s of ['default', 'default-2']) sessions.add(s);
  const [one, two] = [await connect('auto'), await connect('legacy')];
  expect((await texts(one.client, 'rastro_view'))[0]).toBe('session: default');
  expect((await texts(two.client, 'rastro_view'))[0]).toMatch(/^session: default-2 /);
});

test('-s names the session of every call, and is not claimed', async () => {
  sessions.add('work');
  const { client } = await connect('legacy', { args: ['-s', 'work'] });
  await texts(client, 'rastro_view');
  expect(existsSync(join(home, 'sessions', 'work', 'daemon.pid'))).toBe(true);
  expect(existsSync(join(home, 'sessions', 'work', 'mcp.claim'))).toBe(false);
  expect(existsSync(join(home, 'sessions', 'default', 'daemon.pid'))).toBe(false);
});

test('closing a session that never ran starts nothing', async () => {
  const { client } = await connect('legacy');
  expect(await texts(client, 'rastro_close', { session: 'idle' })).toEqual(['session idle is not running']);
  expect(existsSync(join(home, 'sessions', 'idle', 'daemon.pid'))).toBe(false);
});

describe('a flood for a client that has tasks', () => {
  let site: AgentSite;
  beforeAll(async () => {
    site = await startAgentSite();
  });
  afterAll(() => site.close());

  test('is a task that ends with the map', async () => {
    const tasks = new TasksClientExtension();
    await connect('auto', { fake: false, extensions: [tasks] });
    const started = await tasks.callTool({ name: 'rastro_flood_start', arguments: { url: `${site.url}/plain`, name: 'task-map', depth: 0, budget: 3, workers: 1, time: '30s', session: 'seed' } });
    if (started.kind !== 'task') throw new Error(`not a task: ${JSON.stringify(started.result)}`);
    const said: string[] = [];
    const done = await tasks.waitFor(started.task.taskId, { pollIntervalMs: 200, onUpdate: (t) => void said.push(t.statusMessage ?? '') });
    expect(done.status).toBe('completed');
    expect(JSON.stringify(done)).toContain('/plain');
    expect(said.some((line) => line.includes('task-map') || line === 'starting')).toBe(true);
  }, 60_000);

  test('stops when the task is cancelled', async () => {
    const tasks = new TasksClientExtension();
    await connect('auto', { fake: false, extensions: [tasks] });
    const started = await tasks.callTool({ name: 'rastro_flood_start', arguments: { url: `${site.url}/writer`, name: 'task-cancel', workers: 1, time: '10m', rate: 1, session: 'seed' } });
    if (started.kind !== 'task') throw new Error('not a task');
    await expect.poll(() => runningPid('task-cancel'), { timeout: 20_000 }).toBeDefined();
    await tasks.cancel(started.task.taskId);
    expect((await tasks.get(started.task.taskId)).status).toBe('cancelled');
    await expect.poll(() => runningPid('task-cancel'), { timeout: 30_000 }).toBeUndefined();
  }, 90_000);
});
