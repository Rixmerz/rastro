// Real pages, linked and replayed: the last browser run and the HTTP run use
// the same values, and the site must not be able to tell them apart.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { EngineCore } from '../src/engine/engine.ts';
import { dispatchRoutine, type CallFn } from '../src/routines/dispatch.ts';
import { isRoutine, readRoutine } from '../src/routines/registry.ts';
import type { RoutineResult } from '../src/routines/result.ts';
import { html, json, redirect, startRecordingServer, type Handler, type Received, type RecordingServer } from './helpers/recording-server.ts';

const site: Handler = (r, res) => {
  const url = new URL(r.url, 'http://x');
  if (url.pathname === '/api/rows') {
    const n = Number(url.searchParams.get('page'));
    return json(res, { rows: [5, 6, 7, 8, 9].slice((n - 1) * 2, n * 2).map((id) => ({ id })) });
  }
  if (r.method !== 'GET') return url.pathname === '/save' ? redirect(res, '/done') : json(res, { ok: true });
  if (url.pathname === '/worker.js') return void res.writeHead(200, { 'content-type': 'text/javascript' }).end("onmessage = () => fetch('/log', { method: 'POST', body: 'from the worker' }).then(() => postMessage(1))");
  const pages: Record<string, string> = {
    '/done': '<h1>Saved</h1>',
    '/form': '<form method="post" action="/save"><label>Year <input name="año"></label><label>Text <textarea name="text"></textarea></label><button name="op" value="save">Save</button></form>',
    '/attach': '<form method="post" action="/save" enctype="multipart/form-data"><input type="hidden" name="k" value="1"><label>Doc <input type="file" name="doc"></label><button>Save</button></form>',
    '/put': `<label>Doc <input type="file"></label><p id="said"></p><script>
      document.querySelector('input').onchange = async (e) => { const f = e.target.files[0]; await fetch('/files/' + encodeURIComponent(f.name), { method: 'PUT', body: f, headers: { 'content-type': f.type } }); said.textContent = 'Uploaded'; };
      </script>`,
    '/rows': `<ul></ul><script>fetch('/api/rows?page=1', { headers: { 'x-list': '1' } }).then((r) => r.json()).then((l) => { document.querySelector('ul').innerHTML = l.rows.map((x) => '<li>Row ' + x.id).join(''); });</script>`,
    '/beacon': `<button onclick="navigator.sendBeacon('/log', 'x'); this.textContent = 'Sent'">Send</button>`,
    '/worker': `<button>Send</button><script>const w = new Worker('/worker.js'); w.onmessage = () => { document.querySelector('button').textContent = 'Sent'; }; document.querySelector('button').onclick = () => w.postMessage(1);</script>`,
  };
  const body = pages[url.pathname];
  if (url.pathname === '/form') return void res.writeHead(200, { 'content-type': 'text/html; charset=windows-1252' }).end(Buffer.from(body!, 'latin1'));
  html(res, body ?? '', body === undefined ? 404 : 200);
};

let home: string;
let server: RecordingServer;
let engine: EngineCore;
let call: CallFn;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'rastro-live-'));
  process.env.RASTRO_HOME = home;
  mkdirSync(join(home, 'flows'), { recursive: true });
  for (const [i, bytes] of [[0, 1, 2, 255], [200, 13, 10, 0], [9, 128, 7]].entries()) writeFileSync(join(home, `file ${i}.bin`), Buffer.from(bytes));
  server = await startRecordingServer(site);
  engine = await EngineCore.create('live');
  await engine.open({ timeoutMs: 5000 });
  call = (_s, method, params) => (engine as unknown as Record<string, (p: unknown) => ReturnType<CallFn>>)[method]!(params);
}, 60_000);

beforeEach(() => {
  server.log.length = 0;
});

afterAll(async () => {
  await engine.shutdown();
  await server.close();
  rmSync(home, { recursive: true, force: true });
});

function flow(name: string, effect: 'read' | 'write', params: string, steps: string): string {
  const file = join(home, 'flows', `${name}.yaml`);
  writeFileSync(file, `name: ${name}\ntool: { description: ${name}, effect: ${effect}, allowUpload: [${JSON.stringify(home)}] }\n${params ? `params: { ${params} }\n` : ''}steps:\n${steps.replaceAll('SITE', server.origin)}`);
  return file;
}

async function run(file: string, params: Record<string, string>, on: 'browser' | 'auto'): Promise<{ text: string; result: RoutineResult; sent: Received[] }> {
  server.log.length = 0;
  const routine = readRoutine(file);
  if (!isRoutine(routine)) throw new Error(`not a routine: ${file}`);
  const { text, data } = await dispatchRoutine(routine, params, 'live', { engine: on, callFn: call, timeoutMs: 60_000 });
  return { text, result: data as RoutineResult, sent: [...server.log] };
}

/** What a site can tell a request by, the multipart boundary aside. */
const told = (r: Received): unknown => {
  const type = r.headers['content-type'];
  const boundary = /boundary=(\S+)/.exec(type ?? '')?.[1];
  const body = r.body.toString('latin1');
  return { request: `${r.method} ${r.url}`, type: boundary ? type!.replace(boundary, 'B') : type, body: boundary ? body.replaceAll(boundary, 'B') : body, list: r.headers['x-list'] };
};
const ofSite = (log: Received[]): unknown[] => log.filter((r) => r.url !== '/favicon.ico').map(told);

const PATH = 'file: { type: path, description: a file }';
const cases = [
  {
    name: 'a form of a page in windows-1252',
    file: () => flow('latin', 'write', 'year: { type: string, description: a }, text: { type: string, description: b }', '  - open: SITE/form\n  - fill: { role: textbox, name: Year }\n    value: "{{year}}"\n  - fill: { role: textbox, name: Text }\n    value: "{{text}}"\n  - click: { role: button, name: Save }\n    expect: { url: /done }\n'),
    params: (i: number) => ({ year: ['Año', 'Mañana', 'ñandú €'][i]!, text: ['one', 'two "2"', 'a\nb & 漢'][i]! }),
  },
  {
    name: 'a file in a form',
    file: () => flow('attach', 'write', PATH, '  - open: SITE/attach\n  - upload: { label: Doc }\n    value: "{{file}}"\n  - click: { role: button, name: Save }\n    expect: { url: /done }\n'),
    params: (i: number) => ({ file: join(home, `file ${i}.bin`) }),
  },
  {
    name: 'a binary file that is the whole body',
    file: () => flow('put', 'write', PATH, '  - open: SITE/put\n  - upload: { label: Doc }\n    value: "{{file}}"\n  - wait: { text: Uploaded }\n'),
    params: (i: number) => ({ file: join(home, `file ${i}.bin`) }),
  },
  {
    name: 'a list captured page by page',
    file: () => flow('rows', 'read', '', '  - open: SITE/rows\n  - wait: { text: Row 6 }\n  - capture: { request: "GET /api/rows* 2xx", json: rows, pages: 2 }\n    as: rows\n'),
    params: () => ({}),
  },
];

test.each(cases)('$name', { timeout: 60_000 }, async ({ file: make, params }) => {
  const file = make();
  await engine.flowLink({ file, params: params(0) });
  const second = await run(file, params(1), 'browser');
  expect(second.text).toContain('recipe: sends what the browser sent; verified');

  const browser = await run(file, params(2), 'browser');
  const http = await run(file, params(2), 'auto');
  expect(http.result, http.text).toMatchObject({ ok: true, engine: 'http' });
  // Pages the recipe has no use for are the browser's alone.
  const seen = ofSite(http.sent);
  const writes = (list: unknown[]): unknown[] => list.filter((r) => !(r as { request: string }).request.startsWith('GET /') || (r as { list?: string }).list !== undefined);
  expect(writes(seen)).toEqual(writes(ofSite(browser.sent)));
  expect(writes(seen).length).toBeGreaterThan(0);
  expect(http.result.outputs).toEqual(browser.result.outputs);
  if (http.result.outputs) expect(http.result.outputs).toEqual({ rows: [{ id: 5 }, { id: 6 }, { id: 7 }, { id: 8 }] });
});

test('a flow with an if is refused before anything runs', async () => {
  const file = flow('branch', 'write', '', '  - open: SITE/form\n  - if: { text: Saved }\n    then: []\n    else:\n      - click: { role: button, name: Save }\n');
  await expect(engine.flowLink({ file })).rejects.toThrow(/the flow has an if.*nothing was run/);
  expect(server.log).toEqual([]);
});

test('a write sent as a beacon is not linked away', { timeout: 60_000 }, async () => {
  const file = flow('beacon', 'write', '', '  - open: SITE/beacon\n  - click: { role: button, name: Send }\n  - wait: { text: Sent }\n');
  await expect(engine.flowLink({ file })).rejects.toThrow(/not linkable: .*POST \/log/);
});

test('a pause the author wrote is kept', { timeout: 60_000 }, async () => {
  const file = flow('pause', 'write', '', '  - open: SITE/form\n  - click: { role: button, name: Save }\n  - wait: { ms: 400 }\n  - open: SITE/form\n  - click: { role: button, name: Save }\n    expect: { url: /done }\n');
  await engine.flowLink({ file });
  const routine = readRoutine(file);
  if (!isRoutine(routine)) throw new Error('not a routine');
  expect(routine.link!.recipe!.requests.map((r) => r.waitMs).filter((ms) => ms !== undefined)).toEqual([400]);
});

test('a second browser run that sends something else unlinks the recipe for good', { timeout: 60_000 }, async () => {
  const file = flow('frozen', 'write', '', '  - open: SITE/form\n  - click: { role: button, name: Save }\n    expect: { url: /done }\n');
  await engine.flowLink({ file });
  server.serve((r, res) => (r.url === '/form' ? html(res, '<form method="post" action="/save"><input name="total" value="1"><button name="op" value="save" onclick="this.form.total.value = 2">Save</button></form>') : site(r, res)));
  const { text } = await run(file, {}, 'browser');
  server.serve(site);
  expect(text).toMatch(/recipe: does not send what the browser sent \(POST \/save: field total has another value\)/);
  await expect(dispatchRoutine(readRoutine(file) as never, {}, 'live', { engine: 'http', callFn: call, timeoutMs: 1000 })).rejects.toThrow(/its recipe is wrong: POST \/save/);
  expect((await run(file, {}, 'auto')).result.engine).toBe('browser');
});

test('a session rotated over http does not log the browser out', { timeout: 60_000 }, async () => {
  let sid = 0;
  const seen: boolean[] = [];
  server.serve((r, res) => {
    if (r.url === '/favicon.ico') return void res.writeHead(404).end();
    // Each answer replaces the session; only the newest one is known.
    seen.push(sid === 0 || (r.headers.cookie ?? '').split('; ').includes(`sid=${sid}`));
    res.setHeader('set-cookie', `sid=${++sid}; Path=/`);
    site(r, res);
  });
  const file = flow('rotating', 'write', '', '  - open: SITE/form\n  - click: { role: button, name: Save }\n    expect: { url: /done }\n');
  await engine.flowLink({ file });
  await run(file, {}, 'browser');
  const http = await run(file, {}, 'auto');
  expect(http.result, http.text).toMatchObject({ ok: true, engine: 'http' });
  await run(file, {}, 'browser');
  server.serve(site);
  expect(seen.length).toBeGreaterThan(8);
  expect(seen).not.toContain(false);
});

test('a write a worker sent is not linked as an empty one', { timeout: 60_000 }, async () => {
  const file = flow('worker', 'write', '', '  - open: SITE/worker\n  - click: { role: button, name: Send }\n  - wait: { text: Sent }\n');
  const linking = engine.flowLink({ file, params: {} });
  await expect(linking).rejects.toThrow(/POST .*\/log/);
  expect(server.log.filter((r) => r.method === 'POST').map((r) => r.body.toString())).toEqual(['from the worker']);
});
