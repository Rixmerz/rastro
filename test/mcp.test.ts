import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createMcpServer, routineToolsOf } from '../src/mcp/server.ts';
import { recordLinkRun } from '../src/routines/link-state.ts';
import { contentHash, markVerified } from '../src/routines/state.ts';
import { reviewRoutine } from '../src/routines/trust.ts';
import { findRoutine } from '../src/routines/registry.ts';
import { stringifyRecipe } from '../src/link/recipe.ts';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { RastroError } from '../src/core/types.ts';
import { SessionClaim } from '../src/mcp/session-claim.ts';
import { estimateTokens } from '../src/format/text.ts';
import type { RpcMethod, RpcResult } from '../src/core/types.ts';
import { addEndpoint, newMap } from '../src/flood/map.ts';
import { floodDir, resolveFlowRef } from '../src/core/paths.ts';

/** Read-only, destructive, idempotent, open-world. Written down apart from the
 * code: clients run a read-only tool without asking anybody. */
const ANNOTATIONS: Record<string, string> = {
  rastro_open: 'nyny',
  rastro_close: 'nyyn',
  rastro_navigate: 'nyny',
  rastro_act: 'nyny',
  rastro_fill: 'nyny',
  rastro_steps: 'nyny',
  rastro_page_tool: 'nyny',
  rastro_eval: 'nyny',
  rastro_tabs: 'nyyy',
  rastro_flow: 'nyny',
  rastro_routine_run: 'nyny',
  rastro_flood_start: 'nyny',
  rastro_flood_resume: 'nyny',
  rastro_flood_stop: 'nnyn',
  rastro_viewport: 'nnyy',
  rastro_export: 'nnnn',
  rastro_view: 'ynyy',
  rastro_read: 'ynyy',
  rastro_wait: 'ynyy',
  rastro_detail: 'ynyy',
  rastro_screenshot: 'ynyy',
  rastro_inspect: 'ynyy',
  rastro_effects: 'ynyn',
  rastro_trace: 'ynyn',
  rastro_request: 'ynyn',
  rastro_history: 'ynyn',
  rastro_profiles: 'ynyn',
  rastro_routines: 'ynyn',
  rastro_flood_status: 'ynyn',
  rastro_flood_map: 'ynyn',
};

type Call = { session: string; method: RpcMethod; params: Record<string, unknown> };

/** Connects a fresh server (backed by `callFn`) to a fresh in-memory client. */
async function connect(callFn: (session: string, method: RpcMethod, params: Record<string, unknown>) => Promise<RpcResult>) {
  const server = createMcpServer(callFn, 'default');
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, server };
}

async function connectWith(callFn: Parameters<typeof createMcpServer>[0], opts: Parameters<typeof createMcpServer>[2] = {}, session: string | SessionClaim = 'default') {
  const server = createMcpServer(callFn, session, opts);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, server };
}

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'rastro-mcp-test-'));
  process.env.RASTRO_HOME = home;
  // Never read the real user's routines from a test.
  process.env.RASTRO_FLOWS = join(home, 'flows');
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env.RASTRO_HOME;
  delete process.env.RASTRO_FLOWS;
});

describe('tool listing', () => {
  test('lists the browser tools and the routine tools with short descriptions', async () => {
    const { client } = await connect(() => Promise.resolve({ text: 'ok', data: null }));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...Object.keys(ANNOTATIONS)].sort());
    for (const tool of tools) {
      expect(tool.description).toBeDefined();
      expect(tool.description!.length, tool.name).toBeLessThanOrEqual(170);
    }
  });

  test('what a model reads to have them all stays bounded', async () => {
    const { client } = await connect(() => Promise.resolve({ text: 'ok', data: null }));
    const { tools } = await client.listTools();
    const read = tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    expect(estimateTokens(JSON.stringify(read) + (client.getInstructions() ?? ''))).toBeLessThanOrEqual(3850);
  });

  test('every tool declares its four annotations, and they are the ones of the table', async () => {
    const { client } = await connect(() => Promise.resolve({ text: 'ok', data: null }));
    const { tools } = await client.listTools();
    const declared = Object.fromEntries(
      tools.map(({ name, annotations: a }) => [name, [a?.readOnlyHint, a?.destructiveHint, a?.idempotentHint, a?.openWorldHint].map((v) => (v === undefined ? '?' : v ? 'y' : 'n')).join('')]),
    );
    expect(declared).toEqual(ANNOTATIONS);
  });

  test('every connected agent is told to check routines before browsing', async () => {
    const { client } = await connect(() => Promise.resolve({ text: 'ok', data: null }));
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toMatch(/call rastro_routines/);
    expect(instructions).toMatch(/do NOT retry/);
    expect(instructions.length).toBeLessThan(1200);
  });

  test('rastro_read reaches the read method with its region, ref and find', async () => {
    const calls: Call[] = [];
    const { client } = await connect((session, method, params) => {
      calls.push({ session, method, params });
      return Promise.resolve({ text: 'https://mail.test · main · 20 chars\nHello, how are you?', data: null });
    });
    const result = await client.callTool({ name: 'rastro_read', arguments: { region: 'main', find: 'Hello' } });
    expect((result.content as { text: string }[])[0]!.text).toContain('Hello');
    expect(calls[0]).toMatchObject({ method: 'read', params: { region: 'main', find: 'Hello' } });
  });

  test('rastro_request input schema has no reveal field', async () => {
    const { client } = await connect(() => Promise.resolve({ text: 'ok', data: null }));
    const { tools } = await client.listTools();
    const request = tools.find((t) => t.name === 'rastro_request');
    expect(request).toBeDefined();
    expect(Object.keys(request!.inputSchema.properties ?? {})).not.toContain('reveal');
  });
});

test('rastro_open drops empty-string entries from allowWrite and allowUpload (S10)', async () => {
  const calls: Call[] = [];
  const { client } = await connect((session, method, params) => {
    calls.push({ session, method, params });
    return Promise.resolve({ text: 'opened', data: null });
  });
  await client.callTool({
    name: 'rastro_open',
    arguments: { url: 'https://example.test', allowWrite: ['', 'x'], allowUpload: ['', 'x'] },
  });
  expect(calls[0]!.params.allowWrite).toEqual(['x']);
  expect(calls[0]!.params.allowUpload).toEqual(['x']);
});

test('rastro_act maps params exactly', async () => {
  const calls: Call[] = [];
  const { client } = await connect((session, method, params) => {
    calls.push({ session, method, params });
    return Promise.resolve({ text: 'clicked', data: null });
  });
  await client.callTool({
    name: 'rastro_act',
    arguments: { ref: 'e3', kind: 'fill', value: 'hello', secret: true, session: 'work' },
  });
  expect(calls).toEqual([{ session: 'work', method: 'act', params: { ref: 'e3', kind: 'fill', value: 'hello', secret: true } }]);
});

test('emits a resource_link for each file the RPC result returns', async () => {
  const { client } = await connect(() =>
    Promise.resolve({ text: 'exported', data: null, files: ['/tmp/trace.har', '/tmp/shot.png'] }),
  );
  const result = await client.callTool({ name: 'rastro_export', arguments: { format: 'har' } });
  const links = (result.content as { type: string; uri?: string; mimeType?: string }[]).filter((c) => c.type === 'resource_link');
  expect(links).toEqual([
    { type: 'resource_link', uri: 'file:///tmp/trace.har', name: 'trace.har', mimeType: 'application/json' },
    { type: 'resource_link', uri: 'file:///tmp/shot.png', name: 'shot.png', mimeType: 'image/png' },
  ]);
});

test('isError on RastroError, with the hint on its own line', async () => {
  const { client } = await connect(() => Promise.reject(new RastroError('session not open', 'run rastro_open first')));
  const result = await client.callTool({ name: 'rastro_view', arguments: {} });
  expect(result.isError).toBe(true);
  const content = result.content as { type: string; text: string }[];
  expect(content[0]!.text).toBe('error: session not open\nhint: run rastro_open first');
});

describe('long answers', () => {
  const text = (content: unknown): string => (content as { text: string }[])[0]!.text;

  test('are cut, saved privately and read on through the tool that never sees the disk', async () => {
    const bigText = Array.from({ length: 400 }, (_, i) => `line ${String(i)} ${'x'.repeat(40)}`).join('\n');
    const { client } = await connect(() => Promise.resolve({ text: bigText, data: null }));
    const first = await client.callTool({ name: 'rastro_history', arguments: {} });
    const link = (first.content as { type: string; uri?: string }[]).find((c) => c.type === 'resource_link')!;
    const file = fileURLToPath(link.uri!);
    expect(readFileSync(file, 'utf8')).toBe(bigText);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    let next = /read on: rastro_read saved="([^"]+)" from=(\d+)$/.exec(text(first.content))!;
    let whole = text(first.content).slice(0, Number(next[2]) - 1);
    for (let i = 0; i < 20 && next !== null; i++) {
      const page = text((await client.callTool({ name: 'rastro_read', arguments: { saved: next[1] ?? '', from: Number(next[2]) } })).content);
      expect(page.length).toBeLessThan(4500);
      whole += page.slice(0, page.lastIndexOf('\n… characters'));
      const more = /read on: from=(\d+)$/.exec(page);
      if (more === null) break;
      next = [more[0], next[1]!, more[1]!] as unknown as RegExpExecArray;
    }
    expect(whole).toBe(bigText);
  });

  test('only answers saved by the session can be read back', async () => {
    const { client } = await connect(() => Promise.resolve({ text: 'ok', data: null }));
    for (const saved of ['../trace.db', '/tmp/x', 'nothing.txt']) {
      const result = await client.callTool({ name: 'rastro_read', arguments: { saved } });
      expect(result.isError).toBe(true);
      expect(text(result.content)).toContain('no saved answer');
    }
  });

  test('a link to a file survives a space and a # in its path', async () => {
    const odd = join(home, 'my #1 dir', 'x.har');
    const { client } = await connect(() => Promise.resolve({ text: odd, data: null, files: [odd] }));
    const { content } = await client.callTool({ name: 'rastro_export', arguments: { format: 'har' } });
    expect(fileURLToPath((content as { uri?: string }[])[1]!.uri!)).toBe(odd);
  });
});

test('a screenshot comes back as a picture', async () => {
  const file = join(home, 'shot.png');
  writeFileSync(file, Buffer.from('89504e47', 'hex'));
  const { client } = await connect(() => Promise.resolve({ text: file, data: { file }, files: [file] }));
  const { content } = await client.callTool({ name: 'rastro_screenshot', arguments: {} });
  expect((content as unknown[])[0]).toEqual({ type: 'image', data: Buffer.from('89504e47', 'hex').toString('base64'), mimeType: 'image/png' });
});

test('view all is the tree itself, not a path', async () => {
  const file = join(home, 'view.yaml');
  writeFileSync(file, '- button "Save"');
  const { client } = await connect(() => Promise.resolve({ text: file, data: { file }, files: [file] }));
  const { content } = await client.callTool({ name: 'rastro_view', arguments: { all: true } });
  expect((content as { text: string }[])[0]!.text).toBe('- button "Save"');
});

describe('arguments', () => {
  test('one nobody knows fails with the likely one and the ones there are', async () => {
    const calls: Call[] = [];
    const { client } = await connect((session, method, params) => {
      calls.push({ session, method, params });
      return Promise.resolve({ text: 'ok', data: null });
    });
    const result = await client.callTool({ name: 'rastro_view', arguments: { regoin: 'main' } });
    expect(result.isError).toBe(true);
    const { text } = (result.content as { text: string }[])[0]!;
    expect(text).toContain('regoin');
    expect(text).toContain('did you mean "region"?');
    expect(text).toContain('it takes: region, find, from, urls, all, session');
    expect(text.split('\n')).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  test('a wrong type is one sentence, without the value', async () => {
    const { client } = await connect(() => Promise.resolve({ text: 'ok', data: null }));
    const result = await client.callTool({ name: 'rastro_effects', arguments: { action: 'hunter2' } });
    const { text } = (result.content as { text: string }[])[0]!;
    expect(text).toMatch(/action.*number/);
    expect(text).not.toContain('hunter2');
  });
});

describe('the outcome of an action as data', () => {
  test('says what happened, only what happened, and where', async () => {
    const summary = { requests: 2, failed: [{ status: 500, count: 1 }], cookies: { added: 0, changed: 0, removed: 0 }, newElements: 0, consoleErrors: 0, dialogs: [], tabsOpened: ['t2'], downloads: [], blockedWrites: ['shop.test'], hiddenBackground: 0, hiddenUnattributed: 0 };
    const { client } = await connect(() => Promise.resolve({ text: '#4 · 2 req', data: { action: 4, summary } }));
    const { structuredContent, content } = await client.callTool({ name: 'rastro_act', arguments: { kind: 'click', ref: 'e1' } });
    expect(structuredContent).toEqual({ session: 'default', summary: '#4 · 2 req', action: 4, requests: 2, failed: [{ status: 500, count: 1 }], blockedWrites: ['shop.test'], tabsOpened: ['t2'] });
    expect((content as { text: string }[])[0]!.text).toBe('#4 · 2 req');
  });
});

describe('whose session it is', () => {
  const answer = (): Promise<RpcResult> => Promise.resolve({ text: 'ok', data: null });

  test('two clients that name none get one each, and are told; the name is free again after', async () => {
    const one = await connectWith(answer, {}, new SessionClaim());
    const two = await connectWith(answer, {}, new SessionClaim());
    const say = async (client: Client): Promise<string[]> => ((await client.callTool({ name: 'rastro_history', arguments: {} })).content as { text: string }[]).map((c) => c.text);
    expect(await say(one.client)).toEqual(['session: default', 'ok']);
    expect((await say(two.client))[0]).toMatch(/^session: default-2 \(another client is using "default"/);
    expect(await say(two.client)).toEqual(['ok']);
    await one.client.close();
    await expect.poll(() => existsSync(join(home, 'sessions', 'default', 'mcp.claim'))).toBe(false);
    const three = await connectWith(answer, {}, new SessionClaim());
    expect((await say(three.client))[0]).toBe('session: default');
    await Promise.all([two.client.close(), three.client.close()]);
  });

  test('a claim left by a process that is gone is taken over', async () => {
    mkdirSync(join(home, 'sessions', 'default'), { recursive: true });
    writeFileSync(join(home, 'sessions', 'default', 'mcp.claim'), '999999999 abc\n');
    const claim = new SessionClaim();
    expect(claim.name()).toBe('default');
    claim.release();
  });

  test('looking at routines takes none', async () => {
    const { client } = await connectWith(answer, {}, new SessionClaim());
    await client.callTool({ name: 'rastro_routines', arguments: {} });
    expect(existsSync(join(home, 'sessions'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Routine tools.
// ---------------------------------------------------------------------------

test('the server process ends when its client goes away (MC9)', async () => {
  const child = spawn(process.execPath, [new URL('../bin/rastro.js', import.meta.url).pathname, 'mcp'], { stdio: ['pipe', 'pipe', 'ignore'], env: process.env });
  const exited = new Promise<number | null>((resolve) => child.once('close', resolve));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'c', version: '0' } } })}\n`);
  await new Promise((resolve) => child.stdout.once('data', resolve));
  child.stdin.end();
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
  expect(await exited).toBe(0);
  clearTimeout(timer);
});

test('a call under way when the input ends is still answered', async () => {
  const child = spawn(process.execPath, [new URL('../bin/rastro.js', import.meta.url).pathname, 'mcp'], { stdio: ['pipe', 'pipe', 'ignore'], env: process.env });
  const exited = new Promise((resolve) => child.once('close', resolve));
  let out = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString()));
  const send = (m: object): boolean => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'c', version: '0' } } });
  send({ method: 'notifications/initialized' });
  // In two pieces, and with one that was cancelled: that one gets no answer.
  send({ id: 3, method: 'tools/call', params: { name: 'rastro_history', arguments: {} } });
  send({ method: 'notifications/cancelled', params: { requestId: 3 } });
  const last = `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'rastro_view', arguments: {} } })}\n`;
  child.stdin.write(last.slice(0, 40));
  child.stdin.end(last.slice(40));
  await exited;
  expect(out).toContain('"id":2');
}, 40_000);

test('writes held for the person are listed, and no tool can approve one', async () => {
  const calls: Call[] = [];
  const { client } = await connect((session, method, params) => {
    calls.push({ session, method, params });
    return Promise.resolve({ text: 'w1 POST', data: null });
  });
  await client.callTool({ name: 'rastro_inspect', arguments: { what: 'held', id: 'w1' } });
  expect(calls).toEqual([]);
  await client.callTool({ name: 'rastro_inspect', arguments: { what: 'held', all: true, limit: 1 } });
  expect(calls).toEqual([{ session: 'default', method: 'approve', params: {} }]);
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name).filter((n) => /approve|deny|allow/.test(n))).toEqual([]);
});

test('rastro_flow runs saved flows only, with no secret the model names', async () => {
  const calls: Call[] = [];
  const { client } = await connect((session, method, params) => {
    calls.push({ session, method, params });
    return Promise.resolve({ text: 'ok', data: null });
  });
  const run = async (args: Record<string, unknown>): Promise<string> => ((await client.callTool({ name: 'rastro_flow', arguments: { op: 'run', ...args } })).content as { text: string }[])[0]!.text;
  const file = resolveFlowRef('pay');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'name: pay\nparams:\n  to: { type: string }\nsteps:\n  - open: https://shop.test/\n');
  expect(await run({ name: '/tmp/evil.yaml' })).toMatch(/not a path/);
  expect(await run({ name: 'pay', params: { to: 'secret:bank' } })).toMatch(/param to: a stored secret can only be used by a routine/);
  expect(calls).toEqual([]);
  expect(await run({ name: 'pay', params: { to: 'x' } })).toBe('ok');
});

describe('routine tools', () => {
  const ROUTINE = `name: add-note
tool:
  description: Add a note with a title
  effect: write
params:
  title: { type: string, description: the note title }
  count: { type: integer, description: how many, default: "1" }
  password: { from: "secret:notes" }
steps:
  - open: https://notes.example/new
`;

  function flowsDir(): string {
    const dir = process.env.RASTRO_FLOWS!;
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  test('an unverified routine is only in the catalog; verified, it gets its own tool', async () => {
    const file = join(flowsDir(), 'add-note.yaml');
    writeFileSync(file, ROUTINE);
    const { client, server } = await connectWith(() => Promise.resolve({ text: 'ok', data: null }));

    let names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('add-note');
    const catalog = await client.callTool({ name: 'rastro_routines', arguments: {} });
    const text = (catalog.content as { text: string }[])[0]!.text;
    expect(text).toContain('add-note · write · unverified — Add a note with a title');
    expect(text).toContain('params: title:string, count:integer?');
    expect(text).not.toContain('password');

    markVerified(contentHash(ROUTINE), file);
    routineToolsOf(server)!.reload();
    const tools = (await client.listTools()).tools;
    names = tools.map((t) => t.name);
    expect(names).toContain('add-note');
    const tool = tools.find((t) => t.name === 'add-note')!;
    expect(Object.keys(tool.inputSchema.properties ?? {}).sort()).toEqual(['count', 'title']);
    expect(tool.inputSchema.required).toEqual(['title']);
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
  });

  test('the dedicated tool runs routineRun on the routine file with the given params', async () => {
    const file = join(flowsDir(), 'add-note.yaml');
    writeFileSync(file, ROUTINE);
    markVerified(contentHash(ROUTINE), file);
    const calls: Call[] = [];
    const { client } = await connectWith((session, method, params) => {
      calls.push({ session, method, params });
      return Promise.resolve({ text: 'add-note ok · 1 steps', data: { ok: true } });
    });
    const result = await client.callTool({ name: 'add-note', arguments: { title: 'Hello', count: 2 } });
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([{ session: 'default', method: 'routineRun', params: { file, params: { title: 'Hello', count: 2 }, limitMs: 900_000 } }]);
  });

  test('a first good run through rastro_routine_run promotes the routine', async () => {
    const file = join(flowsDir(), 'add-note.yaml');
    writeFileSync(file, ROUTINE);
    const { client } = await connectWith(() => {
      // What the daemon does on success.
      markVerified(contentHash(ROUTINE), file);
      return Promise.resolve({ text: 'add-note ok · 1 steps', data: { ok: true } });
    });
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('add-note');
    await client.callTool({ name: 'rastro_routine_run', arguments: { name: 'add-note', params: { title: 'x' } } });
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('add-note');
  });

  test('bad params fail before the daemon is called', async () => {
    writeFileSync(join(flowsDir(), 'add-note.yaml'), ROUTINE);
    const calls: Call[] = [];
    const { client } = await connectWith((session, method, params) => {
      calls.push({ session, method, params });
      return Promise.resolve({ text: 'ok', data: null });
    });
    const result = await client.callTool({ name: 'rastro_routine_run', arguments: { name: 'add-note', params: { count: 'x' } } });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0]!.text).toMatch(/param count: expected an integer/);
    expect(calls).toEqual([]);
  });

  test('a routine cut by its time says it was cancelled and where to look before a retry', async () => {
    writeFileSync(join(flowsDir(), 'add-note.yaml'), ROUTINE);
    const { client } = await connectWith(() => Promise.reject(new RastroError('timed out waiting for routineRun after 900000ms; cancelled', 'before retrying, rastro history shows what it did', 'timeout')));
    const result = await client.callTool({ name: 'rastro_routine_run', arguments: { name: 'add-note', params: { title: 'x' } } });
    expect(result.isError).toBe(true);
    const text = (result.content as { text: string }[])[0]!.text;
    expect(text).toMatch(/cancelled/);
    expect(text).toMatch(/before retrying/);
    expect(text).not.toMatch(/still running/);
  });

  test('a broken edit removes the tool and shows up in the catalog', async () => {
    const file = join(flowsDir(), 'add-note.yaml');
    writeFileSync(file, ROUTINE);
    markVerified(contentHash(ROUTINE), file);
    const { client, server } = await connectWith(() => Promise.resolve({ text: 'ok', data: null }));
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('add-note');

    writeFileSync(file, ROUTINE.replace('effect: write', 'effect: sometimes'));
    routineToolsOf(server)!.reload();
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('add-note');
    const catalog = await client.callTool({ name: 'rastro_routines', arguments: {} });
    expect((catalog.content as { text: string }[])[0]!.text).toMatch(/problem: add-note .*tool\.effect/);
  });

  test('the watcher picks up a newly verified routine without a reload call', async () => {
    const file = join(flowsDir(), 'add-note.yaml');
    writeFileSync(file, ROUTINE);
    const { client, server } = await connectWith(() => Promise.resolve({ text: 'ok', data: null }));
    const controller = routineToolsOf(server)!;
    controller.watch();
    try {
      markVerified(contentHash(ROUTINE), file);
      const start = Date.now();
      while (!controller.liveTools().includes('add-note') && Date.now() - start < 5000) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect((await client.listTools()).tools.map((t) => t.name)).toContain('add-note');
    } finally {
      controller.close();
    }
  });

  test('a dedicated tool sees a recipe verified after it was registered and replays over http', async () => {
    const hits: string[] = [];
    const http = createServer((r, res) => {
      hits.push(`${r.method} ${r.url}`);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const port = (http.address() as { port: number }).port;
    try {
      const routineText = ROUTINE.replace('https://notes.example/new', `http://127.0.0.1:${port}/new`).replace(
        '  password: { from: "secret:notes" }\n',
        '',
      );
      const file = join(flowsDir(), 'add-note.yaml');
      writeFileSync(file, routineText);
      markVerified(contentHash(routineText), file);
      const calls: Call[] = [];
      const { client } = await connectWith((session, method, params) => {
        calls.push({ session, method, params });
        return Promise.resolve({ text: 'browser', data: { ok: true } });
      });
      expect((await client.listTools()).tools.map((t) => t.name)).toContain('add-note');

      // Linked and verified only now, after the tool exists.
      const recipeText = stringifyRecipe({
        flow: 'add-note',
        flowHash: contentHash(routineText),
        params: ['title', 'count'],
        requests: [{ id: 'q1', method: 'GET', url: `http://127.0.0.1:${port}/new`, query: [{ name: 't', value: '{{title}}' }], expect: '2xx' }],
      });
      writeFileSync(join(flowsDir(), 'add-note.link.yaml'), recipeText);
      recordLinkRun(contentHash(recipeText), { title: 'a', count: '1' });
      recordLinkRun(contentHash(recipeText), { title: 'b', count: '2' });

      const result = await client.callTool({ name: 'add-note', arguments: { title: 'Hello' } });
      expect(result.isError).toBeFalsy();
      expect((result.content as { text: string }[])[0]!.text).toContain('add-note ok · 1 steps · http');
      expect(calls).toEqual([]);
      expect(hits).toEqual(['GET /new?t=Hello']);
    } finally {
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  });

  test('--routines-only exposes no browser tool; catalog mode no per-routine tool', async () => {
    const file = join(flowsDir(), 'add-note.yaml');
    writeFileSync(file, ROUTINE);
    markVerified(contentHash(ROUTINE), file);
    // A run that finished is not a person's word: nothing is offered yet.
    const before = await connectWith(() => Promise.resolve({ text: 'ok', data: null }), { routinesOnly: true });
    expect((await before.client.listTools()).tools.map((t) => t.name).sort()).toEqual(['rastro_routine_run', 'rastro_routines']);
    expect(JSON.stringify((await before.client.callTool({ name: 'rastro_routines', arguments: {} })).content)).toContain('not approved by a person yet: add-note');
    reviewRoutine(findRoutine('add-note')).grant();
    const only = await connectWith(() => Promise.resolve({ text: 'ok', data: null }), { routinesOnly: true });
    expect((await only.client.listTools()).tools.map((t) => t.name).sort()).toEqual(['add-note', 'rastro_routine_run', 'rastro_routines']);

    const catalog = await connectWith(() => Promise.resolve({ text: 'ok', data: null }), { routines: 'catalog' });
    const names = (await catalog.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('rastro_routines');
    expect(names).not.toContain('add-note');

    const off = await connectWith(() => Promise.resolve({ text: 'ok', data: null }), { routines: 'off' });
    expect((await off.client.listTools()).tools).toHaveLength(28);
  });
});

describe('flood tools', () => {
  test('rastro_flood_map reads the overview and one endpoint; status says it is finished', async () => {
    const map = newMap('shop', 'https://shop.test/', 'default', { depth: 1, budget: 1, timeMs: 1, workers: 1, rate: 1, concurrency: 1, ignoreRobots: false, skip: [], include: [], fill: true, hosts: [] }, ['flood-shop-w1']);
    map.status = 'done';
    addEndpoint(
      map,
      { id: 'r31', action: 12, phase: 'activate', method: 'GET', url: 'https://shop.test/api/orders/7', resourceType: 'fetch', status: 200 },
      'flood-shop-w1',
      { state: 'S1', key: 'button|view order|main|0', name: 'View order' },
    );
    mkdirSync(floodDir('shop'), { recursive: true });
    writeFileSync(join(floodDir('shop'), 'map.json'), JSON.stringify(map));
    const { client } = await connect(() => Promise.resolve({ text: 'ok', data: null }));
    const text = async (name: string, args: Record<string, unknown>) =>
      ((await client.callTool({ name, arguments: args })).content as { type: string; text: string }[])[0]!.text;
    expect(await text('rastro_flood_map', { name: 'shop' })).toContain('E1 GET shop.test/api/orders/{id} 200');
    expect(await text('rastro_flood_map', { name: 'shop', id: 'E1' })).toContain('rastro -s flood-shop-w1 request r31 --curl');
    expect(await text('rastro_flood_status', { name: 'shop' })).toMatch(/^shop: done/);
    expect(await text('rastro_flood_map', { name: 'nope' })).toMatch(/^error: no flood map/);
  });
});
