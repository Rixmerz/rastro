// A site changes after its routine was linked. Whatever the change, what
// `auto` says has to match what the site published: once and in the right
// section, or a failure and nothing. Real browser, real HTTP replay.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { EngineCore } from '../src/engine/engine.ts';
import { recordLinkRun } from '../src/routines/link-state.ts';
import { dispatchRoutine, type CallFn } from '../src/routines/dispatch.ts';
import { isRoutine, readRoutine, type Routine } from '../src/routines/registry.ts';
import type { RoutineResult } from '../src/routines/result.ts';
import { html, redirect, startRecordingServer, type Handler, type RecordingServer } from './helpers/recording-server.ts';

type Version = 'as linked' | 'options renumbered' | 'token moved' | 'new hidden field' | 'error by redirect' | 'moderation' | 'post moved' | 'post moved with 308';

let version: Version = 'as linked';
let published: string[] = [];
let posts = 0;
let tokens = 0;
let token = '';

const sections = (): Record<string, string> => (version === 'options renumbered' ? { 4: 'Tasks', 3: 'News' } : { 3: 'Tasks', 4: 'News' });

function formPage(error = ''): string {
  token = `Tk${++tokens}xYz98765`;
  const moved = version === 'token moved';
  const script = moved ? ` onsubmit="const i=document.createElement('input');i.type='hidden';i.name='token';i.value=document.querySelector('meta[name=csrf]').content;this.append(i)"` : '';
  const options = Object.entries(sections()).map(([value, name]) => `<option value="${value}">${name}</option>`).join('');
  return `${moved ? `<meta name="csrf" content="${token}">` : ''}<h1>New</h1>${error}<form method="post" action="${version === 'post moved' ? '/publish2' : '/publish'}"${script}>
    ${moved ? '' : `<input type="hidden" name="csrf" value="${token}">`}${version === 'new hidden field' ? '<input type="hidden" name="version" value="2">' : ''}
    <label>Section <select name="section">${options}</select></label><label>Title <input name="title"></label><button>Publish</button></form>`;
}

const site: Handler = (r, res) => {
  const url = new URL(r.url, 'http://x');
  if (r.method === 'GET') {
    // The browser asks for an icon on its own; that must not hand out a new token.
    if (url.pathname !== '/new' && url.pathname !== '/ok') return html(res, '', 404);
    const said = url.searchParams.has('error') ? 'It could not be published' : url.searchParams.has('pending') ? 'In review' : 'Published';
    return html(res, url.pathname === '/ok' ? `<h1>${said}</h1>` : formPage());
  }
  posts++;
  const sent = new URLSearchParams(r.text);
  if (version === 'post moved' && url.pathname !== '/publish2') return html(res, 'gone', 404);
  if (version === 'post moved with 308' && url.pathname === '/publish') return redirect(res, '/publish2', 308);
  if ((sent.get('csrf') ?? sent.get('token')) !== token) return html(res, formPage('<p>expired token</p>'));
  if (version === 'new hidden field' && sent.get('version') !== '2') return html(res, formPage('<p>version is missing</p>'));
  if (version === 'error by redirect') return redirect(res, '/ok?error=version');
  if (version === 'moderation') return redirect(res, '/ok?pending=1');
  published.push(`${sent.get('title')} in ${sections()[sent.get('section') ?? '']}`);
  redirect(res, '/ok');
};

let home: string;
let server: RecordingServer;
let engine: EngineCore;
let file: string;
let call: CallFn;

const routine = (): Routine => {
  const entry = readRoutine(file);
  if (!isRoutine(entry)) throw new Error('not a routine');
  return entry;
};
const run = async (title: string, on: 'auto' | 'http' | 'browser' = 'auto'): Promise<{ text: string; result: RoutineResult }> => {
  const { text, data } = await dispatchRoutine(routine(), { title }, 'changes', { engine: on, callFn: call, timeoutMs: 60_000 });
  return { text, result: data as RoutineResult };
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'rastro-changes-'));
  process.env.RASTRO_HOME = home;
  mkdirSync(join(home, 'flows'), { recursive: true });
  server = await startRecordingServer(site);
  file = join(home, 'flows', 'notice.yaml');
  writeFileSync(
    file,
    `name: notice
tool: { description: publish a notice, effect: write }
params: { title: { type: string, description: its title } }
steps:
  - open: ${server.origin}/new
  - select: { role: combobox, name: Section }
    value: Tasks
  - fill: { role: textbox, name: Title }
    value: "{{title}}"
  - click: { role: button, name: Publish }
    expect: { url: /ok, requests: ["POST /publish* 3xx"] }
`,
  );
  engine = await EngineCore.create('changes');
  await engine.open({ timeoutMs: 3000 });
  call = (_s, method, params) => (engine as unknown as Record<string, (p: unknown) => ReturnType<CallFn>>)[method]!(params);
  await engine.flowLink({ file, params: { title: 'First' } });
  const second = await run('Second');
  expect(second.text).toContain('verified, so auto runs it over http');
}, 60_000);

afterAll(async () => {
  await engine.shutdown();
  await server.close();
  rmSync(home, { recursive: true, force: true });
});

describe('the site changes after the link', () => {
  const cases: { change: Version; engine?: 'http' | 'browser'; publishes: boolean; posts: number; says?: RegExp }[] = [
    { change: 'as linked', engine: 'http', publishes: true, posts: 1 },
    { change: 'options renumbered', engine: 'http', publishes: true, posts: 1 },
    { change: 'new hidden field', engine: 'http', publishes: true, posts: 1 },
    { change: 'post moved', engine: 'http', publishes: true, posts: 1 },
    { change: 'post moved with 308', engine: 'http', publishes: true, posts: 2 },
    // Sent once, refused by the site: saying so is right, repeating it in the browser is not.
    { change: 'token moved', engine: 'http', publishes: false, posts: 1, says: /do NOT retry/ },
    { change: 'error by redirect', engine: 'http', publishes: false, posts: 1, says: /landed on \/ok\?error, recorded \/ok/ },
    { change: 'moderation', engine: 'http', publishes: false, posts: 1, says: /landed on \/ok\?pending, recorded \/ok/ },
  ];

  test.each(cases.map((c) => [c.change, c] as const))('%s', async (_name, c) => {
    // Every case starts from a trusted recipe, whatever the one before did to it.
    const { hash } = routine().link!;
    recordLinkRun(hash!, { title: 'a' });
    recordLinkRun(hash!, { title: 'b' });
    version = c.change;
    published = [];
    posts = 0;
    const { text, result } = await run('Notice');
    expect({ ok: result.ok, engine: result.engine, published, posts }, text).toEqual({ ok: c.publishes, engine: c.engine, published: c.publishes ? ['Notice in Tasks'] : [], posts: c.posts });
    if (c.says) expect(text).toMatch(c.says);
    // A write the site did not take as recorded: the recipe has to prove itself again.
    expect(routine().link!.verified).toBe(c.publishes);
  });
});
