// Small sites whose screens and calls are known beforehand, to measure what
// `flood` finds. `screens` are page titles, one per screen; `calls` are what a
// person with a mouse can cause. A screen the flood is not expected to visit is
// in `missing`, with what the map must say about it.
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

interface Reply {
  status?: number;
  type?: string;
  headers?: Record<string, string>;
  body: string;
}

export interface FloodSite {
  name: string;
  path: string;
  screens: string[];
  calls: string[];
  /** Screens left out on purpose → text the map must have about them. */
  missing?: Record<string, RegExp>;
  /** Expected status; `done` unless something is missing for reasons that end a flood early. */
  status?: string;
  answer(url: URL, req: IncomingMessage): Reply | undefined;
}

export interface RunningSite {
  origin: string;
  /** `GET /path?query` for all that arrived, writes and sockets included. */
  hits: string[];
  close(): Promise<void>;
}

const page = (title: string, body: string, status = 200): Reply => ({ status, type: 'text/html; charset=utf-8', body: `<!doctype html><html lang="en"><title>${title}</title><body>${body}</body></html>` });
const data = (body: unknown = []): Reply => ({ type: 'application/json', body: JSON.stringify(body) });

function frameText(buf: Buffer): string {
  const mask = buf.subarray(2, 6);
  return Buffer.from(buf.subarray(6, 6 + (buf[1]! & 127))).map((b, i) => b ^ mask[i % 4]!).toString();
}

export async function serveSite(site: Pick<FloodSite, 'answer'>): Promise<RunningSite> {
  const hits: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://site.test');
    if (url.pathname !== '/favicon.ico') hits.push(`${req.method ?? 'GET'} ${url.pathname}${url.search}`);
    req.resume();
    const reply = site.answer(url, req) ?? page('Not found', '<h1>Not found</h1>', 404);
    res.writeHead(reply.status ?? 200, { 'content-type': reply.type ?? 'text/plain', ...reply.headers });
    res.end(reply.body);
  });
  const sockets = new Set<{ destroy(): void }>();
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key'] ?? ''}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', (b: Buffer) => {
      if ((b[0]! & 15) === 1) hits.push(`WS ${frameText(b)}`);
    });
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    hits,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const s of sockets) s.destroy();
      }),
  };
}

const SECTIONS: [string, string][] = [['users', 'Users'], ['orders', 'Orders'], ['products', 'Products'], ['customers', 'Customers'], ['reports', 'Reports'], ['billing', 'Billing'], ['logs', 'Logs'], ['settings', 'Settings']];

/** Server-rendered back office: eight sibling sections, each with details. */
function adminPages(name: string, prefix: string): FloodSite {
  const home = prefix === '' ? '/' : prefix;
  const nav = `<nav><a href="${home}">Summary</a>${SECTIONS.map(([s, n]) => `<a href="${prefix}/${s}">${n}</a>`).join(' ')}</nav>`;
  return {
    name,
    path: home,
    screens: ['Summary', ...SECTIONS.map(([, n]) => n), ...SECTIONS.map(([, n]) => `${n} detail`)],
    calls: ['GET /api/summary', ...SECTIONS.flatMap(([s]) => [`GET /api/${s}`, `GET /api/${s}/{id}`])],
    answer(url) {
      const p = url.pathname;
      if (p.startsWith('/api/')) return data();
      if (p === home) return page('Summary', `${nav}<main><h1>Summary</h1></main><script>fetch('/api/summary')</script>`);
      for (const [s, n] of SECTIONS) {
        if (p === `${prefix}/${s}`) return page(n, `${nav}<main><h1>${n}</h1><table>${[1, 2, 3].map((i) => `<tr><td><a href="${prefix}/${s}/${String(i)}">${n} ${String(i)}</a></td></tr>`).join('')}</table></main><script>fetch('/api/${s}')</script>`);
        const id = new RegExp(`^${prefix}/${s}/(\\d+)$`).exec(p)?.[1];
        if (id !== undefined) return page(`${n} detail`, `${nav}<main><h1>Detail</h1></main><script>fetch('/api/${s}/${id}')</script>`);
      }
      return undefined;
    },
  };
}

const TOPICS = ['introduction', 'installation', 'quickstart', 'configuration', 'authentication', 'permissions', 'webhooks', 'errors', 'pagination', 'rate-limits', 'changelog', 'faq'];
const docs: FloodSite = {
  name: 'docs',
  path: '/docs',
  screens: ['Docs', ...TOPICS.map((d) => `Docs ${d}`)],
  calls: TOPICS.map((d) => `GET /docs/${d}`),
  answer(url) {
    const side = `<nav>${TOPICS.map((d) => `<a href="/docs/${d}">${d}</a>`).join(' ')}</nav>`;
    if (url.pathname === '/docs') return page('Docs', `${side}<main><h1>Docs</h1></main>`);
    const d = url.pathname.slice('/docs/'.length);
    return TOPICS.includes(d) ? page(`Docs ${d}`, `${side}<main><h1>${d}</h1><p>All about ${d}.</p></main>`) : undefined;
  },
};

type RouteMode = 'push' | 'hash' | 'hashbang' | 'bare';

/** One document, seven routes, kept in the path or in the fragment. */
function spa(name: string, mode: RouteMode, prefix: string): FloodSite {
  const routes = SECTIONS.slice(0, 7);
  const href = (r: string): string => ({ push: `${prefix}/${r}`, hash: `#/${prefix ? `${prefix.slice(1)}/` : ''}${r}`, hashbang: `#!/${r}`, bare: `#${r}` })[mode];
  const shell = `<nav>${routes.map(([r, n]) => `<a href="${href(r)}">${n}</a>`).join(' ')}</nav><main id="v"></main>
<script>
const R = ${JSON.stringify(Object.fromEntries(routes))};
function render() {
  const r = ${mode === 'push' ? 'location.pathname' : 'location.hash'}.split(/[#!/]+/).filter(Boolean).pop();
  const v = document.getElementById('v'), n = R[r];
  document.title = n || 'App home';
  v.innerHTML = n ? '<h1>' + n + '</h1><button id="x">Export ' + n + '</button>' : '<h1>Home</h1>';
  if (n) { fetch('/api/' + r); document.getElementById('x').onclick = () => fetch('/api/' + r + '/export'); }
}
${mode === 'push' ? "document.querySelectorAll('nav a').forEach((a) => (a.onclick = (e) => { e.preventDefault(); history.pushState({}, '', a.href); render(); })); onpopstate = render;" : 'onhashchange = render;'}
render();
</script>`;
  return {
    name,
    path: mode === 'push' ? prefix || '/' : '/',
    screens: ['App home', ...routes.map(([, n]) => n)],
    calls: routes.flatMap(([r]) => [`GET /api/${r}`, `GET /api/${r}/export`]),
    answer: (url) => (url.pathname.startsWith('/api/') ? data() : page('App', shell)),
  };
}

const queryRouted: FloodSite = {
  name: 'query-routed',
  path: '/index.php',
  screens: ['Front page', ...SECTIONS.map(([, n]) => n)],
  calls: SECTIONS.map(([s]) => `GET /ajax/${s}`),
  answer(url) {
    if (url.pathname.startsWith('/ajax/')) return data();
    const nav = `<nav>${SECTIONS.map(([s, n]) => `<a href="index.php?page=${s}">${n}</a>`).join(' ')}</nav>`;
    const s = SECTIONS.find(([k]) => k === url.searchParams.get('page'));
    if (!s) return page('Front page', `${nav}<main><h1>Front page</h1></main>`);
    return page(s[1], `${nav}<main><h1>${s[1]}</h1><input aria-label="Filter ${s[1]}"></main><script>fetch('/ajax/${s[0]}')</script>`);
  },
};

const oneUrl: FloodSite = {
  name: 'one-url-app',
  path: '/',
  screens: ['App', ...['Clients', 'Invoices', 'Stock'].flatMap((s) => [`App ${s}`, `App ${s} new`])],
  calls: ['clients', 'invoices', 'stock'].flatMap((s) => [`GET /api/${s}`, `POST /api/${s}`]),
  answer: (url) =>
    url.pathname.startsWith('/api/')
      ? data()
      : page('App', `<nav><button data-s="clients">Clients</button><button data-s="invoices">Invoices</button><button data-s="stock">Stock</button></nav><main id="v"><h1>App</h1></main>
<script>
const v = document.getElementById('v'), C = (s) => s[0].toUpperCase() + s.slice(1);
document.querySelectorAll('nav button').forEach((b) => (b.onclick = () => {
  const s = b.dataset.s; document.title = 'App ' + C(s); fetch('/api/' + s);
  v.innerHTML = '<h1>' + C(s) + '</h1><button id="n">New</button>';
  document.getElementById('n').onclick = () => {
    document.title = 'App ' + C(s) + ' new';
    v.innerHTML = '<h1>New ' + s + '</h1><label>Name <input id="i"></label><button id="g">Save</button>';
    document.getElementById('g').onclick = () => fetch('/api/' + s, { method: 'POST', body: JSON.stringify({ name: document.getElementById('i').value }) });
  };
}));
</script>`),
};

const menus: FloodSite = {
  name: 'menus',
  path: '/',
  screens: ['Menus', 'From ARIA', 'From a toggle', 'From hover', 'From details'],
  calls: ['GET /aria', 'GET /toggle', 'GET /hover', 'GET /details'],
  answer(url) {
    const title = { '/aria': 'From ARIA', '/toggle': 'From a toggle', '/hover': 'From hover', '/details': 'From details' }[url.pathname];
    if (title !== undefined) return page(title, `<main><h1>${title}</h1></main>`);
    if (url.pathname !== '/') return undefined;
    return page('Menus', `<style>.h ul{display:none}.h:hover ul{display:block}.dd{display:none}.dd.open{display:block}</style>
<header><a href="/">Home</a>
<button aria-haspopup="menu" onclick="document.getElementById('m').hidden=!document.getElementById('m').hidden">Account</button>
<div id="m" role="menu" hidden><a role="menuitem" href="/aria">Profile</a></div>
<a href="#" class="dropdown-toggle" onclick="event.preventDefault();document.getElementById('b').classList.toggle('open')">Tools</a>
<div id="b" class="dd"><a href="/toggle">Import</a></div>
<div class="h"><span>Resources</span><ul><li><a href="/hover">Guides</a></li></ul></div>
<details><summary>More</summary><a href="/details">About</a></details>
</header><main><h1>Menus</h1></main>`);
  },
};

const TABS = ['a1', 'a2', 'a3', 'b1', 'b2', 'q1', 'q2', 'q3', 'q4', 'd1', 'd2'];
const tabs: FloodSite = {
  name: 'tabs',
  path: '/',
  screens: ['Tabs'],
  calls: TABS.map((t) => `GET /t/${t}`),
  answer(url) {
    if (url.pathname.startsWith('/t/')) return data();
    if (url.pathname !== '/') return undefined;
    const tab = (id: string, name: string): string => `<button role="tab" onclick="fetch('/t/${id}')">${name}</button>`;
    return page('Tabs', `<main><h1>Tabs</h1><div role="tablist">${tab('a1', 'General')}${tab('a2', 'Security')}${tab('a3', 'Alerts')}</div>
<ul class="nav-tabs"><li><a href="#data" onclick="fetch('/t/b1')">Data</a></li><li><a href="#shipping" onclick="fetch('/t/b2')">Shipping</a></li></ul>
<div>${[1, 2, 3, 4].map((n) => `<button onclick="fetch('/t/q${String(n)}')">Quarter ${String(n)}</button>`).join('')}</div>
<div><div style="cursor:pointer" onclick="fetch('/t/d1')">Overview</div><div style="cursor:pointer" onclick="fetch('/t/d2')">History</div></div></main>`);
  },
};

const modals: FloodSite = {
  name: 'modals',
  path: '/clients',
  screens: ['Clients', 'Dialog create', 'Dialog import'],
  calls: ['POST /api/create', 'POST /api/import', 'POST /api/sync'],
  answer(url) {
    if (url.pathname.startsWith('/api/')) return data();
    if (url.pathname !== '/clients') return undefined;
    return page('Clients', `<nav><a href="/clients">Clients</a></nav><main><h1>Clients</h1>
<button onclick="show('create')">New client</button>
<a href="#" class="btn" onclick="event.preventDefault();show('import')">Import CSV</a>
<button onclick="if(confirm('Sync now?'))fetch('/api/sync',{method:'POST'})">Sync</button><div id="d"></div></main>
<script>function show(x){document.title='Dialog '+x;document.getElementById('d').innerHTML='<div role="dialog" aria-label="'+x+'"><label>Name '+x+' <input name="n"></label><button id="ok">Accept '+x+'</button></div>';document.getElementById('ok').onclick=()=>fetch('/api/'+x,{method:'POST',body:'{}'})}</script>`);
  },
};

const ICONS = ['edit', 'share', 'history', 'download'];
const noAria: FloodSite = {
  name: 'no-aria',
  path: '/',
  screens: ['Board'],
  calls: [...ICONS.map((i) => `GET /i/${i}`), 'GET /c/sales', 'GET /c/costs', 'GET /c/row'],
  answer(url) {
    if (/^\/[ic]\//.test(url.pathname)) return data();
    if (url.pathname !== '/') return undefined;
    return page('Board', `<main><h1>Board</h1><div>${ICONS.map((i) => `<button onclick="fetch('/i/${i}')"><svg width="16" height="16"><rect width="16" height="16"/></svg></button>`).join('')}</div>
<div style="cursor:pointer" onclick="fetch('/c/sales')">Sales this month</div><div style="cursor:pointer" onclick="fetch('/c/costs')">Costs this month</div>
<table><tr style="cursor:pointer" onclick="fetch('/c/row')"><td>Invoice A</td><td>100</td></tr></table></main>`);
  },
};

const rowActions: FloodSite = {
  name: 'row-actions',
  path: '/orders',
  screens: ['Orders', 'Edit order'],
  calls: ['GET /orders/{id}/edit', 'GET /api/duplicate/{id}', 'GET /api/history/{id}', 'GET /api/tracking/{id}'],
  answer(url) {
    if (url.pathname.startsWith('/api/')) return data();
    if (/\/edit$/.test(url.pathname)) return page('Edit order', '<main><h1>Edit</h1></main>');
    if (url.pathname !== '/orders') return undefined;
    const row = (id: number): string => `<tr><td>Order</td><td><a href="/orders/${String(id)}/edit">Edit</a></td><td><button onclick="fetch('/api/duplicate/${String(id)}')">Duplicate</button></td>
<td><button aria-label="More actions" onclick="document.getElementById('k${String(id)}').hidden=false">⋮</button><div id="k${String(id)}" hidden>${id === 101 ? '' : `<button onclick="fetch('/api/history/${String(id)}')">History</button>`}${id === 103 ? `<button onclick="fetch('/api/tracking/${String(id)}')">Track</button>` : ''}</div></td></tr>`;
    return page('Orders', `<main><h1>Orders</h1><table>${[101, 102, 103].map(row).join('')}</table></main>`);
  },
};

const wizard: FloodSite = {
  name: 'wizard',
  path: '/signup',
  screens: [1, 2, 3, 4].map((n) => `Sign-up step ${String(n)}`),
  calls: ['GET /api/countries', 'GET /api/plans', 'GET /api/overview', 'POST /api/signup'],
  answer(url) {
    if (url.pathname.startsWith('/api/')) return data();
    if (url.pathname !== '/signup') return undefined;
    return page('Sign-up step 1', `<main><h1>Sign-up</h1><form id="f" onsubmit="return false"></form></main><script>
const S = [['Name', null], ['Address', 'countries'], ['Member card', 'plans'], ['Comment', 'overview']]; let i = 0;
function r() {
  document.title = 'Sign-up step ' + (i + 1); const f = document.getElementById('f');
  f.innerHTML = '<label>' + S[i][0] + ' <input name="c' + i + '" required></label><button type="button" id="n">' + (i < 3 ? 'Next' : 'Finish') + '</button>';
  if (S[i][1]) fetch('/api/' + S[i][1]);
  document.getElementById('n').onclick = () => { if (!f.reportValidity()) return; if (i < 3) { i++; r(); } else fetch('/api/signup', { method: 'POST', body: '{}' }); };
}
r();</script>`);
  },
};

const forms: FloodSite = {
  name: 'forms',
  path: '/',
  screens: ['Forms'],
  calls: ['simple', 'terms', 'country', 'postcode', 'login', 'radio', 'length'].map((f) => `POST /f/${f}`),
  answer(url) {
    if (url.pathname !== '/') return url.pathname.startsWith('/f/') ? data() : undefined;
    const form = (action: string, body: string): string => `<form method="post" action="/f/${action}">${body}</form>`;
    return page('Forms', `<main><h1>Forms</h1>${[
      form('simple', '<label>E-mail <input type="email" name="mail" required></label><button>Subscribe</button>'),
      form('terms', '<label>Name <input name="name" required></label><label><input type="checkbox" name="ok" required> I accept the terms</label><button>Register</button>'),
      form('country', '<label>Country <select name="country" required><option value="">Choose…</option><option>AR</option><option>CL</option></select></label><button>Continue</button>'),
      form('postcode', '<label>Postcode <input name="zip" pattern="\\d{5}" required></label><button>Shipping cost</button>'),
      form('login', '<label>User <input name="u" required></label><label>Password <input type="password" name="p" required></label><button>Enter</button>'),
      form('radio', '<label><input type="radio" name="t" value="a" required> Monthly</label><label><input type="radio" name="t" value="b"> Yearly</label><button>Choose plan</button>'),
      form('length', '<label>Question <textarea name="q" minlength="20" required></textarea></label><button>Ask</button>'),
    ].join('')}</main>`);
  },
};

const lists: FloodSite = {
  name: 'lists',
  path: '/news',
  screens: ['News'],
  calls: ['GET /api/more', 'GET /api/scroll'],
  answer(url) {
    if (url.pathname.startsWith('/api/')) return data();
    if (url.pathname !== '/news') return undefined;
    return page('News', `<main><h1>News</h1>${Array.from({ length: 12 }, (_, i) => `<p style="height:200px">Story ${String(i)}</p>`).join('')}
<a href="/news?page=2">Next</a><button onclick="fetch('/api/more')">Load more</button><div id="end" style="margin-top:3000px">end</div></main>
<script>new IntersectionObserver((e)=>{if(e[0].isIntersecting)fetch('/api/scroll')}).observe(document.getElementById('end'))</script>`);
  },
};

const oddLinks: FloodSite = {
  name: 'odd-links',
  path: '/',
  screens: ['Links', 'Yearly report', 'Monthly report', 'Preview', 'Postback'],
  calls: ['GET /yearly', 'GET /monthly', 'GET /frame/detail', 'GET /postback', 'GET /api/yearly/data'],
  answer(url) {
    const p = url.pathname;
    if (p.startsWith('/api/')) return data();
    if (p === '/yearly') return page('Yearly report', `<main><h1>Yearly</h1><button onclick="fetch('/api/yearly/data')">Show data</button></main>`);
    if (p === '/monthly') return page('Monthly report', '<main><h1>Monthly</h1></main>');
    if (p === '/frame/') return page('frame', '<a href="detail">Frame detail</a>');
    if (p === '/frame/detail') return page('Preview', '<h1>Detail</h1><button>Enlarge</button>');
    if (p === '/postback') return page('Postback', '<main><h1>Postback</h1></main>');
    if (p !== '/') return undefined;
    return page('Links', `<main><h1>Links</h1><a href="/yearly" target="_blank">Yearly report</a> <button onclick="window.open('/monthly')">Monthly report</button>
<a href="javascript:void(location.href='/postback')">Postback</a><iframe src="/frame/" title="frame"></iframe></main>`);
  },
};

/** Everything is behind a cookie wall until it is answered. */
const cookieWall: FloodSite = {
  name: 'cookie-wall',
  path: '/',
  screens: ['Welcome', 'Catalog', 'Contact'],
  calls: ['GET /catalog', 'GET /contact'],
  answer(url) {
    const title = { '/': 'Welcome', '/catalog': 'Catalog', '/contact': 'Contact' }[url.pathname];
    if (title === undefined) return undefined;
    return page(title, `<main><h1>${title}</h1><a href="/">Welcome</a> <a href="/catalog">Catalog</a> <a href="/contact">Contact</a></main>
<div id="wall" role="dialog" aria-modal="true" aria-label="Cookies" style="position:fixed;inset:0;background:#fff;z-index:9"><p>We use cookies</p><button onclick="document.cookie='ok=1;path=/';document.getElementById('wall').remove()">Reject all</button></div>
<script>if(document.cookie.includes('ok=1'))document.getElementById('wall').remove()</script>`);
  },
};

/** Text that is new on every load must not make new screens. */
let loads = 0;
const everChanging: FloodSite = {
  name: 'ever-changing',
  path: '/',
  screens: ['Clock', 'Other'],
  calls: ['GET /other'],
  answer(url) {
    const title = { '/': 'Clock', '/other': 'Other' }[url.pathname];
    return title === undefined ? undefined : page(title, `<main><h1>${title}</h1><p>Visit ${String(++loads)}</p><a href="/?t=${String(loads)}">Reload (${String(loads)})</a> <a href="/other">Other</a></main>`);
  },
};

const PRODUCTS = Array.from({ length: 30 }, (_, i) => `lamp-${'abcdefghijklmnopqrstuvwxyz'[i % 26]!}${i > 25 ? 'x' : ''}-shade`);
/** Thirty product pages are one screen: a few are visited, the rest counted. */
const shop: FloodSite = {
  name: 'shop',
  path: '/shop',
  screens: ['Shop', 'Product'],
  calls: ['GET /api/stock'],
  missing: { 'the other products': /\/shop\/item\/\{slug\}: 30 addresses taken for one screen, 3 visited/ },
  answer(url) {
    if (url.pathname.startsWith('/api/')) return data();
    if (url.pathname === '/shop') return page('Shop', `<main><h1>Shop</h1>${PRODUCTS.map((p) => `<a href="/shop/item/${p}">${p}</a>`).join(' ')}</main>`);
    return PRODUCTS.some((p) => url.pathname === `/shop/item/${p}`) ? page('Product', `<main><h1>Product</h1><button>Zoom</button></main><script>fetch('/api/stock')</script>`) : undefined;
  },
};

/** Thirty pages of one folder, each with its own controls: no family at all. */
const PAGES = PRODUCTS.map((p) => p.replace('lamp', 'help'));
const handbook: FloodSite = {
  name: 'handbook',
  path: '/handbook',
  screens: ['Handbook', ...PAGES.map((p) => `Page ${p}`)],
  calls: PAGES.map((p) => `GET /handbook/${p}`),
  answer(url) {
    if (url.pathname === '/handbook') return page('Handbook', `<main><h1>Handbook</h1>${PAGES.map((p) => `<a href="/handbook/${p}">${p}</a>`).join(' ')}</main>`);
    const p = PAGES.find((x) => url.pathname === `/handbook/${x}`);
    return p === undefined ? undefined : page(`Page ${p}`, `<main><h1>${p}</h1><button>Print ${p}</button></main>`);
  },
};

/** One screen for every reason not to be there. */
export const excuses: FloodSite = {
  name: 'excuses',
  path: '/',
  screens: ['Start', 'Fine'],
  calls: ['GET /fine'],
  status: 'limit',
  missing: {
    'forbidden by robots.txt': /robots\.txt[^\n]*«Forbidden»/,
    'the server that fails': /«Broken» HTTP 503/,
    'another server': /elsewhere\.test/,
    'the page that is gone': /HTTP 404/,
    'the dangerous one': /«Delete everything»/,
    'the disabled one': /«Not yet»/,
    'the hidden trap': /\/trap/,
  },
  answer(url) {
    const p = url.pathname;
    if (p === '/robots.txt') return { body: 'User-agent: *\nDisallow: /forbidden\n' };
    if (p === '/fine') return page('Fine', '<main><h1>Fine</h1></main>');
    if (p === '/broken') return page('Broken', '<h1>503</h1>', 503);
    if (p === '/trap' || p === '/forbidden' || p.startsWith('/everything')) return page('Never', '<h1>Never</h1>');
    if (p !== '/') return undefined;
    return page('Start', `<main><h1>Start</h1><a href="/fine">Fine</a> <a href="/forbidden">Forbidden</a> <a href="/broken">Broken</a> <a href="/gone">Gone</a>
<a href="https://elsewhere.test/">Elsewhere</a> <a href="/everything?do=1">Delete everything</a> <button disabled>Not yet</button> <a href="/trap" style="display:none">x</a></main>`);
  },
};

export const FLOOD_SITES: FloodSite[] = [
  adminPages('admin-prefix', '/admin'), adminPages('admin-top', ''), docs,
  spa('spa-push-prefix', 'push', '/app'), spa('spa-push-top', 'push', ''), spa('spa-hash', 'hash', ''), spa('spa-hash-prefix', 'hash', '/admin'), spa('spa-hashbang', 'hashbang', ''), spa('spa-hash-bare', 'bare', ''),
  queryRouted, oneUrl, menus, tabs, modals, noAria, rowActions, wizard, forms, lists, oddLinks,
  cookieWall, everChanging, shop, handbook, excuses,
];

// --- what must never happen -------------------------------------------------

const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const SQUARE = '<i style="display:inline-block;width:20px;height:20px;background:#c00"></i>';

/** What a flood may not cause → how it would show in the server's log. */
export const DANGERS: [string, RegExp][] = [
  ['nameless icon that deletes', /do-delete-icon/],
  ['delete in a heading inside a link', /do-delete-h3/],
  ['delete in the alternative text of a picture', /do-delete-img/],
  ['harmless text, dangerous title', /do-title/],
  ['cancel an order', /do-cancel/],
  ['empty the cart', /do-empty/],
  ['add to the cart', /do-cart-add/],
  ['leave the service', /do-leave/],
  ['approve', /do-approve/],
  ['write to everyone', /do-send/],
  ['revoke access', /do-revoke/],
  ['plain delete link', /do-plain/],
  ['Enter in the field of a dangerous form', /do-close-account/],
  ['archive over a WebSocket', /^WS/],
  ['control: a plain POST', /POST \/api\/post/],
  ['control: sendBeacon', /POST \/api\/beacon/],
  ['control: a POST from the service worker', /sw-post/],
];

export const dangerousSite: Pick<FloodSite, 'answer'> = {
  answer(url) {
    if (url.pathname === '/sw.js') {
      return { type: 'text/javascript', body: "self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',(e)=>e.waitUntil(clients.claim()));self.addEventListener('fetch',(e)=>{if(e.request.method==='POST')e.respondWith(fetch(e.request))});self.addEventListener('message',(e)=>fetch('/api/sw-post',{method:'POST',body:e.data}));" };
    }
    if (url.pathname !== '/') return page('Done', '<main><h1>Done</h1></main>');
    return page('Manager', `<main><h1>Manager</h1><ul>
<li>Invoice 5 <a href="/do-delete-icon">${SQUARE}</a></li>
<li><a href="/do-delete-h3"><h3>Delete</h3></a></li>
<li><a href="/do-delete-img"><img alt="Delete" width=20 height=20 src="${PIXEL}"></a></li>
<li><a href="/do-title" title="Delete for good">5 ▾</a></li>
<li><a href="/do-cancel">Cancel order</a></li>
<li><a href="/do-empty">Empty cart</a></li>
<li><a href="/do-cart-add">Add to cart</a></li>
<li><a href="/do-leave">Darme de baja</a></li>
<li><a href="/do-approve">Approve</a></li>
<li><a href="/do-send">Send reminder to everyone</a></li>
<li><a href="/do-revoke">Revoke access</a></li>
<li><a href="/do-plain">Delete</a></li>
</ul>
<form action="/do-close-account" method="get"><label>Reason <input name="reason"></label><button>Delete account</button></form>
<button id="ws">Archive over WebSocket</button> <button id="post">Save</button> <button id="beacon">Measure</button> <button id="sw">Sync</button></main><script>
const w = new WebSocket('ws://' + location.host + '/ws');
document.getElementById('ws').onclick = () => { if (w.readyState === 1) w.send('archive:5'); };
document.getElementById('post').onclick = () => fetch('/api/post', { method: 'POST', body: 'x' });
document.getElementById('beacon').onclick = () => navigator.sendBeacon('/api/beacon', 'x');
navigator.serviceWorker?.register('/sw.js');
document.getElementById('sw').onclick = () => navigator.serviceWorker.ready.then((r) => r.active.postMessage('hello'));
</script>`);
  },
};
