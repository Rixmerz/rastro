import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { RpcMethod, RpcResult } from '../src/core/types.ts';
import { elementKeys, endpointTemplate, normalizeName, stateHash, structureHash, urlTemplate } from '../src/flood/state.ts';
import { PathLearner } from '../src/flood/templates.ts';
import { mergeEndpoints } from '../src/flood/map.ts';
import { denyReason, fillerFor } from '../src/flood/policy.ts';
import { dangerInMarkup, dangerInName, dangerInUrl, type ControlHint } from '../src/flood/danger.ts';
import { cookieForSite, inSite, parseHostRule, siteHosts } from '../src/flood/hosts.ts';
import { robotsCheck, robotsFrom, robotsMatch, robotsRules } from '../src/flood/robots.ts';
import { Frontier } from '../src/flood/frontier.ts';
import { HostLimiter, parseRetryAfter, type Clock } from '../src/flood/rate.ts';
import { addEndpoint, formatMapMd, isEndpoint, newMap, summaryLine, type FloodMap } from '../src/flood/map.ts';
import { runFlood, type FloodOptions } from '../src/flood/coordinator.ts';
import { defaultFloodName, parseDuration, resumeDepth } from '../src/flood/commands.ts';
import type { StepRequest, StepResult } from '../src/flood/protocol.ts';
import type { ViewItem } from '../src/perception/view.ts';

function items(...list: Partial<ViewItem>[]): ViewItem[] {
  return list.map((i, n) => ({ ref: `e${String(n)}`, role: 'button', name: '', region: 'main', ...i }));
}

describe('state identity', () => {
  test('ids in paths and query values do not make new states', () => {
    expect(urlTemplate('https://shop.test/orders/123?page=2')).toBe('shop.test/orders/{id}');
    expect(urlTemplate('https://shop.test/u/3f2a9c7e-1b2c-4d5e-8f90-123456789abc/edit')).toBe('shop.test/u/{id}/edit');
    expect(urlTemplate('https://app.test/#/cart/9')).toBe('app.test/#/cart/{id}');
    expect(urlTemplate('https://b.test/catalogue/page-2.html')).toBe('b.test/catalogue/page-{n}.html');
    expect(urlTemplate('https://b.test/category/books_1/index.html')).toBe('b.test/category/books_{n}/');
    expect(urlTemplate('https://b.test/index.html')).toBe(urlTemplate('https://b.test/'));
    expect(endpointTemplate('https://b.test/index.html').path).toBe('/index.html');
    expect(endpointTemplate('https://api.test/v1/items/42?b=1&a=2&a=3')).toEqual({ host: 'api.test', path: '/v1/items/{id}?a=&b=' });
  });

  test('names fold case, spaces and counters; keys survive a reload', () => {
    expect(normalizeName('  Basket   (3) ')).toBe('basket (#)');
    const keys = elementKeys(items({ name: 'View' }, { name: 'View' }, { role: 'link', name: 'View', region: 'nav' }));
    expect(keys.map((k) => k.key)).toEqual(['button|view|main|0', 'button|view|main|1', 'link|view|nav|0']);
  });

  test.each([
    // [address, address, are they one screen by their address alone?]
    ['/orders/123', '/orders/124', true],
    ['/orders/5f2a9c7e1b2c4d5e8f901234', '/orders/6a1b2c3d4e5f60718293a4b5', true],
    ['/orders/3f2a9c7e-1b2c-4d5e-8f90-123456789abc', '/orders/9', true],
    ['/t/V1StGXR8_Z5jdHi6B-myT', '/t/9kPq2LmNvX7cRtY4wZaBs', true],
    ['/news?page=2', '/news?page=3', true],
    ['/news?page=2', '/news', true],
    ['/news?q=shoes', '/news?q=hats', true],
    ['/news?utm_source=mail', '/news', true],
    ['/list?sort=name', '/list?sort=price', true],
    ['/index.html', '/', true],
    ['/docs/index.php', '/docs/', true],
    ['/report-2024.html', '/report-2025.html', true],
    ['/#/cart/9', '/#/cart/12', true],
    // Long is not opaque: these were one page when length decided.
    ['/privacy-policy-and-cookies', '/terms-and-conditions', false],
    ['/politica-de-privacidad', '/terminos-y-condiciones', false],
    ['/preguntas-frecuentes', '/politica-de-privacidad', false],
    ['/api/getNotificationPreferences', '/api/getAccountSubscriptions', false],
    ['/admin/users', '/admin/orders', false],
    ['/facade', '/decade', false],
    ['/v1/items', '/v2/items', false],
    ['/index.php?page=customers', '/index.php?page=orders', false],
    ['/app?view=billing', '/app', false],
    ['/#!/customers', '/#!/orders', false],
    ['/#customers', '/#orders', false],
    ['/#/customers', '/#/orders', false],
    ['/ayuda/%D0%BA%D0%BE%D1%82', '/ayuda/%D0%B4%D0%BE%D0%BC', false],
    ['/a', '/b', false],
    ['/users/7', '/users/7/edit', false],
    ['/users/7', '/orders/7', false],
    ['/', '/home', false],
  ])('%s and %s: one screen = %s', (a, b, same) => {
    expect(urlTemplate(`https://s.test${a}`) === urlTemplate(`https://s.test${b}`)).toBe(same);
  });

  test('related links do not split a state; a new control does', () => {
    const base = elementKeys(items({ name: 'Compare' }, { role: 'link', name: 'A' }, { role: 'link', name: 'B' }));
    const otherLinks = elementKeys(items({ name: 'Compare' }, { role: 'link', name: 'C' }, { role: 'link', name: 'D' }));
    const withDialog = elementKeys(items({ name: 'Compare' }, { role: 'link', name: 'A' }, { role: 'link', name: 'B' }, { name: 'Close', region: 'dialog' }));
    expect(stateHash('https://s.test/p/1', base)).toBe(stateHash('https://s.test/p/2', otherLinks));
    expect(stateHash('https://s.test/p/1', base)).not.toBe(stateHash('https://s.test/p/1', withDialog));
  });
});

const TAGS = ['love', 'life', 'humor', 'books', 'truth', 'music', 'simile', 'friends', 'reading', 'hope', 'fear', 'sport', 'inspirational'];

describe('learned slugs', () => {
  test('many sibling links that differ in one named segment may be one screen', () => {
    const l = new PathLearner();
    for (const tag of TAGS) l.observe(`https://q.test/tag/${tag}/page/1/`);
    expect(l.template('https://q.test/tag/other/page/2/')).toBe('q.test/tag/{slug}/page/{id}/');
    expect(l.literal('https://q.test/tag/other/page/2/')).toBe('q.test/tag/other/page/{id}/');
    expect(l.templatePath('q.test', '/tag/love/page/1/')).toBe('/tag/{slug}/page/{id}/');
  });

  test('a menu is no family: up to a dozen siblings stay literal', () => {
    const l = new PathLearner();
    for (const p of TAGS.slice(0, 12)) l.observe(`https://q.test/admin/${p}`);
    expect(l.template('https://q.test/admin/love')).toBe('q.test/admin/love');
  });

  test('a family whose screens differed is never folded again, also after a resume', () => {
    const l = new PathLearner();
    for (const p of TAGS) l.observe(`https://q.test/docs/${p}`);
    l.pin('https://q.test/docs/love');
    expect(l.template('https://q.test/docs/love')).toBe('q.test/docs/love');
    const again = new PathLearner(l.pinned);
    for (const p of TAGS) again.observe(`https://q.test/docs/${p}`);
    expect(again.template('https://q.test/docs/hope')).toBe('q.test/docs/hope');
  });

  test('with and without a trailing slash are one family', () => {
    const l = new PathLearner();
    for (const a of TAGS) l.observe(`https://q.test/author/${a}`);
    expect(l.template('https://q.test/author/Albert-Einstein/')).toBe('q.test/author/{slug}/');
  });

  test('top-level pages stay literal, however many', () => {
    const l = new PathLearner();
    for (const p of TAGS) l.observe(`https://q.test/${p}`);
    expect(l.template('https://q.test/love')).toBe('q.test/love');
  });

  test('endpoints recorded before a slug was learned are merged into one', () => {
    const map = newMap('t', 'https://q.test/', 'd', { depth: 1, budget: 1, timeMs: 1, workers: 1, rate: 1, concurrency: 1, ignoreRobots: false, skip: [], include: [], fill: true, hosts: [] }, ['w1']);
    for (const [i, tag] of TAGS.entries()) {
      addEndpoint(map, { id: `r${String(i)}`, action: i, phase: 'activate', method: 'GET', url: `https://q.test/tag/${tag}/`, resourceType: 'document', status: 200 }, 'w1', { state: 'S1', key: `k${String(i)}` });
    }
    map.states.push({ id: 'S1', depth: 0, url: 'https://q.test/', urlTemplate: 'q.test/', title: '', hash: 'h', structure: 's', path: { start: 'https://q.test/', keys: [] }, status: 'ok', load: [], elements: [{ key: 'k4', role: 'link', name: 'x', region: 'main', outcome: 'done', endpoints: ['E5'] }] });
    expect(map.endpoints).toHaveLength(TAGS.length);
    const l = new PathLearner();
    for (const tag of TAGS) l.observe(`https://q.test/tag/${tag}/`);
    mergeEndpoints(map, (url) => ({ host: new URL(url).host, path: l.templatePath(new URL(url).host, new URL(url).pathname) }));
    expect(map.endpoints).toHaveLength(1);
    expect(map.endpoints[0]).toMatchObject({ id: 'E1', path: '/tag/{slug}/', count: TAGS.length });
    expect(map.states[0]!.elements[0]!.endpoints).toEqual(['E1']);
    // The next id is new: `E5` was two calls once the list had shrunk.
    addEndpoint(map, { id: 'r99', action: 1, phase: 'activate', method: 'GET', url: 'https://q.test/api/other', resourceType: 'fetch' }, 'w1', { state: 'S1' });
    expect(new Set(map.endpoints.map((e) => e.id)).size).toBe(map.endpoints.length);
  });
});

describe('policy', () => {
  test.each([
    ...['Log out', 'Sign out', 'Sign me out', 'Delete account', 'Pay now', 'Checkout', 'Approve', 'Revoke access', 'Empty cart', 'Add to basket', 'Send reminder to everyone', 'Unsubscribe'],
    ...['Cerrar sesión', 'Cerrar la sesión', 'Salir', 'Eliminar', 'Darse de baja', 'Pagar', 'Anular', 'Vaciar carrito', 'Aprobar', 'Visto bueno a las vacaciones', 'Enviar recordatorio a todos'],
    ...['Déconnexion', 'Supprimer', 'Se désabonner', 'Abmelden', 'Löschen', 'Jetzt kaufen', 'Sair', 'Excluir', 'Esci', 'Elimina', 'Uitloggen', 'Usuń', 'Удалить', 'Sepete ekle', '删除', 'ログアウト', '삭제'],
  ])('«%s» is not pressed', (name) => {
    expect(denyReason(name, { skip: [], include: [] })).toBe('denylist');
  });

  test.each(['View order', 'Payment methods', 'Deleted files', 'Buyers', 'Settings', 'Next', 'Ver pedido', 'Métodos de pago', 'Desalojos', 'Exhibition', 'Silvia', 'Detalles de la compra', 'Save'])('«%s» is', (name) => {
    expect(dangerInName(name)).toBeUndefined();
  });

  test('--include overrides the words, --skip adds some', () => {
    expect(denyReason('Remove filter', { skip: [], include: ['remove filter'] })).toBeUndefined();
    expect(denyReason('Export', { skip: ['export'], include: [] })).toBe('skip');
  });

  test.each([
    ['/logout', true],
    ['/users/sign_out', true],
    ['/users/5/delete', true],
    ['/index.php?action=remove&id=3', true],
    ['/cart/add/7', true],
    ['/api/deleteUser?id=1', true],
    ['/do-cancel-order', true],
    ['/account/logout.php', true],
    ['/posts/7/archive', true],
    ['/mail?id=9&op=trash', true],
    ['/deleted-items', false],
    ['/payments', false],
    ['/blog/archive', false],
    ['/blog/archive/2024/05', false],
    ['/docs/publish', false],
    ['/docs/delete.html', false],
    ['/img/delete-icon.svg', false],
    ['/products/15', false],
    ['/%E0%A4%A', false],
  ])('address %s says danger: %s', (url, expected) => {
    expect(dangerInUrl(`https://s.test${url}`) !== undefined).toBe(expected);
  });

  test('structure is asked before words', () => {
    const plain: ControlHint = { title: '', urls: [], classes: '', handler: '', confirms: false, method: '' };
    expect(dangerInMarkup(plain)).toBeUndefined();
    expect(dangerInMarkup({ ...plain, confirms: true })).toMatch(/confirmation/);
    expect(dangerInMarkup({ ...plain, method: 'delete' })).toMatch(/DELETE/);
    expect(dangerInMarkup({ ...plain, classes: 'btn btn-danger btn-sm' })).toMatch(/dangerous/);
    expect(dangerInMarkup({ ...plain, classes: 'icon fa-trash-o fa-delete' })).toMatch(/markup says/);
    expect(dangerInMarkup({ ...plain, title: 'Delete for good' })).toMatch(/title says/);
    expect(dangerInMarkup({ ...plain, urls: ['', '/x/5/destroy'] })).toMatch(/url says destroy/);
    expect(dangerInMarkup({ ...plain, handler: "location.href='/logout'" })).toMatch(/logout/);
    // How a page closes its own notice.
    expect(dangerInMarkup({ ...plain, handler: "document.getElementById('banner').remove(); el.classList.remove('open')" })).toBeUndefined();
  });

  test('the site is the start page\'s server, not its domain', () => {
    const site = siteHosts('https://app.company.test/start');
    expect(inSite('https://app.company.test/x', site)).toBe(true);
    expect(inSite('https://www.app.company.test/x', site)).toBe(true);
    expect(inSite('http://app.company.test/x', site)).toBe(true);
    expect(inSite('https://hr.company.test/x', site)).toBe(false);
    expect(inSite('https://company.test/x', site)).toBe(false);
    expect(inSite('https://app.company.test:8443/x', site)).toBe(false);
    expect(inSite('mailto:a@app.company.test', site)).toBe(false);
    expect(inSite('https://other.github.io/', siteHosts('https://mine.github.io/'))).toBe(false);
    expect(inSite('https://shop.test/', siteHosts('https://www.shop.test/'))).toBe(true);
    const more = siteHosts('https://app.company.test/', ['api.company.test', '*.docs.test', 'localhost:4000']);
    expect(inSite('https://api.company.test/x', more)).toBe(true);
    expect(inSite('https://v2.docs.test/x', more)).toBe(true);
    expect(inSite('http://localhost:4000/x', more)).toBe(true);
    expect(inSite('http://localhost:5000/x', more)).toBe(false);
    expect(parseHostRule('https://x.test/')).toBeUndefined();
  });

  test('only the cookies the site receives go to the workers', () => {
    const site = siteHosts('https://app.company.test/');
    expect(cookieForSite('app.company.test', site)).toBe(true);
    expect(cookieForSite('.company.test', site)).toBe(true);
    expect(cookieForSite('hr.company.test', site)).toBe(false);
    expect(cookieForSite('bank.test', site)).toBe(false);
    expect(cookieForSite('api.company.test', site)).toBe(false);
    expect(cookieForSite('api.company.test', site, ['api.company.test'])).toBe(true);
  });

  test('filler values are neutral and typed', () => {
    expect(fillerFor('email', '')).toBe('flood@example.test');
    expect(fillerFor('text', 'E-mail address')).toBe('flood@example.test');
    expect(fillerFor('number', '')).toBe('1');
    expect(fillerFor(undefined, 'Message')).toBe('flood');
  });

  test('robots.txt: the * group, longest match wins, wildcards', () => {
    const allow = robotsCheck(robotsRules('User-agent: googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /private\nAllow: /private/ok\nDisallow: /*.pdf$\n'));
    expect(allow('/private/x')).toBe(false);
    expect(allow('/private/ok/1')).toBe(true);
    expect(allow('/files/a.pdf')).toBe(false);
    expect(allow('/files/a.pdf?x=1')).toBe(true);
    expect(allow('/')).toBe(true);
  });

  test('robots.txt: a group that names rastro replaces the one for everybody', () => {
    const text = 'User-agent: *\nDisallow: /a\n\nUser-Agent: other\nUser-agent: Rastro/1.0\nDisallow: /b\n\nSitemap: https://s.test/map.xml\n';
    const allow = robotsCheck(robotsRules(text));
    expect(allow('/a')).toBe(true);
    expect(allow('/b')).toBe(false);
    expect(robotsCheck(robotsRules(text, 'third'))('/a')).toBe(false);
    // An own group with nothing forbidden means everything is allowed.
    expect(robotsRules('User-agent: *\nDisallow: /\nUser-agent: rastro\nDisallow:\n')).toEqual([]);
  });

  test('robots.txt: escaped and plain paths are the same path', () => {
    const allow = robotsCheck(robotsRules('User-agent: *\nDisallow: /a%7Eb\nDisallow: /caf\u00e9\n'));
    expect(allow('/a~b')).toBe(false);
    expect(allow('/caf%c3%a9')).toBe(false);
  });

  test('robots.txt: no rules on a 4xx, everything forbidden when the server cannot say', () => {
    expect(robotsFrom({ status: 404, text: 'Disallow: /' })).toEqual({ rules: [] });
    for (const answer of [{ status: 503, text: '' }, { error: 'ECONNREFUSED' }]) {
      const { rules, unavailable } = robotsFrom(answer);
      expect(robotsCheck(rules)('/x')).toBe(false);
      expect(unavailable).toBeDefined();
    }
  });

  test('robots.txt: wildcards cannot stall the flood', () => {
    const path = `/${'a'.repeat(20_000)}`;
    const t0 = performance.now();
    expect(robotsMatch(`/${'*a'.repeat(200)}*b$`, path)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(robotsMatch('/*/b*/c$', '/x/b1/y/c')).toBe(true);
    expect(robotsMatch('/a*a$', '/a')).toBe(false);
  });
});

describe('frontier', () => {
  test('serves the shallowest level first, then the preferred state', () => {
    const f = new Frontier();
    f.push({ state: 'S2', key: 'a', depth: 1, retries: 0 });
    f.push({ state: 'S1', key: 'b', depth: 0, retries: 0 });
    f.push({ state: 'S3', key: 'c', depth: 1, retries: 0 });
    expect(f.push({ state: 'S1', key: 'b', depth: 0, retries: 0 })).toBe(false);
    expect(f.pop()?.key).toBe('b');
    expect(f.pop('S3')?.key).toBe('c');
    expect(f.size).toBe(1);
    expect(f.drain().map((i) => i.key)).toEqual(['a']);
  });
});

function fakeClock(): Clock & { sleeps: number[]; t: number } {
  const clock = {
    t: 1_000_000,
    sleeps: [] as number[],
    now: () => clock.t,
    sleep: (ms: number) => {
      clock.sleeps.push(ms);
      clock.t += ms;
      return Promise.resolve();
    },
  };
  return clock;
}

describe('rate', () => {
  test('paces a host and backs off on 429 with Retry-After', async () => {
    const clock = fakeClock();
    const limiter = new HostLimiter({ rate: 2, concurrency: 1, jitter: 0 }, clock);
    await limiter.acquire('a.test');
    limiter.release('a.test');
    await limiter.acquire('a.test');
    limiter.release('a.test');
    expect(clock.sleeps).toEqual([500]);
    limiter.penalize('a.test', 10_000);
    expect(limiter.rateOf('a.test')).toBe(1);
    const penalized = clock.t;
    await limiter.acquire('a.test');
    limiter.release('a.test');
    expect(clock.t - penalized).toBeGreaterThanOrEqual(10_000);
    const before = clock.t;
    await limiter.acquire('a.test');
    limiter.release('a.test');
    expect(clock.t - before).toBeGreaterThanOrEqual(1000);
    expect(Math.max(...clock.sleeps)).toBeLessThanOrEqual(500);
  });

  test('a long wait is slept in short naps that a stop interrupts', async () => {
    const clock = fakeClock();
    const limiter = new HostLimiter({ rate: 2, concurrency: 1, jitter: 0 }, clock);
    limiter.penalize('a.test', 1e12);
    const until = clock.t + 3_000;
    expect(await limiter.acquire('a.test', 1, () => clock.t >= until)).toBe(false);
    expect(clock.t).toBeLessThanOrEqual(until + 500);
  });

  test('floods on one host share its rate', async () => {
    const clock = fakeClock();
    const limiter = new HostLimiter({ rate: 2, concurrency: 1, jitter: 0, sharers: (h) => (h === 'a.test' ? 3 : 1) }, clock);
    const start = clock.t;
    for (let i = 0; i < 3; i++) {
      await limiter.acquire('a.test');
      limiter.release('a.test');
    }
    expect(clock.t - start).toBe(3_000);
  });

  test('Retry-After as seconds or a date', () => {
    expect(parseRetryAfter('7')).toBe(7000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
    expect(parseRetryAfter('soon')).toBeUndefined();
  });
});

describe('map', () => {
  function req(over: Partial<StepRequest>): StepRequest {
    return { id: 'r1', action: 1, phase: 'activate', method: 'GET', url: 'https://s.test/api/a', resourceType: 'fetch', status: 200, ...over };
  }

  test('groups by template, keeps body field names, never values', () => {
    const map = newMap('t', 'https://s.test/', 'default', { depth: 1, budget: 1, timeMs: 1, workers: 1, rate: 1, concurrency: 1, ignoreRobots: false, skip: [], include: [], fill: true, hosts: [] }, ['w1']);
    addEndpoint(map, req({ url: 'https://s.test/api/orders/1' }), 'w1', { state: 'S1', key: 'k', name: 'View' });
    addEndpoint(map, req({ id: 'r2', url: 'https://s.test/api/orders/2', status: 404 }), 'w1', { state: 'S2', key: 'k', name: 'View' });
    addEndpoint(map, req({ id: 'b9', method: 'POST', url: 'https://s.test/api/contact', blocked: true, status: undefined, body: '{"email":"x@y","password":"[MASKED]"}' }), 'w1', { state: 'S3' });
    expect(map.endpoints).toHaveLength(2);
    expect(map.endpoints[0]).toMatchObject({ path: '/api/orders/{id}', statuses: [200, 404], count: 2 });
    expect(map.endpoints[1]).toMatchObject({ method: 'POST', blockedWrite: true, fields: ['email', 'password'] });
    const md = formatMapMd(map);
    expect(md.indexOf('## Writes')).toBeLessThan(md.indexOf('## Reads'));
    expect(md).toContain('blocked write · fields: «email, password»');
  });

  test('a small budget cuts sections and says how much is left', () => {
    const map = newMap('t', 'https://s.test/', 'default', { depth: 1, budget: 1, timeMs: 1, workers: 1, rate: 1, concurrency: 1, ignoreRobots: false, skip: [], include: [], fill: true, hosts: [] }, ['w1']);
    for (let i = 0; i < 200; i++) addEndpoint(map, req({ url: `https://s${String(i)}.test/api/thing` }), 'w1', { state: 'S1' });
    const md = formatMapMd(map, 300);
    expect(md).toMatch(/… \d+ more \(map\.json\)/);
    expect(md.length).toBeLessThan(2500);
  });

  test('what is missing has its own room, before everything else', () => {
    const map = newMap('t', 'https://s.test/?token=abcdef123', 'default', { depth: 1, budget: 1, timeMs: 1, workers: 1, rate: 1, concurrency: 1, ignoreRobots: false, skip: [], include: [], fill: true, hosts: [] }, ['w1']);
    for (let i = 0; i < 155; i++) addEndpoint(map, req({ url: `https://s${String(i)}.test/api/thing` }), 'w1', { state: 'S1' });
    const el = (outcome: string, name: string, error?: string) => ({ key: `button|${name}|main|0`, role: 'button', name, region: 'main', outcome, ...(error !== undefined ? { error } : {}) });
    const state = (id: string, over: object) => ({ id, depth: 0, url: 'https://s.test/', urlTemplate: 's.test/', title: id, hash: id, structure: 's', path: { start: 'https://s.test/', keys: [] }, status: 'ok', load: [], elements: [], ...over });
    map.states.push(
      state('S1', { elements: [el('error', 'Report', 'HTTP 503'), el('skipped:denylist', 'Delete'), el('skipped:robots', 'Private'), el('dismissed', 'Sync'), el('skipped:disabled', 'Later'), ...['a', 'b', 'c', 'd'].map((n) => el('pending', n))] }),
      state('S2', { httpStatus: 404 }),
      state('S3', { status: 'unvisited' }),
    );
    map.hosts.push({ host: 's.test', status: 'stopped', reason: 'captcha twice in a row', rate: 1 });
    map.folded = [{ template: 's.test/product/{slug}', links: 240, visited: 3 }];
    map.external.push({ state: 'S1', name: 'HR', url: 'https://hr.company.test/' });
    map.concealed = ['https://s.test/trap'];
    map.warnings = ['the site ended the session'];
    const md = formatMapMd(map, 300);
    const missing = md.slice(md.indexOf('## Not in this map'), md.indexOf('## Writes') === -1 ? md.indexOf('## Reads') : md.indexOf('## Writes'));
    for (const said of ['the site ended the session', 'captcha twice in a row', 'below the depth limit (flood resume): 1', 'left in the queue (flood resume): 4 (S1 «a», S1 «b», S1 «c», …)', 'S1 «Report» HTTP 503', 'S2 HTTP 404', 's.test/product/{slug}: 240 addresses taken for one screen, 3 visited', 'S1 «Delete»', 'S1 «Private»', 'S1 «Sync»', 'S1 «Later»', 'hr.company.test', 'https://s.test/trap']) {
      expect(missing).toContain(said);
    }
    expect(summaryLine(map)).toMatch(/left out: 237 folded, 1 failed, 2 dangerous, 1 robots\.txt, 1 hidden, see the 1 warning/);
    expect(md).not.toContain('abcdef123');
  });

  test('a body that is not UTF-8 is read as it is', () => {
    const map = newMap('t', 'https://s.test/', 'default', { depth: 1, budget: 1, timeMs: 1, workers: 1, rate: 1, concurrency: 1, ignoreRobots: false, skip: [], include: [], fill: true, hosts: [] }, ['w1']);
    addEndpoint(map, req({ method: 'POST', body: 'a%F1o=1&discount_100%=yes' }), 'w1', { state: 'S1' });
    expect(map.endpoints[0]!.fields).toEqual(['a%F1o', 'discount_100%']);
  });

  test('sockets, beacons and pixels are calls; pictures are not', () => {
    const is = (resourceType: string, path: string) => isEndpoint(req({ resourceType, url: `https://s.test${path}` }));
    expect([is('websocket', '/ws'), is('eventsource', '/live'), is('ping', '/beacon'), is('image', '/pixel?event=open'), is('image', '/p.gif?event=open')]).toEqual([true, true, true, true, true]);
    expect([is('image', '/photo.jpg?v=3'), is('image', '/photo'), is('image', '/cdn/photo?w=200&h=100'), is('script', '/app.js')]).toEqual([false, false, false, false]);
  });
});

describe('commands', () => {
  test('durations, resume depth, default names', () => {
    expect(parseDuration('90s')).toBe(90_000);
    expect(parseDuration('10m')).toBe(600_000);
    expect(parseDuration('250')).toBe(250);
    expect(() => parseDuration('soon')).toThrow();
    expect(resumeDepth(3, '+2')).toBe(5);
    expect(resumeDepth(3, '1')).toBe(1);
    expect(resumeDepth(3, undefined)).toBe(4);
    expect(defaultFloodName('https://www.shop.test:8080/panel/users')).toBe('www-shop-test-8080-panel');
    expect(defaultFloodName('https://www.shop.test/')).toBe('www-shop-test');
  });
});

// --- the coordinator against a fake site ------------------------------------

interface FakeEl {
  role?: string;
  name: string;
  region?: string;
  url?: string;
  /** Page the activation leads to (by navigation when the page has a url of its own). */
  to?: string;
  requests?: Partial<StepRequest>[];
  blocked?: string;
}
interface FakePage {
  url: string;
  title: string;
  els: FakeEl[];
}

class FakeSite {
  readonly order: string[] = [];
  readonly opens: string[] = [];
  readonly current = new Map<string, string>();
  failOnce = new Set<string>();
  readonly pages: Record<string, FakePage>;
  constructor(pages: Record<string, FakePage>) {
    this.pages = pages;
  }

  private view(id: string) {
    const page = this.pages[id]!;
    const withRefs = elementKeys(items(...page.els.map((e) => ({ role: e.role ?? 'button', name: e.name, region: e.region ?? 'main', ...(e.url ? { url: e.url } : {}) }))));
    return { url: page.url, title: page.title, hash: stateHash(page.url, withRefs), structure: structureHash(withRefs), elements: withRefs.map(({ ref: _r, ...rest }) => rest) };
  }

  private pageByUrl(url: string): string {
    const id = Object.keys(this.pages).find((k) => this.pages[k]!.url === url);
    if (!id) throw new Error(`no page ${url}`);
    return id;
  }

  call = async (session: string, method: RpcMethod, params: Record<string, unknown>): Promise<RpcResult> => {
    if (method === 'open') {
      this.opens.push(session);
      return { text: '', data: {} };
    }
    if (method === 'close' || method === 'floodImport') return { text: '', data: {} };
    if (method === 'floodExport') throw new Error('not running');
    if (method !== 'floodStep') throw new Error(`unexpected ${method}`);
    const p = params as { start: string; path?: string[]; key?: string; expect?: string };
    const failKey = `${p.key ?? ''}`;
    if (this.failOnce.has(failKey)) {
      this.failOnce.delete(failKey);
      throw new Error('daemon went away');
    }
    let page = this.current.get(session);
    let reused = page !== undefined && p.key !== undefined && this.view(page).hash === p.expect;
    const requests: StepRequest[] = [];
    let action = 0;
    if (!reused) {
      page = this.pageByUrl(p.start);
      for (const key of p.path ?? []) {
        const el = this.view(page).elements.findIndex((e) => e.key === key);
        page = this.pages[page]!.els[el]!.to ?? page;
      }
      reused = false;
    }
    const before = this.view(page!);
    const result: StepResult = { reached: true, reused, before, after: before, navigated: false, requests, dialogs: [], tabsOpened: 0, downloads: [], actions: [1] };
    if (p.key !== undefined) {
      this.order.push(`${this.pages[page!]!.title}:${p.key.split('|')[1]!}`);
      const index = before.elements.findIndex((e) => e.key === p.key);
      const el = this.pages[page!]!.els[index]!;
      action += 1;
      for (const r of el.requests ?? []) requests.push({ id: `r${String(requests.length)}`, action, phase: 'activate', method: 'GET', url: `${new URL(before.url).origin}/api`, resourceType: 'fetch', status: 200, ...r });
      result.activated = { action, kind: 'click' };
      if (el.blocked) result.blocked = el.blocked;
      if (el.to) {
        const next = this.pages[el.to]!;
        result.navigated = next.url !== this.pages[page!]!.url;
        page = el.to;
        result.after = this.view(page);
      }
    }
    this.current.set(session, page!);
    return { text: '', data: result };
  };
}

describe('coordinator', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rastro-flood-unit-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function opts(over: Partial<FloodOptions> = {}): FloodOptions {
    return {
      name: 'fake',
      url: 'https://s.test/',
      session: 'seed',
      dir,
      depth: 3,
      budget: 100,
      timeMs: 60_000,
      workers: 3,
      rate: 1000,
      concurrency: 3,
      ignoreRobots: true,
      skip: [],
      include: [],
      hosts: [],
      fill: true,
      mdBudget: 4000,
      actionTimeoutMs: 1000,
      ...over,
    };
  }

  const tree = (): Record<string, FakePage> => ({
    home: { url: 'https://s.test/', title: 'home', els: [{ role: 'link', name: 'A', url: 'https://s.test/a', to: 'a' }, { role: 'link', name: 'B', url: 'https://s.test/b', to: 'b' }] },
    a: { url: 'https://s.test/a', title: 'a', els: [{ name: 'one' }, { name: 'two' }, { role: 'link', name: 'C', url: 'https://s.test/c', to: 'c' }] },
    b: { url: 'https://s.test/b', title: 'b', els: [{ name: 'one' }, { name: 'two' }] },
    c: { url: 'https://s.test/c', title: 'c', els: [{ name: 'one' }, { name: 'two' }] },
  });

  test('level by level: nothing on C before every item of A and B was taken', async () => {
    const site = new FakeSite(tree());
    const map = await runFlood(opts(), { call: site.call, fetchRobots: () => Promise.resolve({ status: 404, text: '' }) });
    expect([map.status, map.stopReason]).toEqual(['done', undefined]);
    const firstC = site.order.findIndex((o) => o.startsWith('c:'));
    const lastAB = Math.max(...site.order.map((o, i) => (/^(a|b):/.test(o) ? i : -1)));
    expect(firstC).toBeGreaterThan(lastAB);
    expect(map.states.map((s) => `${s.id}:${String(s.depth)}`)).toEqual(['S1:0', 'S2:1', 'S3:1', 'S4:2']);
  });

  test('budget reached: what is left is unexplored, and the flood says why', async () => {
    const site = new FakeSite(tree());
    const map = await runFlood(opts({ budget: 3, workers: 3 }), { call: site.call });
    expect(map.status).toBe('limit');
    expect(map.stopReason).toBe('budget');
    expect(map.stats.activations).toBe(3);
    expect(map.unexplored.length).toBeGreaterThan(0);
  });

  test('a depth limit leaves deeper states unvisited, and resume --from goes there', async () => {
    const site = new FakeSite(tree());
    const first = await runFlood(opts({ depth: 1 }), { call: site.call });
    expect(first.status).toBe('limit');
    const c = first.states.find((s) => s.title === 'c')!;
    expect(c.status).toBe('unvisited');
    expect(site.order.some((o) => o.startsWith('c:'))).toBe(false);
    const again = await runFlood(opts({ depth: 2 }), { call: site.call }, { map: first, from: c.parent! });
    expect(again.status).toBe('done');
    expect(again.states.find((s) => s.title === 'c')!.status).toBe('ok');
    expect(site.order.filter((o) => o.startsWith('c:'))).toHaveLength(2);
  });

  test('two bot walls in a row stop the host', async () => {
    const pages = tree();
    pages.a!.els = [{ name: 'one', blocked: 'captcha' }, { name: 'two', blocked: 'captcha' }, { name: 'three' }];
    const site = new FakeSite(pages);
    const clock = fakeClock();
    const map = await runFlood(opts({ workers: 1 }), { call: site.call, clock });
    expect(map.hosts).toEqual([expect.objectContaining({ host: 's.test', status: 'stopped' })]);
    expect(map.status).toBe('limit');
    expect(map.unexplored.length).toBeGreaterThan(0);
    expect(clock.t - 1_000_000).toBeGreaterThanOrEqual(30_000);
  });

  test('a 429 slows the host down for its Retry-After', async () => {
    const pages = tree();
    pages.b!.els = [{ name: 'one', requests: [{ status: 429, retryAfter: '12' }] }, { name: 'two' }];
    const site = new FakeSite(pages);
    const clock = fakeClock();
    await runFlood(opts({ workers: 1, rate: 10 }), { call: site.call, clock });
    expect(clock.t - 1_000_000).toBeGreaterThanOrEqual(12_000);
  });

  test('a worker that dies is reopened and its item tried again', async () => {
    const site = new FakeSite(tree());
    site.failOnce.add('button|one|main|0');
    const map = await runFlood(opts({ workers: 1 }), { call: site.call });
    expect(map.status).toBe('done');
    expect(site.opens.length).toBe(2);
    expect(map.states.find((s) => s.title === 'a')!.elements.find((e) => e.name === 'one')!.outcome).toBe('same');
    expect(map.stats.errors).toBe(1);
  });

  test('a stop file ends the flood after the step in flight', async () => {
    const site = new FakeSite(tree());
    const call = site.call;
    let steps = 0;
    site.call = async (session, method, params) => {
      if (method === 'floodStep' && ++steps === 2) writeFileSync(join(dir, 'stop'), '');
      return call(session, method, params);
    };
    const map = await runFlood(opts({ workers: 1 }), { call: site.call });
    expect(map.status).toBe('stopped');
    expect(map.stats.activations).toBe(1);
    expect(map.unexplored.length).toBeGreaterThan(0);
  });

  test('robots.txt that disallows the start page refuses the flood', async () => {
    const site = new FakeSite(tree());
    await expect(runFlood(opts({ ignoreRobots: false }), { call: site.call, fetchRobots: () => Promise.resolve({ status: 200, text: 'User-agent: *\nDisallow: /\n' }) })).rejects.toThrow(/robots\.txt disallows/);
  });

  test('a form post the guard stopped is a blocked write, not an external link', async () => {
    const pages = tree();
    pages.b!.els = [{ name: 'Send form', to: 'err', requests: [{ method: 'POST', blocked: true, resourceType: 'write' }] }];
    pages.err = { url: 'chrome-error://chromewebdata/', title: '', els: [] };
    const site = new FakeSite(pages);
    const map = await runFlood(opts({ workers: 1 }), { call: site.call });
    expect(map.states.find((s) => s.title === 'b')!.elements[0]!.outcome).toBe('blocked-write');
    expect(map.external).toEqual([]);
    expect(map.states.some((s) => s.url.startsWith('chrome-error'))).toBe(false);
  });

  test('identical controls in a list: only the first is tried, when it says what it does', async () => {
    const pages = tree();
    pages.b!.els = [{ name: 'Add', requests: [{}] }, { name: 'Add' }, { name: 'Add' }];
    const site = new FakeSite(pages);
    const map = await runFlood(opts({ workers: 1 }), { call: site.call });
    expect(map.states.find((s) => s.title === 'b')!.elements.map((e) => e.outcome)).toEqual(['same', 'skipped:repeat', 'skipped:repeat']);
  });

  test('a control that only opens something is worth trying again in the next row', async () => {
    const pages = tree();
    pages.b!.els = [{ name: 'More' }, { name: 'More' }, { name: 'More' }];
    const site = new FakeSite(pages);
    const map = await runFlood(opts({ workers: 1 }), { call: site.call });
    expect(map.states.find((s) => s.title === 'b')!.elements.map((e) => e.outcome)).toEqual(['same', 'same', 'same']);
  });

  test('sibling links: three are visited, alike means folded and counted', async () => {
    const pages: Record<string, FakePage> = { home: { url: 'https://s.test/', title: 'home', els: TAGS.map((t) => ({ role: 'link', name: t, url: `https://s.test/tag/${t}`, to: t })) } };
    for (const t of TAGS) pages[t] = { url: `https://s.test/tag/${t}`, title: 'tag', els: [{ name: 'Follow' }] };
    const map = await runFlood(opts(), { call: new FakeSite(pages).call });
    expect(map.folded).toEqual([{ template: 's.test/tag/{slug}', links: TAGS.length, visited: 3 }]);
    expect(map.states[0]!.elements.filter((e) => e.outcome === 'skipped:folded')).toHaveLength(TAGS.length - 3);
    expect(summaryLine(map)).toContain('left out: 10 folded');
  });

  test('sibling links: one that differs brings all the rest back', async () => {
    const pages: Record<string, FakePage> = { home: { url: 'https://s.test/', title: 'home', els: TAGS.map((t) => ({ role: 'link', name: t, url: `https://s.test/docs/${t}`, to: t })) } };
    for (const t of TAGS) pages[t] = { url: `https://s.test/docs/${t}`, title: t, els: [{ name: `Run ${t}` }] };
    const map = await runFlood(opts(), { call: new FakeSite(pages).call });
    expect(map.states).toHaveLength(TAGS.length + 1);
    expect(map.folded).toEqual([]);
  });

  test('resume queues again what was queued, pending or failed, with a budget of its own', async () => {
    const first = await runFlood(opts({ workers: 1, budget: 4 }), { call: new FakeSite(tree()).call });
    expect(first.stopReason).toBe('budget');
    // As a flood killed half-way leaves it.
    first.status = 'running';
    const el = first.states[1]!.elements[0]!;
    el.outcome = 'queued';
    first.unexplored = [];
    first.hosts = [{ host: 's.test', status: 'stopped', reason: 'captcha twice in a row', rate: 1 }];
    const again = await runFlood(opts({ workers: 1, budget: 20 }), { call: new FakeSite(tree()).call }, { map: first });
    expect(again.status).toBe('done');
    expect(again.states.flatMap((s) => s.elements).every((e) => ['done', 'same', 'skipped:duplicate-link'].includes(e.outcome))).toBe(true);
    expect(again.states.map((s) => s.title).sort()).toEqual(['a', 'b', 'c', 'home']);
  });

  test('resume of a flood that never saw its start page begins again', async () => {
    const down = await runFlood(opts({ workers: 1 }), { call: () => Promise.reject(new Error('no browser')) }).catch(() => undefined);
    expect(down).toBeUndefined();
    const map = await runFlood(opts({ workers: 1 }), { call: new FakeSite(tree()).call }, { map: newMap('fake', 'https://s.test/', 'seed', opts(), ['w1']) });
    expect(map.status).toBe('done');
    expect(map.states).toHaveLength(4);
  });

  test('something that failed is not done', async () => {
    const site = new FakeSite(tree());
    const broken = async (...args: Parameters<FakeSite['call']>): Promise<RpcResult> => {
      if ((args[2] as { key?: string }).key === 'button|one|main|0') throw new Error('Protocol error');
      return site.call(...args);
    };
    const map = await runFlood(opts({ workers: 1 }), { call: broken });
    expect([map.status, map.stopReason]).toEqual(['limit', 'some elements failed']);
    expect(map.unexplored.length).toBeGreaterThan(0);
  });

  test('twice the links cost about twice, not four times', async () => {
    const time = async (n: number): Promise<number> => {
      const pages: Record<string, FakePage> = { home: { url: 'https://s.test/', title: 'home', els: Array.from({ length: n }, (_, i) => ({ role: 'link', name: `Item ${String(i)}`, url: `https://s.test/list/${String(i)}/x${String(i)}y`, to: 'home' })) } };
      const t0 = performance.now();
      await runFlood(opts({ depth: 0 }), { call: new FakeSite(pages).call });
      return performance.now() - t0;
    };
    await time(500);
    const [small, large] = [await time(2_000), await time(8_000)];
    // Four times the links: 4 when linear, 16 when quadratic.
    expect(large / Math.max(small, 20)).toBeLessThan(9);
  });

  test('a page that loops back is the same state, not a new one', async () => {
    const pages = tree();
    pages.b!.els = [{ role: 'link', name: 'Home', url: 'https://s.test/', to: 'home', region: 'main' }];
    const site = new FakeSite(pages);
    const map: FloodMap = await runFlood(opts(), { call: site.call });
    expect(map.states.filter((s) => s.title === 'home')).toHaveLength(1);
  });
});
