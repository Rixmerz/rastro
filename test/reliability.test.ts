// Pages that hang, crash or never finish, clients that leave, and the traffic
// that must take the session's proxy.

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { sessionPaths } from '../src/core/paths.ts';
import { loadProxy, parseProxy, proxyFor, proxyUrl, sessionFetch } from '../src/core/proxy.ts';
import { call } from '../src/daemon/client.ts';
import { EngineCore } from '../src/engine/engine.ts';
import { within } from '../src/engine/deadline.ts';
import { assertDisplay, explainLaunchError } from '../src/engine/launch.ts';
import type { MinimalView } from '../src/perception/view.ts';
import { startEnginePages, type EnginePages } from './fixtures/engine-pages.ts';

let home: string;
let pages: EnginePages;
let engine: EngineCore | undefined;
let seq = 0;
const saved = { ...process.env };

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'rastro-rel-'));
  process.env.RASTRO_HOME = home;
  process.env.XDG_RUNTIME_DIR = mkdtempSync(join(home, 'run-'));
  pages = await startEnginePages();
});

afterEach(async () => {
  await engine?.shutdown();
  engine = undefined;
  process.env = { ...saved, RASTRO_HOME: home, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR! };
});

afterAll(async () => {
  await pages.close();
  rmSync(home, { recursive: true, force: true });
  process.env = saved;
});

async function opened(path: string, params: Record<string, unknown> = {}): Promise<{ core: EngineCore; text: string }> {
  engine = await EngineCore.create(`rel-${String(++seq)}`);
  const { text } = await engine.open({ url: `${pages.origin}${path}`, allowWrite: ['127.0.0.1'], ...params });
  return { core: engine, text };
}

function refIn(data: unknown, name: string): string {
  return (data as MinimalView).regions.flatMap((r) => r.items).find((i) => i.name.includes(name))!.ref;
}

async function click(core: EngineCore, name: string): Promise<{ text: string; ms: number }> {
  const ref = refIn((await core.view({})).data, name);
  const start = performance.now();
  const { text } = await core.act({ ref, kind: 'click' });
  return { text, ms: performance.now() - start };
}

describe('pages that never settle', () => {
  test('an image that never loads neither fails open nor hides why it waited (FI5)', async () => {
    const { core, text } = await opened('/hanging', { maxWindowMs: 1200 });
    expect(text).toMatch(/^#1 → .*window cut at 1200ms \(still waiting for GET \/api\/hang\/pixel\)$/);
    expect((await core.reload()).text).toContain('window cut');
    expect((await core.goto({ url: `${pages.origin}/nothing` })).text).not.toContain('window cut');
    expect((await core.back()).text).toContain('→ /hanging');
  });

  test('a request left hanging by a previous page does not slow the next one (FI2)', async () => {
    const { core } = await opened('/hanging-fetch', { maxWindowMs: 4000 });
    await click(core, 'Leave');
    const { ms, text } = await click(core, 'Nothing');
    expect(text).toContain('no effects');
    expect(ms).toBeLessThan(3000);
  });

  test('a page that moves by itself does not stretch the action (FI3)', async () => {
    const { core } = await opened('/moving', { maxWindowMs: 4000 });
    await new Promise((r) => setTimeout(r, 1100)); // the page has to be seen moving first
    const { text } = await click(core, 'Go');
    expect(text).not.toContain('window cut');
    expect(text).toContain('no effects');
  });

  test('a page in a loop is reported, and closing its tab gets the session back (FI19)', async () => {
    const { core } = await opened('/loop');
    const ref = refIn((await core.view({})).data, 'Loop');
    core.setCall({ signal: new AbortController().signal, timeoutMs: 500 });
    await expect(core.act({ ref, kind: 'click' })).rejects.toThrow(/timed out after.*could not be read: not responding/s);
    core.setCall(undefined);
    await expect(core.view({})).rejects.toMatchObject({
      message: expect.stringContaining('page not responding'),
      hint: expect.stringContaining('rastro tabs --close t1'),
    });
    await core.tabs({ close: 't1' });
    expect((await core.goto({ url: `${pages.origin}/nothing` })).text).toContain('→ ');
  }, 60_000);

  test('close ends the browser of a page in a loop', async () => {
    const { core } = await opened('/loop');
    const ref = refIn((await core.view({})).data, 'Loop');
    core.setCall({ signal: new AbortController().signal, timeoutMs: 300 });
    await core.act({ ref, kind: 'click' }).catch(() => undefined);
    const start = performance.now();
    await core.close();
    expect(performance.now() - start).toBeLessThan(6000);
  });
});

describe('recovery', () => {
  test('after a crash the session is back at its page and the next answer says so (FI9)', async () => {
    const { core } = await opened('/nothing');
    const page = core.session!.activePage();
    const crashed = new Promise((resolve) => page.once('crash', resolve));
    // Killed from outside, as the system does when memory runs out. `Page.crash`
    // never gets reported by some builds of Chrome.
    const client = await page.context().browser()!.newBrowserCDPSession();
    const { processInfo } = (await client.send('SystemInfo.getProcessInfo')) as { processInfo: { type: string; id: number }[] };
    for (const { type, id } of processInfo) if (type === 'renderer') process.kill(id, 'SIGKILL');
    await within(10_000, crashed, () => new Error('the browser did not report the crash'));
    const view = await within(15_000, core.view({}), () => new Error('no view after the crash'));
    expect(view.text).toContain('Nothing');
    expect(core.takeNotice()).toMatch(/^recovered: the page crashed · back at 127\.0\.0\.1:\d+\/nothing, without what was typed on it\n$/);
    expect(core.session!.allTabs()).toHaveLength(1);
    expect((await click(core, 'Nothing')).text).toContain('no effects');
  });

  test('resources are cached although every write is guarded (FI7)', async () => {
    const { core } = await opened('/cached');
    await core.goto({ url: `${pages.origin}/cached2` });
    await core.goto({ url: `${pages.origin}/cached` });
    expect(pages.hits.filter((h) => h.path === '/cached.js')).toHaveLength(1);
  });

  test('a visible browser is not tried without a display, and the running one stays (FI13)', async () => {
    expect(() => assertDisplay(true, {}, 'linux')).toThrow('no display');
    expect(() => assertDisplay(true, { DISPLAY: ':0' }, 'linux')).not.toThrow();
    expect(() => assertDisplay(true, {}, 'darwin')).not.toThrow();
    if (process.platform !== 'linux') return;
    const { core } = await opened('/nothing');
    delete process.env.DISPLAY;
    delete process.env.WAYLAND_DISPLAY;
    await expect(core.open({ headed: true })).rejects.toThrow('no display');
    expect((await core.view({})).text).toContain('Nothing');
    expect(core.takeNotice()).toBe('');
  });

  test('a sandbox that cannot start is explained (FI14)', () => {
    const err = explainLaunchError(new Error('launch: Running as root without --no-sandbox is not supported. See https://crbug.com/638180.'));
    expect((err as { hint: string }).hint).toContain('RASTRO_NO_SANDBOX=1');
    const other = new Error('something else');
    expect(explainLaunchError(other)).toBe(other);
  });

  test('a Playwright trace can start on a session already open (FI17)', async () => {
    const { core } = await opened('/nothing');
    await expect(core.export({ format: 'pw-trace', reveal: true })).rejects.toThrow('requires a recording');
    await core.open({ pwTrace: true });
    await click(core, 'Nothing');
    const { data } = await core.export({ format: 'pw-trace', reveal: true });
    expect(statSync((data as { file: string }).file).size).toBeGreaterThan(0);
  });

  test('the stored trace can be read and exported without a browser (FI16)', async () => {
    const { core } = await opened('/nothing');
    await core.close();
    engine = await EngineCore.create(`rel-${String(seq)}`);
    expect((await engine.history({})).text).toContain('#1 open');
    expect((await engine.effects({ action: 1 })).text).toMatch(/GET \S+\/nothing 200/);
    const { data } = await engine.export({ format: 'har' });
    const har = JSON.parse(readFileSync((data as { file: string }).file, 'utf8')) as { log: { entries: { request: { url: string } }[] } };
    expect(har.log.entries.some((e) => e.request.url === `${pages.origin}/nothing`)).toBe(true);
    expect(engine.session).toBeUndefined();
  });
});

describe('clients that leave (FI6, FI8)', () => {
  const live: string[] = [];
  afterAll(async () => {
    for (const session of live) await call(session, 'close', {}, { spawn: false, timeoutMs: 10_000 }).catch(() => undefined);
  });

  test('hanging up stops the action that was running and drops what was queued', async () => {
    const session = 'leave';
    live.push(session);
    await call(session, 'open', { url: `${pages.origin}/covered`, allowWrite: ['127.0.0.1'], timeoutMs: 25_000 });
    const ref = refIn((await call(session, 'view', {})).data, 'Hidden');
    const leaving = new AbortController();
    const stuck = call(session, 'act', { ref, kind: 'click' }, { signal: leaving.signal });
    const queued = call(session, 'goto', { url: `${pages.origin}/nothing` }, { signal: leaving.signal });
    setTimeout(() => leaving.abort(), 400);
    await expect(stuck).rejects.toThrow('cancelled');
    await expect(queued).rejects.toThrow('cancelled');
    const start = performance.now();
    const view = await call(session, 'view', {});
    expect(performance.now() - start).toBeLessThan(5000);
    expect(view.text).toContain('Hidden');
    // Really stopped: with the cover away, the click does not land later.
    await call(session, 'eval', { expr: "document.querySelector('div').remove()" });
    await call(session, 'act', { ref, kind: 'hover' });
    expect(pages.hits.some((h) => h.path === '/api/ok/never')).toBe(false);
    expect((await call(session, 'history', {})).text).toContain('cancelled: the client that asked is gone');
  });

  test('each call can carry its own limit', async () => {
    const ref = refIn((await call('leave', 'goto', { url: `${pages.origin}/covered` }).then(() => call('leave', 'view', {}))).data, 'Hidden');
    const start = performance.now();
    await expect(call('leave', 'act', { ref, kind: 'click' }, { actionTimeoutMs: 300 })).rejects.toThrow(/is covered by/);
    // The session's own limit is 5 s.
    expect(performance.now() - start).toBeLessThan(4000);
  });

  test('a daemon that dies mid-call is reported at once', async () => {
    const session = 'dies';
    await call(session, 'open', { url: `${pages.origin}/covered`, timeoutMs: 25_000 });
    const ref = refIn((await call(session, 'view', {})).data, 'Hidden');
    const stuck = call(session, 'act', { ref, kind: 'click' });
    setTimeout(() => process.kill(Number(readFileSync(sessionPaths(session).pid, 'utf8')), 'SIGKILL'), 300);
    await expect(stuck).rejects.toMatchObject({ message: 'the daemon of session dies stopped before answering act', hint: expect.stringContaining('daemon.log') });
  });
});

describe('the session proxy (FI15)', () => {
  let proxy: Server;
  let proxied: string[] = [];
  let address: string;

  beforeAll(async () => {
    // Forwards every plain request to the test pages, whatever its host.
    proxy = createServer((req, res) => {
      proxied.push(`${req.method ?? ''} ${req.url ?? ''} ${req.headers['proxy-authorization'] ?? ''}`.trim());
      const target = new URL(req.url!);
      req.pipe(
        httpRequest(`${pages.origin}${target.pathname}`, { method: req.method, headers: { ...req.headers, connection: 'close' } }, (up) => {
          res.writeHead(up.statusCode!, up.headers);
          up.pipe(res);
        }),
      );
    });
    // Playwright's own HTTP client tunnels plain requests too.
    proxy.on('connect', (req, client) => {
      proxied.push(`CONNECT ${req.url ?? ''}`);
      const up = connect(Number(new URL(pages.origin).port), '127.0.0.1', () => client.write('HTTP/1.1 200 OK\r\n\r\n'));
      up.pipe(client).pipe(up);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    address = `127.0.0.1:${String((proxy.address() as AddressInfo).port)}`;
  });
  afterAll(() => {
    proxy.closeAllConnections();
    proxy.close();
  });

  test('the browser, replay and HTTP recipes all go through it', async () => {
    proxied = [];
    const { core } = await opened('/nothing', { settings: { proxy: `http://${address}` }, allowWrite: ['shop.test'] });
    expect(proxied).toHaveLength(0); // loopback never does
    await core.goto({ url: 'http://shop.test/price' });
    await click(core, 'Load');
    const { id } = core.store.requests({}).findLast((r) => r.url.endsWith('/api/price'))!;
    expect((await core.replay({ id, yes: true })).text).toContain('shop.test/api/price → 200');
    expect(proxied).toContain('GET http://shop.test/api/price');
    const paths = sessionPaths(`rel-${String(seq)}`);
    const res = await sessionFetch(paths)('http://shop.test/api/ok/recipe', { method: 'POST', body: 'b', redirect: 'manual' });
    expect(await res.text()).toBe('{}');
    // One tunnel for the replay, one for the recipe.
    expect(proxied.filter((p) => p === 'CONNECT shop.test:80')).toHaveLength(2);
    expect(pages.hits.find((h) => h.path === '/api/ok/recipe')!.body).toBe('b');
    expect(loadProxy(paths)!.server).toBe(`http://${address}`);
    if (process.platform !== 'win32') expect(statSync(join(paths.root, 'proxy.json')).mode & 0o777).toBe(0o600);

    // Another proxy takes another browser, and it is said.
    expect((await core.open({ settings: { proxy: 'none' } })).text).toMatch(/browser restarted with: .* could not go back to http:\/\/shop\.test\/price: no such host/);
    expect(loadProxy(paths)).toBeUndefined();
    const before = proxied.length;
    await core.goto({ url: 'http://shop.test/price' }).catch(() => undefined);
    expect(proxied).toHaveLength(before);
  });

  test('addresses, credentials and exceptions', () => {
    expect(parseProxy('user:p%40ss@proxy.test:3128')).toMatchObject({ server: 'http://proxy.test:3128', username: 'user', password: 'p@ss' });
    expect(proxyUrl(parseProxy('http://user:p%40ss@proxy.test:3128'))).toBe('http://user:p%40ss@proxy.test:3128');
    expect(() => parseProxy('ftp://user:hunter2@x')).toThrow(/^cannot read the proxy address$/);
    const none = sessionPaths('no-proxy-file');
    expect(existsSync(none.root)).toBe(false);
    const env = { https_proxy: 'http://p.test:1', NO_PROXY: '.internal.test,direct.test' };
    expect(proxyFor(none, 'https://shop.test/', env)?.server).toBe('http://p.test:1');
    expect(proxyFor(none, 'http://shop.test/', env)).toBeUndefined();
    expect(proxyFor(none, 'https://a.internal.test/', env)).toBeUndefined();
    expect(proxyFor(none, 'https://direct.test/', env)).toBeUndefined();
    expect(proxyFor(none, 'https://localhost:3000/', env)).toBeUndefined();
  });
});
