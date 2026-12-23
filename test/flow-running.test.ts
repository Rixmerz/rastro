// What a run says about itself, against what the server saw: when it stops,
// what it had sent by then, and what the caller is told.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { call } from '../src/daemon/client.ts';
import { EngineCore } from '../src/engine/engine.ts';
import type { RoutineResult } from '../src/routines/result.ts';
import { startFlowsSite, type FlowsSite } from './fixtures/flows-site.ts';

const BIN = new URL('../bin/rastro.js', import.meta.url).pathname;

let home: string;
let flows: string;
let site: FlowsSite;
let seq = 0;
const sessions: string[] = [];

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'rastro-running-'));
  flows = join(home, 'flows');
  mkdirSync(flows);
  mkdirSync(join(home, 'run'), { mode: 0o700 });
  process.env.RASTRO_HOME = home;
  process.env.XDG_RUNTIME_DIR = join(home, 'run');
  site = await startFlowsSite();
});

afterAll(async () => {
  for (const s of sessions) await call(s, 'close', {}, { spawn: false, timeoutMs: 5000 }).catch(() => undefined);
  await site.close();
  delete process.env.XDG_RUNTIME_DIR;
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  site.clear();
  site.buttonLabel = 'Publish';
});

const paths = (): string[] => site.writes().map((w) => w.path);

function write(steps: string, head = ''): string {
  const file = join(flows, `f${++seq}.yaml`);
  writeFileSync(file, `name: f${seq}\n${head}steps:\n${steps}\n`);
  return file;
}

const TOOL = 'tool: { description: d, effect: write, allowWrite: [127.0.0.1] }\n';

async function withEngine<T>(fn: (engine: EngineCore) => Promise<T>, open: Record<string, unknown> = { allowWrite: ['127.0.0.1'] }): Promise<T> {
  const engine = await EngineCore.create(`run-${++seq}`);
  try {
    await engine.open({ timeoutMs: 3000, ...open });
    return await fn(engine);
  } finally {
    await engine.shutdown();
  }
}

const flowRun = (file: string, params: Record<string, string> = {}, extra: Record<string, unknown> = {}): Promise<{ ok: boolean; text: string; blocked?: string }> =>
  withEngine(async (engine) => {
    const r = await engine.flowRun({ file, params, ...extra });
    return { ...(r.data as { ok: boolean; blocked?: string }), text: r.text };
  });

const routineRun = (file: string, params: Record<string, unknown> = {}, open?: Record<string, unknown>): Promise<RoutineResult & { text: string }> =>
  withEngine(async (engine) => {
    const r = await engine.routineRun({ file, params });
    return { ...(r.data as RoutineResult), text: r.text };
  }, open);

function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, ...env } });
    let out = '';
    let err = '';
    child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

describe('a captcha (RU1)', () => {
  const steps = (): string => `- open: ${site.origin}/captcha\n- reload: true\n- click: { role: button, name: Pay }`;

  test('stops the flow before the next step, and says how to go on', async () => {
    const run = await flowRun(write(steps()));
    expect(run).toMatchObject({ ok: false, blocked: 'captcha' });
    expect(run.text).toContain('blocked: captcha');
    expect(run.text).toContain('--from');
    expect(paths()).toEqual([]);
  });

  test('a flow can say it deals with it', async () => {
    const run = await flowRun(write(steps(), 'onBlocked: continue\n'));
    expect(run.ok, run.text).toBe(true);
    expect(paths()).toEqual(['/pay']);
  });
});

describe('what was sent is always told (RU2, RU3, RU16)', () => {
  test('a write with a steady rhythm counts', async () => {
    const run = await routineRun(write(`- open: ${site.origin}/steady\n- click: { role: button, name: Start }\n- wait: { text: finished }\n- assert: { text: never there }`, TOOL));
    expect(run.ok).toBe(false);
    expect(run.writes).toHaveLength(6);
    expect(run.retrySafe).toBe(false);
  });

  test('a write whose answer never came may have been processed', async () => {
    const run = await routineRun(write(`- open: ${site.origin}/lost\n- click: { role: button, name: Pay }\n- assert: { text: Paid }`, TOOL));
    expect(paths()).toContain('/no-answer');
    expect(run.text).toContain('POST /no-answer (no answer: it may have been processed)');
    expect(run.text).not.toContain('retry is safe');
  });

  test('a login page does not make a routine that has written start again', async () => {
    writeFileSync(join(flows, 'enter.yaml'), `name: enter\nsteps:\n- open: ${site.origin}/home\n`);
    const tool = 'tool: { description: d, effect: write, allowWrite: [127.0.0.1], login: enter, loginWhen: { text: Counter } }\n';
    const run = await routineRun(write(`- open: ${site.origin}/plus\n- click: { role: button, name: Add }\n- assert: { text: never there }`, tool));
    expect(run.loginRefreshed).toBeUndefined();
    expect(paths()).toEqual(['/plus']);
  });

  test('a file outside the allowed folders is found before anything is sent', async () => {
    const file = write(`- open: ${site.origin}/plus\n- click: { role: button, name: Add }\n- open: ${site.origin}/attach\n- upload: { label: Document }\n  value: ${join(home, 'elsewhere.txt')}`, TOOL);
    writeFileSync(join(home, 'elsewhere.txt'), 'x');
    const run = await routineRun(file);
    expect(run).toMatchObject({ ok: false, failedStep: '4', retrySafe: true });
    expect(run.text).toContain('nothing was run');
    expect(paths()).toEqual([]);
  });

  test('a failed flow lists its writes and the steps it did not run', async () => {
    const run = await flowRun(write(`- open: ${site.origin}/plus\n- click: { role: button, name: Add }\n- click: { role: button, name: Gone }\n- reload: true\n- back: true`));
    expect(run.text).toContain('step 3 failed: element not found: button «Gone»');
    expect(run.text).toContain('not run: steps 4-5');
    expect(run.text).toContain('writes: POST /plus 200');
  });
});

describe('what a page saves on its own (RU36)', () => {
  test.each([300, 1000, 3000])('a save %i ms after the last key arrives', async (ms) => {
    const run = await routineRun(write(`- open: ${site.origin}/autosave?ms=${ms}\n- fill: { label: Text }\n  value: saved`, TOOL));
    expect(run.ok, run.text).toBe(true);
    expect(site.writes()).toEqual([{ method: 'POST', path: '/autosave', body: { text: 'saved' } }]);
    expect(run.writes).toHaveLength(1);
  });

  test('an earlier write does not stand for the last save', async () => {
    const run = await routineRun(write(`- open: ${site.origin}/plus\n- click: { role: button, name: Add }\n- open: ${site.origin}/autosave?ms=2000\n- fill: { label: Text }\n  value: saved`, TOOL));
    expect(run.ok, run.text).toBe(true);
    expect(paths()).toEqual(['/plus', '/autosave']);
  });

  test('a save that never comes is said', async () => {
    const run = await routineRun(write(`- open: ${site.origin}/plus\n- click: { role: button, name: Add }\n- open: ${site.origin}/autosave?ms=60000\n- fill: { label: Text }\n  value: lost`, TOOL));
    expect(run.text).toContain('nothing was sent after «Text»');
  });

  test('an expected request is waited for', async () => {
    const run = await flowRun(write(`- open: ${site.origin}/autosave?ms=1500\n- fill: { label: Text }\n  value: saved\n  expect: { requests: ["POST /autosave 2xx"] }`));
    expect(run.ok, run.text).toBe(true);
  });
});

describe('params (RU24, RU35)', () => {
  test.each([
    ['an accent', '{{título}}'],
    ['a dash', '{{t-1}}'],
    ['a path', '{{ t.x }}'],
    ['a name every object has', '{{toString}}'],
    ['one nobody gave', '{{other}}'],
  ])('%s: nothing is run', async (_name, ref) => {
    const file = write(`- open: ${site.origin}/plus\n- click: { role: button, name: Add }\n- open: ${site.origin}/submit\n- fill: { label: Title }\n  value: "${ref}"`);
    await expect(flowRun(file)).rejects.toThrow('nothing was run');
    expect(paths()).toEqual([]);
  });

  test('one that the flow does not take is refused', async () => {
    const file = write(`- open: ${site.origin}/submit\n- fill: { label: Title }\n  value: "{{title}}"`);
    await expect(flowRun(file, { titel: 'x' })).rejects.toThrow('unknown param titel');
  });

  test('flow run follows the lists of the file, and puts the session back', async () => {
    const file = write(`- open: ${site.origin}/submit\n- click: { role: button, name: Publish }`, 'tool: { description: d, effect: write, allowWrite: [other.example] }\n');
    await withEngine(async (engine) => {
      await engine.flowRun({ file });
      expect(paths()).toEqual([]);
      expect(engine.session!.allowWrite).toEqual(['127.0.0.1']);
    });
  });
});

describe('when time runs out (RU26)', () => {
  test('the run stops at its limit, says where, and nothing is sent afterwards', async () => {
    const file = write(`- open: ${site.origin}/plus\n- click: { role: button, name: Add }\n- wait: { ms: 2500 }\n- click: { role: button, name: Add }`);
    await withEngine(async (engine) => {
      await engine.open({ url: `${site.origin}/home` });
      const r = await engine.flowRun({ file, limitMs: 2500 });
      expect((r.data as { ok: boolean }).ok).toBe(false);
      expect(r.text).toMatch(/step [34] failed: (?:not run, )?the time limit of 3 s ran out\n/);
      expect(r.text).toContain('writes: POST /plus 200');
      expect(paths()).toEqual(['/plus']);
    });
  });

  test('a caller that gives up is the last thing the page writes', async () => {
    const session = 'gives-up';
    sessions.push(session);
    await call(session, 'open', { url: `${site.origin}/home`, allowWrite: ['127.0.0.1'] });
    const steps = [`- open: ${site.origin}/plus`, ...Array<string>(4).fill('- click: { role: button, name: Add }\n- wait: { ms: 1500 }')].join('\n');
    await expect(call(session, 'flowRun', { file: write(steps) }, { timeoutMs: 3000 })).rejects.toThrow('timed out');
    const sent = paths().length;
    // The next answer comes once the abandoned run is over.
    await call(session, 'status', {});
    expect(sent).toBeLessThan(4);
    expect(paths()).toHaveLength(sent);
    // And the session writes again for whoever comes next.
    const next = await call(session, 'flowRun', { file: write(`- open: ${site.origin}/plus\n- click: { role: button, name: Add }`) });
    expect((next.data as { ok: boolean }).ok, next.text).toBe(true);
    expect(paths()).toHaveLength(sent + 1);
  });
});

describe('exit codes (RU17)', () => {
  test('a failed flow is 1, a blocked one 3, a good one 0; the same with --json', async () => {
    const session = 'codes';
    sessions.push(session);
    const good = write(`- open: ${site.origin}/plus`);
    const bad = write(`- open: ${site.origin}/plus\n- assert: { text: never there }`);
    const captcha = write(`- open: ${site.origin}/captcha\n- reload: true`);
    expect((await cli(['-s', session, 'flow', 'run', good])).code).toBe(0);
    expect(await cli(['-s', session, 'flow', 'run', bad])).toMatchObject({ code: 1 });
    const json = await cli(['-s', session, '--json', 'flow', 'run', bad]);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out).data).toMatchObject({ ok: false, failedStep: 2 });
    expect(await cli(['-s', session, 'flow', 'run', captcha])).toMatchObject({ code: 3 });
    expect(await cli(['-s', session, 'flow', 'check', captcha])).toMatchObject({ code: 3 });
  }, 60_000);
});

describe('flow check (PR10)', () => {
  const steps = (): string => `- open: ${site.origin}/submit\n- fill: { label: Title }\n  value: "{{title}}"\n- click: { role: button, name: Publish }\n  expect: { url: "/notes/*", requests: ["POST /submit 3xx"] }\n- assert: { text: Note saved }`;

  const check = (file: string): Promise<{ ok: boolean; text: string; blocked?: string }> =>
    withEngine(async (engine) => {
      const before = engine.session!.activeTabId;
      const r = await engine.flowCheck({ file });
      expect(engine.session!.allowWrite).toEqual(['127.0.0.1']);
      expect(engine.session!.activeTabId).toBe(before);
      expect(engine.session!.context.pages()).toHaveLength(1);
      return { ...(r.data as { ok: boolean; blocked?: string }), text: r.text };
    });

  test('a flow that still fits: says what it would send, and sends nothing', async () => {
    const r = await check(write(steps()));
    expect(r.ok, r.text).toBe(true);
    expect(r.text).toContain('[3] click ok · would send POST /submit');
    expect(r.text).toContain('[4] not checked');
    expect(site.writes()).toEqual([]);
  });

  test('a renamed button is a change', async () => {
    site.buttonLabel = 'Send';
    const r = await check(write(steps()));
    expect(r.ok).toBe(false);
    expect(r.text).toContain('no longer matches the site at step 3: element not found: button «Publish»');
    expect(site.writes()).toEqual([]);
  });

  test('checking first does not leave the session unable to write', async () => {
    const file = write(steps());
    const engine = await EngineCore.create(`check-${Date.now()}`);
    try {
      await engine.flowCheck({ file });
      const run = await engine.flowRun({ file, params: { title: 'Hi' } });
      expect((run.data as { ok: boolean }).ok, run.text).toBe(true);
      expect(run.text).not.toContain('closed');
      expect(site.writes()).toHaveLength(1);

      // An allowlist somebody chose stays, and the failure says it was that.
      await engine.open({ allowWrite: [] });
      const held = await engine.flowRun({ file, params: { title: 'Hi' } });
      expect(held.text).toContain('Its write was blocked: rastro open --allow-write 127.0.0.1');
      expect(site.writes()).toHaveLength(1);
    } finally {
      await engine.shutdown();
    }
  });

  test('a form that now goes somewhere else is a change', async () => {
    const r = await check(write(steps().replace('POST /submit', 'POST /create')));
    expect(r.ok).toBe(false);
    expect(r.text).toContain('expected POST /create 3xx, the page would now send POST /submit');
  });
});

test('saving over a flow keeps the one before and says so (RU32)', async () => {
  const file = join(flows, 'kept.yaml');
  writeFileSync(file, 'name: mine\nsteps: []\n');
  await withEngine(async (engine) => {
    await engine.open({ url: `${site.origin}/home?ticket=ST-12345-abc&tab=2` });
    const saved = await engine.flowSave({ file });
    expect(saved.text).toContain('.bak');
  });
  const text = readFileSync(file, 'utf8');
  expect(text).not.toContain('ST-12345');
  expect(text).toContain('/home?ticket={{ticket}}&tab=2');
  expect(existsSync(`${file}.bak`)).toBe(true);
});
