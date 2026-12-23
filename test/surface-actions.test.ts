// One row per action, per engine method and per command: a new one without a
// row fails here. What an action did is asked of the server, not of the tool.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { ACT_KINDS, type ActKind } from '../src/core/act-kinds.ts';
import type { ActionRecord, EffectSummary } from '../src/core/types.ts';
import { EngineCore } from '../src/engine/engine.ts';
import { USAGE } from '../src/cli/args.ts';
import { startSurfaceServer, type SurfaceServer } from './fixtures/surface-pages.ts';

let home: string;
let server: SurfaceServer;
let e: EngineCore;
let uploads: string;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'rastro-actions-'));
  process.env.RASTRO_HOME = home;
  uploads = join(home, 'files');
  mkdirSync(uploads);
  writeFileSync(join(uploads, 'one.txt'), '1');
  writeFileSync(join(uploads, 'two.txt'), '2');
  server = await startSurfaceServer();
  e = await EngineCore.create('actions');
  await e.open({ timeoutMs: 6000, quietMs: 400, allowUpload: [uploads] });
}, 60_000);

afterAll(async () => {
  await e.shutdown();
  await server.close();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  server.reset();
});

/** Ref of the `nth` control the view shows with this role and name. */
async function ref(role: string, name: string, nth = 0): Promise<string> {
  const { text } = await e.view({ find: name });
  const found = [...text.matchAll(/\[(\S+)\] (\S+) «([^»]*)»/g)].filter((m) => m[2] === role && m[3] === name);
  if (!found[nth]) throw new Error(`no ${role} «${name}» in:\n${text}`);
  return found[nth][1]!;
}

const at = (path: string): Promise<unknown> => e.goto({ url: `${server.origin}${path}` });
/** The page tells the server without the action waiting for it. */
const logged = (entry: string | RegExp): Promise<void> => expect.poll(() => server.log().some((l) => (typeof entry === 'string' ? l === entry : entry.test(l))), { timeout: 5000 }).toBe(true);
const lastAction = (): ActionRecord => e.store.lastAction()!;
const summaryOf = (data: unknown): EffectSummary => (data as { summary: EffectSummary }).summary;

const ACTIONS: Record<ActKind, () => Promise<void>> = {
  click: async () => {
    await at('/mouse');
    await e.act({ kind: 'click', ref: await ref('button', 'Target'), modifiers: ['Control'] });
    await logged('click ctrl');
    await e.act({ kind: 'click', text: 'contract.pdf', button: 'right' });
    await logged('menu');
    expect(lastAction()).toMatchObject({ kind: 'click', button: 'right', targetName: 'contract.pdf' });
  },
  dblclick: async () => {
    await at('/mouse');
    await e.act({ kind: 'dblclick', ref: await ref('button', 'Target') });
    await logged('double');
  },
  fill: async () => {
    await at('/form');
    const res = await e.act({ kind: 'fill', ref: await ref('textbox', 'Name'), value: 'Ana María' });
    expect(res.text).toContain('= «Ana María»');
    const changed = await e.act({ kind: 'fill', ref: await ref('textbox', 'Amount'), value: '1.250,50' });
    expect(changed.text).toContain('field now holds «125050», not «1.250,50»');
  },
  clear: async () => {
    await at('/form');
    const name = await ref('textbox', 'Name');
    await e.act({ kind: 'fill', ref: name, value: 'Ana' });
    const res = await e.act({ kind: 'clear', ref: name });
    expect(res.text).toContain('= «»');
    // A flow has no `clear`: it is a `fill` with nothing.
    expect(lastAction()).toMatchObject({ kind: 'fill', value: '' });
  },
  type: async () => {
    await at('/form');
    const res = await e.act({ kind: 'type', ref: await ref('textbox', 'Name'), value: 'abc' });
    expect(res.text).toContain('= «abc»');
    // After what is there, also when the field had lost the focus.
    await e.eval({ expr: 'document.activeElement.blur()' });
    expect((await e.act({ kind: 'type', ref: await ref('textbox', 'Name'), value: 'def' })).text).toContain('= «abcdef»');
  },
  press: async () => {
    await at('/keys');
    // On the page itself, with and without the `-` the skill used to document.
    await e.act({ kind: 'press', value: 'Control+k' });
    await e.act({ kind: 'press', ref: '-', value: 'Control+k' });
    await expect.poll(() => server.log().filter((l) => l === 'palette').length).toBe(2);
    await e.act({ kind: 'press', ref: await ref('button', 'Copy link'), value: 'Enter' });
    await logged('pressed');
  },
  select: async () => {
    await at('/form');
    const one = await e.act({ kind: 'select', ref: await ref('combobox', 'Country'), value: 'Chile' });
    expect(one.text).toContain('= «Chile»');
    const many = await e.act({ kind: 'select', ref: await ref('listbox', 'Extras'), values: ['Spa', 'Crib'] });
    expect(many.text).toContain('= «Spa, Crib»');
  },
  check: async () => {
    await at('/form');
    await e.act({ kind: 'check', ref: await ref('checkbox', 'I accept') });
    expect((await e.view({ find: 'I accept' })).text).toContain('checkbox «I accept» [x]');
    // One that is not there at all: only its label is.
    await at('/cards');
    await e.act({ kind: 'check', ref: await ref('checkbox', 'Send me news') });
    await logged('news true');
  },
  uncheck: async () => {
    await at('/form');
    const box = await ref('checkbox', 'I accept');
    await e.act({ kind: 'check', ref: box });
    await e.act({ kind: 'uncheck', ref: box });
    expect((await e.view({ find: 'I accept' })).text).not.toContain('[x]');
  },
  hover: async () => {
    await at('/mouse');
    const res = await e.act({ kind: 'hover', ref: await ref('button', 'Hover me') });
    expect(res.text).toContain('Tip shown');
  },
  scroll: async () => {
    await at('/tall');
    expect((await e.act({ kind: 'scroll', value: 'down' })).text).toMatch(/page moved \d+px/);
    expect((await e.act({ kind: 'scroll', value: 'bottom' })).text).toMatch(/page moved \d+px \(100% of/);
    expect((await e.act({ kind: 'scroll', value: 'down' })).text).toContain('did not move: page already at the end');
    expect((await e.act({ kind: 'scroll', ref: await ref('button', 'Top button') })).text).toContain('now in view');
    await at('/panel');
    expect((await e.act({ kind: 'scroll', value: 'down' })).text).toMatch(/panel moved \d+px/);
    await at('/feed');
    expect((await e.act({ kind: 'scroll', until: 'Post 150.' })).text).toMatch(/«Post 150\.» is there after \d+ screens/);
    await expect(e.act({ kind: 'scroll', until: 'Post 900.' })).rejects.toThrow(/reached the end of the page/);
  },
  upload: async () => {
    await at('/files');
    await e.act({ kind: 'upload', ref: await ref('button', 'Many files'), values: [join(uploads, 'one.txt'), join(uploads, 'two.txt')] });
    await logged('got one.txt+two.txt');
    const button = await ref('button', 'Choose photo');
    expect((await e.act({ kind: 'click', ref: button })).text).toContain(`rastro upload ${button} <file>`);
    await e.act({ kind: 'upload', ref: button, value: join(uploads, 'one.txt') });
    await logged('got hidden one.txt');
    await expect(e.act({ kind: 'upload', ref: await ref('button', 'One file'), values: [join(uploads, 'one.txt'), join(uploads, 'two.txt')] })).rejects.toThrow(/takes one file \(got 2\)/);
  },
  drag: async () => {
    await at('/mouse');
    const res = await e.act({ kind: 'drag', ref: await ref('button', 'Card one'), to: 'Column done' });
    expect(res.text).toContain('moved');
    await logged('dropped');
    expect(lastAction().to?.name ?? lastAction().to?.text).toBe('Column done');
  },
};

describe('every action does its work', () => {
  test.each(ACT_KINDS)('%s', async (kind) => {
    await ACTIONS[kind]();
  }, 60_000);
});

/** Methods with their own test elsewhere, and where. */
const ELSEWHERE: Record<string, string> = {
  recordStart: 'flows-engine.test.ts',
  recordStop: 'flows-engine.test.ts',
  flowRun: 'flows-engine.test.ts',
  routineRun: 'read-engine.test.ts',
  flowLink: 'read-engine.test.ts',
  close: 'surface-behaviour.test.ts',
  report: 'page-tools.test.ts',
  pageTool: 'page-tools.test.ts',
  stateExport: 'settings.test.ts',
  stateImport: 'settings.test.ts',
  allow: 'guard.test.ts',
  approve: 'guard.test.ts',
};

/** Methods only the flood coordinator calls, tested by running it. */
const BY_FLOOD = ['floodStep', 'floodExport', 'floodImport'];

const METHODS: Record<string, () => Promise<void>> = {
  open: async () => {
    expect((await e.open({ url: `${server.origin}/form` })).text).toMatch(/^#\d+ /);
  },
  goto: async () => {
    expect(summaryOf((await e.goto({ url: `${server.origin}/table` })).data).requests).toBeGreaterThan(0);
  },
  back: async () => {
    await at('/form');
    await at('/table');
    expect((await e.back()).text).toContain('→ /form');
  },
  forward: async () => {
    await at('/form');
    await at('/table');
    await e.back();
    expect((await e.forward()).text).toContain('→ /table');
  },
  reload: async () => {
    await at('/form');
    await e.act({ kind: 'fill', ref: await ref('textbox', 'Name'), value: 'gone' });
    await e.reload();
    expect((await e.view({ find: 'Name' })).text).not.toContain('gone');
  },
  view: async () => {
    await at('/form');
    expect((await e.view({})).text).toContain('button «Send order»');
  },
  read: async () => {
    await at('/table');
    expect((await e.read({ find: 'Customer 3' })).text).toContain('1043 | Customer 3 | $21.00');
  },
  act: async () => ACTIONS.click(),
  detail: async () => {
    await at('/form');
    expect((await e.detail({ ref: await ref('combobox', 'Country') })).text).toMatch(/combobox «Country» · = «Choose» · options: «Choose», «Argentina», «Chile» · <select>/);
  },
  fillForm: async () => {
    await at('/form');
    const res = await e.fillForm({
      fields: [
        { ref: await ref('textbox', 'Name'), value: 'Ana' },
        { ref: await ref('combobox', 'Country'), value: 'Argentina' },
        { ref: await ref('listbox', 'Extras'), values: ['Spa', 'Parking'] },
        { ref: await ref('checkbox', 'I accept'), checked: true },
        { ref: await ref('radio', 'Cash'), value: 'yes' },
        { ref: await ref('textbox', 'Day'), value: '2027-04-15' },
        { ref: await ref('textbox', 'Hour'), value: '17:30' },
      ],
      submit: await ref('button', 'Send order'),
    });
    await logged('order Ana|||ar|2027-04-15|17:30 Spa+Parking true cash');
    // Between the two there may be news of the page's own log requests.
    expect(res.text).toMatch(/^#\d+-#\d+ · 7 fields set\n(?:late from .*\n)*#\d+ · .*«Order received»$/);
    expect((res.data as { actions: number[] }).actions).toHaveLength(8);
  },
  steps: async () => {
    await at('/form');
    const name = await ref('textbox', 'Name');
    const res = await e.steps({ steps: [{ do: 'act', kind: 'fill', ref: name, value: 'Ana' }, { do: 'wait', text: 'Order' }, { do: 'read' }] });
    expect(res.data).toMatchObject({ ok: true, ran: 3, of: 3 });
  },
  wait: async () => {
    await at('/late');
    expect((await e.wait({ text: 'Ready now' })).text).toMatch(/^«Ready now» is there · \d/);
  },
  dialog: async () => {
    await at('/dialogs');
    expect((await e.dialog({})).text).toContain('nothing armed');
  },
  history: async () => {
    await at('/form');
    expect((await e.history({ limit: 1 })).text).toMatch(/^#\d+ goto .*\/form/);
  },
  effects: async () => {
    await at('/form');
    expect((await e.effects({ action: lastAction().id })).text).toContain('GET /form 200');
  },
  trace: async () => {
    await at('/form');
    const all = (await e.trace({})).data as { id: number }[];
    expect(((await e.trace({ limit: 2 })).data as { id: number }[]).map((x) => x.id)).toEqual(all.slice(-2).map((x) => x.id));
  },
  request: async () => {
    await at('/form');
    const id = e.store.requests().filter((r) => r.url.endsWith('/form')).at(-1)!.id;
    expect((await e.request({ id })).text).toContain('200');
  },
  snapshot: async () => {
    await at('/form');
    expect((await e.snapshot({ action: lastAction().id })).text).toContain('Send order');
  },
  screenshot: async () => {
    const [file] = (await e.screenshot({})).files!;
    expect(readFileSync(file!).subarray(1, 4).toString()).toBe('PNG');
  },
  console: async () => {
    await at('/noise');
    await e.act({ kind: 'click', ref: await ref('button', 'Log') });
    expect((await e.console({})).text).toMatch(/log «fine».*\n.*«careful».*\nerror «broken»/);
    expect((await e.console({ errors: true })).text).toMatch(/^error «broken»[^\n]*$/);
    await e.act({ kind: 'click', ref: await ref('button', 'Quiet') });
    expect((await e.console({})).text).toMatch(/^nothing in the console since #\d+ \(--all/);
    expect((await e.console({ all: true })).text).toContain('broken');
  },
  cookies: async () => {
    await e.session!.context.addCookies([{ name: 'sid', value: 'v4lue-of-it', url: server.origin }]);
    const { text } = await e.cookies({});
    expect(text).toContain('sid=');
    expect(text).not.toContain('v4lue-of-it');
  },
  storage: async () => {
    await at('/');
    await e.eval({ expr: "localStorage.setItem('theme', 'dark')" });
    expect((await e.storage({})).text).toContain('local theme=«dark»');
  },
  viewport: async () => {
    expect((await e.viewport({})).data).toBeNull();
  },
  tabs: async () => {
    expect((await e.tabs({})).text).toMatch(/^\* t\d/);
  },
  eval: async () => {
    expect((await e.eval({ expr: '1 + 1' })).text).toBe('2');
    await expect(e.eval({ expr: 'nope.x' })).rejects.toThrow(/^ReferenceError: nope is not defined$/);
  },
  replay: async () => {
    await expect(e.replay({ id: 'r1' })).rejects.toThrow(/requires --yes/);
  },
  export: async () => {
    const [file] = (await e.export({ format: 'har' })).files!;
    expect(JSON.parse(readFileSync(file!, 'utf8'))).toHaveProperty('log');
  },
  flowSave: async () => {
    await at('/form');
    await e.act({ kind: 'fill', ref: await ref('textbox', 'Name'), value: 'Ana' });
    const file = join(home, 'saved.yaml');
    const to = lastAction().id;
    await e.flowSave({ file, from: to - 1, to });
    expect(readFileSync(file, 'utf8')).toContain('Ana');
  },
  flowExport: async () => {
    const file = join(home, 'small.yaml');
    writeFileSync(file, `name: small\nsteps:\n  - open: ${server.origin}/form\n`);
    const [out] = (await e.flowExport({ file, format: 'playwright' })).files!;
    expect(readFileSync(out!, 'utf8')).toContain('/form');
  },
  flowCheck: async () => {
    const file = join(home, 'check.yaml');
    writeFileSync(file, `name: check\nsteps:\n  - open: ${server.origin}/form\n  - fill: { label: Name }\n    value: Ana\n`);
    expect((await e.flowCheck({ file })).text).toContain('still matches the site · 2 of 2 steps checked · nothing was sent');
  },
  flowImport: async () => {
    const file = join(home, 'chrome.json');
    writeFileSync(file, JSON.stringify({ title: 'rec', steps: [{ type: 'navigate', url: `${server.origin}/form` }] }));
    const out = join(home, 'imported.yaml');
    await e.flowImport({ file, out });
    expect(readFileSync(out, 'utf8')).toContain('/form');
  },
  downloads: async () => {
    expect((await e.downloads()).text).toMatch(/^no downloads$|bytes/);
  },
  status: async () => {
    expect((await e.status()).text).toContain('session open');
  },
};

describe('every engine method answers', () => {
  const source = readFileSync(new URL('../src/core/types.ts', import.meta.url), 'utf8');
  const union = /export type RpcMethod =([^;]*);/.exec(source)![1]!;
  const declared = [...union.matchAll(/'(\w+)'/g)].map((m) => m[1]!);

  test('none without a row', () => {
    expect(declared.filter((m) => METHODS[m] === undefined && ELSEWHERE[m] === undefined && !BY_FLOOD.includes(m))).toEqual([]);
    const coordinator = readFileSync(new URL('../src/flood/coordinator.ts', import.meta.url), 'utf8');
    for (const method of BY_FLOOD) expect(coordinator, method).toContain(`'${method}'`);
    for (const [method, file] of Object.entries(ELSEWHERE)) {
      const path = new URL(file, import.meta.url);
      expect(existsSync(path) && readFileSync(path, 'utf8').includes(`${method}(`), `${method} in ${file}`).toBe(true);
    }
  });

  test.each(Object.keys(METHODS))('%s', async (method) => {
    await METHODS[method]!();
  }, 60_000);
});

/** What the command calls, or the file that runs it when it has no method. */
const COMMANDS: Record<string, string> = {
  ...Object.fromEntries([...ACT_KINDS, 'act'].map((k) => [k, 'act'])),
  ...Object.fromEntries(['open', 'goto', 'viewport', 'back', 'forward', 'reload', 'view', 'read', 'wait', 'dialog', 'steps', 'detail', 'history', 'effects', 'trace', 'request', 'snapshot', 'screenshot', 'console', 'cookies', 'storage', 'tabs', 'eval', 'replay', 'export', 'status', 'close'].map((c) => [c, c])),
  'record start': 'recordStart',
  'record stop': 'recordStop',
  'flow save': 'flowSave',
  'flow run': 'flowRun',
  'flow export': 'flowExport',
  'flow link': 'flowLink',
  'flow check': 'flowCheck',
  'flow import': 'flowImport',
  'flow emit': 'emit.test.ts',
  kill: 'daemon.test.ts',
  secret: 'vault.test.ts',
  routine: 'routines.test.ts',
  'routine list': 'surface-cli.test.ts',
  'routine show': 'surface-cli.test.ts',
  'routine run': 'routineRun',
  'routine trust': 'trust.test.ts',
  allow: 'allow',
  approve: 'approve',
  deny: 'approve',
  flood: 'flood-engine.test.ts',
  'flood status': 'surface-cli.test.ts',
  'flood show': 'surface-cli.test.ts',
  'flood resume': 'flood-engine.test.ts',
  'flood stop': 'surface-cli.test.ts',
  'flood rm': 'flood-life.test.ts',
  'flood list': 'surface-cli.test.ts',
  'page-tool': 'page-tools.test.ts',
  downloads: 'downloads',
  report: 'page-tools.test.ts',
  doctor: 'platform.test.ts',
  session: 'settings.test.ts',
  profiles: 'profile-cli.test.ts',
  profile: 'profile-cli.test.ts',
  mcp: 'mcp.test.ts',
  gc: 'cli.test.ts',
  purge: 'cli.test.ts',
};

test('every command leads to a tested method or has a test of its own', () => {
  const files = readdirSync(new URL('.', import.meta.url));
  const loose = Object.keys(USAGE).filter((c) => {
    const to = COMMANDS[c];
    return to === undefined || !(to in METHODS || to in ELSEWHERE || files.includes(to));
  });
  expect(loose).toEqual([]);
});
