// How a flood starts, stops, breaks and goes on, with real processes: nothing
// left running, nothing of the person's session left on disk, and no «done»
// that is not.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { call } from '../src/daemon/client.ts';
import { floodDir, sessionPaths } from '../src/core/paths.ts';
import { FLOOD_DEFAULTS, runFloodHere } from '../src/flood/commands.ts';
import { mapPaths, readMap, workerName, type FloodOptions } from '../src/flood/coordinator.ts';
import { summaryLine, type FloodMap } from '../src/flood/map.ts';
import { daemonPid, pidAlive } from '../src/flood/workers.ts';
import { excuses, FLOOD_SITES, serveSite, type FloodSite, type RunningSite } from './fixtures/flood-sites.ts';

const BIN = resolve(import.meta.dirname, '../bin/rastro.js');
let home: string;
let runtime: string;
const open: RunningSite[] = [];

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'rastro-life-home-'));
  runtime = mkdtempSync(join(tmpdir(), 'rastro-life-run-'));
  process.env.RASTRO_HOME = home;
  process.env.XDG_RUNTIME_DIR = runtime;
  delete process.env.RASTRO_ENGINE_MODULE;
});

afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(runtime, { recursive: true, force: true });
});

const html = (title: string, body: string, status = 200) => ({ status, type: 'text/html; charset=utf-8', body: `<!doctype html><title>${title}</title><body>${body}</body>` });

async function serve(answer: FloodSite['answer']): Promise<RunningSite> {
  const s = await serveSite({ answer });
  open.push(s);
  return s;
}

function flood(name: string, url: string, over: Partial<FloodOptions> = {}, resume?: { from?: string }): Promise<FloodMap> {
  return runFloodHere({ ...FLOOD_DEFAULTS, name, url, session: 'nobody', dir: floodDir(name), timeMs: 100_000, workers: 1, rate: 50, quietMs: 200, actionTimeoutMs: 3_000, ...over }, call, () => {}, resume);
}

interface Run {
  code: number | null;
  out: string;
  err: string;
}

function start(args: string[]): { child: ReturnType<typeof spawn>; done: Promise<Run> } {
  const child = spawn(process.execPath, [BIN, ...args], { env: process.env });
  let out = '';
  let err = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr.on('data', (d: Buffer) => (err += d.toString()));
  return { child, done: new Promise((res) => child.on('close', (code) => res({ code, out, err }))) };
}
const cli = (...args: string[]): Promise<Run> => start(args).done;

async function until(what: string, check: () => boolean, ms = 30_000): Promise<void> {
  for (const end = Date.now() + ms; !check(); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > end) throw new Error(`timed out: ${what}`);
}

/** Endless: every page links to two more. */
const endless: FloodSite['answer'] = (url) => {
  const at = url.pathname.replace(/\/$/, '');
  return html(`Page ${at}`, `<h1>${at}</h1><a href="${at}/left">Left of ${at}</a> <a href="${at}/right">Right of ${at}</a>`);
};
const QUICK = ['--workers', '1', '--rate', '20', '--quiet-ms', '200', '--timeout-ms', '3000'];

function nothingLeft(name: string, pid: number | undefined): void {
  expect(pid === undefined || !pidAlive(pid)).toBe(true);
  expect(daemonPid(workerName(name, 1))).toBeUndefined();
  expect(existsSync(sessionPaths(workerName(name, 1)).profile)).toBe(false);
}

describe('stopping', { timeout: 90_000 }, () => {
  test('Ctrl-C saves the map and leaves no browser; resume goes on', async () => {
    const site = await serve(endless);
    const run = start(['flood', `${site.origin}/`, '--name', 'ctrlc', '--depth', '9', ...QUICK]);
    await until('some pages', () => site.hits.length > 4);
    const pid = daemonPid(workerName('ctrlc', 1));
    expect(pid).toBeDefined();
    run.child.kill('SIGINT');
    const { out } = await run.done;
    expect(out).toMatch(/ctrlc: stopped/);
    nothingLeft('ctrlc', pid);
    const before = readMap(floodDir('ctrlc'));
    expect(before.unexplored.length).toBeGreaterThan(0);

    const again = await cli('flood', 'resume', 'ctrlc', '--budget', '4');
    expect(again.out).toMatch(/ctrlc: limit \(budget\)/);
    expect(readMap(floodDir('ctrlc')).stats.activations).toBe(before.stats.activations + 4);
  });

  test('a second Ctrl-C does not wait, and still leaves nothing', async () => {
    const site = await serve(endless);
    const run = start(['flood', `${site.origin}/`, '--name', 'ctrlcc', ...QUICK]);
    await until('some pages', () => site.hits.length > 3);
    const pid = daemonPid(workerName('ctrlcc', 1))!;
    run.child.kill('SIGINT');
    await until('the first to be heard', () => existsSync(mapPaths(floodDir('ctrlcc')).stop));
    run.child.kill('SIGINT');
    await run.done;
    await until('the worker to go', () => !pidAlive(pid));
    nothingLeft('ctrlcc', pid);
  });

  test('--time ends it with a server that never answers', async () => {
    // The two links get a connection and never a reply.
    const hang = createServer((req, res) => {
      if (req.url === '/') res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Slow</title><h1>Slow</h1><a href="/never">Never</a> <a href="/never2">Never 2</a>');
      else if (req.url === '/robots.txt') res.writeHead(404).end();
    });
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
    const port = (hang.address() as { port: number }).port;
    const t0 = Date.now();
    const map = await flood('hang', `http://127.0.0.1:${String(port)}/`, { timeMs: 6_000, actionTimeoutMs: 30_000 });
    hang.closeAllConnections();
    hang.close();
    expect(Date.now() - t0).toBeLessThan(35_000);
    expect(map.status).toBe('limit');
    expect(map.unexplored.length).toBeGreaterThan(0);
    nothingLeft('hang', undefined);
  });

  test('a worker whose coordinator was killed closes itself and deletes the copied session', async () => {
    const site = await serve(endless);
    const w = workerName('orphan', 1);
    await call(w, 'open', { url: `${site.origin}/` });
    const pid = daemonPid(w)!;
    const { profile } = sessionPaths(w);
    expect(existsSync(profile)).toBe(true);
    await call(w, 'floodImport', { state: { cookies: [], origins: [] }, rules: { hosts: [], robots: {}, startUrl: site.origin }, leaseMs: 700, worker: w }, { spawn: false });
    await until('the lease to run out', () => !pidAlive(pid));
    expect(existsSync(profile)).toBe(false);
  });

  test('killed outright: status says interrupted, and resume finishes the job', async () => {
    const known = FLOOD_SITES.find((s) => s.name === 'docs')!;
    const site = await serve((url, req) => known.answer(url, req));
    const run = start(['flood', `${site.origin}/docs`, '--name', 'killed', ...QUICK]);
    const paths = mapPaths(floodDir('killed'));
    await until('a saved map with states', () => existsSync(paths.json) && readMap(floodDir('killed')).states.length > 2);
    run.child.kill('SIGKILL');
    await run.done;
    expect((await cli('flood', 'status', 'killed')).out).toMatch(/^killed: interrupted[^]*rastro flood resume killed/);
    const again = await cli('flood', 'resume', 'killed');
    expect(again.out).toMatch(/killed: done/);
    expect(new Set(readMap(floodDir('killed')).states.map((s) => s.title))).toEqual(new Set(known.screens));
    nothingLeft('killed', undefined);
  });
});

describe('what cannot be mapped', { timeout: 90_000 }, () => {
  test('an address nobody answers is a failure, with its exit code', async () => {
    const site = await serve(() => html('x', 'x'));
    const url = `${site.origin}/`;
    await open.pop()!.close();
    const r = await cli('flood', url, '--name', 'dead', '--ignore-robots', ...QUICK);
    expect(r.code).toBe(1);
    expect(r.out + r.err).toMatch(/seed unreachable/);
    expect(r.out).not.toMatch(/done/);
  });

  test('a start page that answers 503 is a failure too', async () => {
    const site = await serve((url) => (url.pathname === '/robots.txt' ? undefined : html('Down', '<h1>Down</h1>', 503)));
    const map = await flood('down', `${site.origin}/`);
    expect([map.status, map.stopReason]).toEqual(['failed', 'seed answered HTTP 503']);
  });

  test('robots.txt that the server cannot give forbids everything, and it is said', async () => {
    const site = await serve((url) => (url.pathname === '/robots.txt' ? { status: 503, body: '' } : html('x', 'x')));
    const r = await cli('flood', `${site.origin}/`, '--name', 'norobots', ...QUICK);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/robots\.txt/);
    expect(r.err).toMatch(/503/);
    expect(site.hits).toEqual(['GET /robots.txt']);
  });

  test('failures that pass are tried again; pages stopped half-way are not lost', async () => {
    let refusals = 2;
    const site = await serve((url) => {
      if (url.pathname === '/robots.txt') return undefined;
      if (url.pathname === '/shaky' && refusals-- > 0) return html('Oops', '<h1>Oops</h1>', 503);
      return html(url.pathname, `<h1>${url.pathname}</h1><a href="/shaky">Shaky</a>`);
    });
    const map = await flood('shaky', `${site.origin}/`);
    expect(map.status).toBe('done');
    expect(map.states.map((s) => s.title)).toEqual(['/', '/shaky']);
  });

  test('an iframe or an image that answers 503 does not slow the site down', async () => {
    const site = await serve((url) => {
      if (url.pathname === '/robots.txt') return undefined;
      if (url.pathname === '/widget') return html('w', 'w', 503);
      return html('Home', '<h1>Home</h1><img src="/widget"><a href="/a">A</a>');
    });
    const map = await flood('widget', `${site.origin}/`);
    expect(map.hosts.every((h) => h.status === 'ok')).toBe(true);
    expect(map.status).toBe('done');
  });
});

describe('whose site it is', { timeout: 90_000 }, () => {
  test('another server of the person stays out, and its cookies at home', async () => {
    const other = await serve(() => html('Payroll', '<h1>Payroll</h1>'));
    let cookies: (string | undefined)[] = [];
    const site = await serve((url, req) => {
      if (url.pathname !== '/robots.txt') cookies.push(req.headers.cookie);
      return url.pathname === '/robots.txt' ? undefined : html('Home', `<h1>Home</h1><a href="${other.origin}/">Payroll</a><button onclick="location.href='${other.origin}/js'">Go</button>`);
    });
    await call('mine', 'open', { url: `${site.origin}/` });
    await call('mine', 'eval', { expr: "document.cookie = 'who=me; path=/'" });
    const before = other.hits.length;
    cookies = [];
    const map = await flood('apart', `${site.origin}/`, { session: 'mine' });
    expect(other.hits.length).toBe(before);
    expect(cookies.length).toBeGreaterThan(0);
    expect(cookies.every((c) => c?.includes('who=me'))).toBe(true);
    expect(map.external.map((e) => e.url)).toEqual(expect.arrayContaining([`${other.origin}/`, `${other.origin}/js`]));
    nothingLeft('apart', undefined);

    const both = await flood('together', `${site.origin}/`, { session: 'mine', hosts: [new URL(other.origin).host] });
    expect(both.states.map((s) => s.title)).toEqual(expect.arrayContaining(['Home', 'Payroll']));
    await call('mine', 'close', {}, { spawn: false });
  });

  test('robots.txt also holds for where scripts and redirects lead', async () => {
    const site = await serve((url) => {
      if (url.pathname === '/robots.txt') return { body: 'User-agent: *\nDisallow: /private\n' };
      if (url.pathname === '/hop') return { status: 302, headers: { location: '/private/hop' }, body: '' };
      return html('Home', `<h1>Home</h1><button onclick="location.href='/private/js'">Script</button><a href="/hop">Hop</a><a href="/private/link">Link</a>`);
    });
    const map = await flood('robots', `${site.origin}/`);
    expect(site.hits.filter((h) => h.includes('/private'))).toEqual([]);
    expect(map.states[0]!.elements.map((e) => e.outcome)).toEqual(['skipped:robots', 'skipped:robots', 'skipped:robots']);
  });

  test('workers that see a login where the person does not say so and stop', async () => {
    // The session is bound to something a copy does not carry.
    let person = true;
    const site = await serve((url) => {
      if (url.pathname === '/robots.txt') return undefined;
      return person ? html('Panel', '<h1>Panel</h1>') : html('Sign in', '<h1>Sign in</h1><form><input name="user"><input type="password"><button>Sign in</button></form>');
    });
    await call('bound', 'open', { url: `${site.origin}/` });
    await call('bound', 'eval', { expr: "document.cookie = 'sid=1; path=/'" });
    person = false;
    const map = await flood('bound', `${site.origin}/`, { session: 'bound' });
    await call('bound', 'close', {}, { spawn: false });
    expect([map.status, map.stopReason]).toEqual(['limit', 'not logged in']);
    expect(map.warnings?.join(' ')).toMatch(/login screen where session bound does not/);
    expect(summaryLine(map)).toMatch(/see the 1 warning/);
  });

  test('a session that ends half-way stops the flood instead of mapping the login', async () => {
    let calls = 0;
    const site = await serve((url) => {
      if (url.pathname === '/robots.txt') return undefined;
      if (++calls > 5) return html('Sign in', '<h1>Sign in</h1><form><input type="password"><button>Enter</button></form>');
      return html(url.pathname, `<h1>${url.pathname}</h1>${[1, 2, 3, 4, 5, 6].map((n) => `<button onclick="location.href='${url.pathname}x${String(n)}'">Open ${'abcdef'[n - 1]!}</button>`).join('')}`);
    });
    await call('short', 'open', { url: `${site.origin}/` });
    await call('short', 'eval', { expr: "document.cookie = 'sid=1; path=/'" });
    calls = 0;
    const map = await flood('short', `${site.origin}/`, { session: 'short' });
    await call('short', 'close', {}, { spawn: false });
    expect([map.status, map.stopReason]).toEqual(['limit', 'session ended']);
    expect(map.warnings?.join(' ')).toMatch(/last pressed: /);
    expect(map.unexplored.length).toBeGreaterThan(0);
  });

  test('--no-fill types nothing anywhere', async () => {
    const site = await serve((url) => (url.pathname === '/robots.txt' ? undefined : html('Search', '<h1>Search</h1><form action="/find"><input name="q" aria-label="Words"><button>Find</button></form>')));
    await flood('nofill', `${site.origin}/`, { fill: false });
    expect(site.hits.filter((h) => /q=./.test(h))).toEqual([]);
  });
});

describe('what a page does its own way', { timeout: 90_000 }, () => {
  test('a login kept in localStorage, sessionStorage and IndexedDB reaches the workers', async () => {
    const site = await serve((url) => {
      if (url.pathname === '/robots.txt') return undefined;
      return html('Wait', `<h1 id="h">Wait</h1><script>
const r = indexedDB.open('auth', 1);
r.onupgradeneeded = () => r.result.createObjectStore('t');
r.onsuccess = () => { const g = r.result.transaction('t').objectStore('t').get('token');
  g.onsuccess = () => fetch('/who?idb=' + (g.result || 'no') + '&local=' + (localStorage.getItem('l') || 'no') + '&session=' + (sessionStorage.getItem('s') || 'no')); };
</script>`);
    });
    await call('stores', 'open', { url: `${site.origin}/` });
    await call('stores', 'eval', { expr: "new Promise((ok) => { localStorage.setItem('l','yes'); sessionStorage.setItem('s','yes'); const r = indexedDB.open('auth', 1); r.onsuccess = () => { const t = r.result.transaction('t', 'readwrite'); t.objectStore('t').put('yes', 'token'); t.oncomplete = () => ok(1); }; })" });
    site.hits.length = 0;
    const map = await flood('stores', `${site.origin}/`, { session: 'stores' });
    await call('stores', 'close', {}, { spawn: false });
    expect(map.seed.seeded).toBe(true);
    expect(site.hits).toContain('GET /who?idb=yes&local=yes&session=yes');
  });

  test('late calls, event streams, pixels and downloads belong to who caused them', async () => {
    const site = await serve((url) => {
      if (url.pathname === '/robots.txt') return undefined;
      if (url.pathname === '/live') return { type: 'text/event-stream', body: 'data: 1\n\n' };
      if (url.pathname === '/file') return { type: 'application/octet-stream', headers: { 'content-disposition': 'attachment; filename=a.bin' }, body: 'x' };
      if (url.pathname !== '/') return { type: 'application/json', body: '[]' };
      return html('Home', `<h1>Home</h1>
<button onclick="setTimeout(()=>fetch('/late'),1200)">Debounced</button> <button onclick="window.e=new EventSource('/live')">Follow live</button>
<button onclick="new Image().src='/pixel?event=open'">Count</button> <a href="/file">Report</a> <button onclick="0">Nothing</button>
<script>onbeforeunload = (e) => { e.preventDefault(); return 'x'; }</script>`);
    });
    const map = await flood('odd', `${site.origin}/`);
    expect(map.status).toBe('done');
    const by = (path: string) => map.endpoints.find((e) => e.path === path)?.triggers.map((t) => t.name);
    expect(by('/late')).toEqual(['Debounced']);
    expect(by('/live')).toContain('Follow live');
    expect(by('/pixel?event=')).toEqual(['Count']);
    expect(map.states[0]!.elements.find((e) => e.name === 'Report')?.outcome).toBe('download');
  });
});

describe('names', { timeout: 90_000 }, () => {
  test('a map is not written over in silence; --force and rm do it', async () => {
    const site = await serve((url, req) => excuses.answer(url, req));
    const args = ['flood', `${site.origin}/`, '--name', 'again', ...QUICK];
    expect((await cli(...args)).out).toMatch(/again: limit/);
    const second = await cli(...args);
    expect(second.code).not.toBe(0);
    expect(second.err).toMatch(/already a map named again[^]*resume again[^]*--force/);
    expect((await cli(...args, '--force')).out).toMatch(/again: limit/);

    const worker = sessionPaths(workerName('again', 1)).root;
    expect(existsSync(worker)).toBe(true); // its traces, for `effects` and `request`
    expect((await cli('flood', 'rm', 'again')).out).toMatch(/again removed/);
    expect([existsSync(floodDir('again')), existsSync(worker)]).toEqual([false, false]);
  });

  test('a damaged map is told, does not hide the others, and can be removed', async () => {
    const site = await serve((url) => (url.pathname === '/robots.txt' ? undefined : html('Home', '<h1>Home</h1>')));
    await flood('whole', `${site.origin}/`);
    await flood('broken', `${site.origin}/`);
    const { json } = mapPaths(floodDir('broken'));
    writeFileSync(json, readFileSync(json, 'utf8').slice(0, 200));
    const status = await cli('flood', 'status');
    expect(status.code).toBe(0);
    expect(status.out).toMatch(/broken: unreadable[^]*whole: done/);
    expect((await cli('flood', 'show', 'broken')).err).toMatch(/damaged[^]*flood rm/);
    expect((await cli('flood', 'rm', 'broken')).code).toBe(0);
    expect((await cli('flood', 'list')).out).not.toMatch(/broken/);
  });
});
