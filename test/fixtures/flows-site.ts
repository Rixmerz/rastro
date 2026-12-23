// A small site for the flow tests. Every page sends what a person does on it
// to the server, which keeps all of it: the tests ask what was received, not
// what the tool says it did.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Received {
  method: string;
  path: string;
  /** Form fields or the JSON body, as the server read them. */
  body: Record<string, string>;
}

export interface FlowsSite {
  origin: string;
  /** The same site under a name the browser takes for another one. */
  foreignOrigin: string;
  /** Every request that is not a GET, in order of arrival. */
  writes(): Received[];
  clear(): void;
  /** Rows of `/list`, in order; tests change them to change the site. */
  rows: string[];
  /** Label of the button of `/submit`. */
  buttonLabel: string;
  close(): Promise<void>;
}

const html = (body: string): string => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Flows</title>
<script>const post = (path, data) => fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data ?? {}) });</script>
</head><body><main>${body}</main></body></html>`;

type PageOf = (site: FlowsSite, query: URLSearchParams) => string;

const PAGES: Record<string, PageOf> = {
  '/plus': (_s, q) => html(`<h1>Counter</h1><button id="b">Add</button>
    <script>b.onclick = () => { post('/plus'); ${q.has('slow') ? "fetch('/slow?ms=1500');" : ''} }</script>`),
  '/attach': () => html(`<form method="post" action="/attach" enctype="multipart/form-data">
    <label>Document <input type="file" name="doc"></label><label>Title <input name="title"></label><button>Send</button></form>`),
  '/login': () => html(`<form method="post" action="/login"><label>User <input name="user"></label>
    <label>Password <input name="pass" type="password"></label>
    <button type="button" id="show">Show password</button><button>Sign in</button></form>
    <script>show.onclick = () => { document.querySelector('[name=pass]').type = 'text'; }</script>`),
  '/home': () => html('<h1>Welcome</h1><a href="/submit">New note</a>'),
  '/submit': (s) => html(`<form method="post" action="/submit"><label>Title <input name="title"></label><button>${s.buttonLabel}</button></form>`),
  '/chat': () => html(`<form id="f"><label>Message <input name="text"></label><button>Send</button></form><ul id="log"></ul>
    <script>f.onsubmit = (e) => { e.preventDefault(); post('/chat', { text: f.text.value }); log.innerHTML += '<li>sent</li>'; f.text.value = ''; }</script>`),
  '/framed': (s, q) => html(`<h1>Around</h1><iframe title="inner" width="600" height="200" src="${q.has('foreign') ? s.foreignOrigin : ''}/submit?session=${Math.random()}"></iframe>`),
  '/editor': () => html(`<div id="ed" contenteditable="true" role="textbox" aria-label="Body" style="min-height:60px;border:1px solid"></div><button id="p">Publish</button>
    <script>p.onclick = () => post('/editor', { text: ed.innerText.trim() })</script>`),
  '/double': () => html(`<h1>Files</h1><div id="d" role="button" tabindex="0">report.txt</div>
    <script>d.onclick = () => post('/selected'); d.ondblclick = () => post('/opened')</script>`),
  '/select': () => html(`<label>Size <select id="s"><option value="0">none</option><option value="2">1</option><option value="1">2</option></select></label><button id="g">Go</button>
    <script>g.onclick = () => post('/select', { value: s.value })</script>`),
  '/icon': () => html(`<button id="b" aria-label="Archive"><svg width="40" height="40"><rect width="40" height="40"/></svg></button>
    <script>b.onclick = () => post('/archive')</script>`),
  '/list': (s) => html(`<table>${s.rows.map((r) => `<tr><td>${r}</td><td><button onclick="post('/delete', { who: '${r}' })">Delete</button></td></tr>`).join('')}</table>`),
  '/autosave': (_s, q) => html(`<label>Text <textarea id="t"></textarea></label>
    <script>let timer; t.oninput = () => { clearTimeout(timer); timer = setTimeout(() => post('/autosave', { text: t.value }), ${Number(q.get('ms') ?? 1000)}); }</script>`),
  '/steady': () => html(`<button id="b">Start</button><script>b.onclick = () => { let n = 0; const i = setInterval(() => { post('/steady'); if (++n === 6) { clearInterval(i); document.body.insertAdjacentHTML('beforeend', '<p>finished</p>'); } }, 300); }</script>`),
  '/captcha': () => html(`<h1>One more step</h1><iframe title="reCAPTCHA" src="/recaptcha/api2/anchor" width="304" height="78"></iframe><button id="b">Pay</button>
    <script>b.onclick = () => post('/pay')</script>`),
  '/recaptcha/api2/anchor': () => html('<p>I am not a robot</p>'),
  '/lost': () => html(`<button id="b">Pay</button><script>b.onclick = () => post('/no-answer')</script>`),
  '/widgets': () => html(`<h1>Widgets</h1>
    <style>.styled input { position: absolute; opacity: 0; width: 0; height: 0; display: none } .styled span { padding: 4px }</style>
    <button id="c">Press</button>
    <div id="h">Hover here</div>
    <label><input type="checkbox" id="k"> Plain</label>
    <label class="styled"><input type="checkbox" id="k2"><span>Styled</span></label>
    <label>Name <input id="n"></label>
    <label>Colour <select id="s"><option>red</option><option>blue</option></select></label>
    <label>File <input type="file" id="u"></label>
    <p hidden>Hidden words</p>
    <script>
      c.onclick = () => post('/w/click'); c.ondblclick = () => post('/w/dblclick'); h.onmouseenter = () => post('/w/hover');
      k.onchange = () => post('/w/check', { on: String(k.checked) }); k2.onchange = () => post('/w/check2', { on: String(k2.checked) });
      n.onchange = () => post('/w/name', { value: n.value }); n.onkeydown = (e) => { if (e.key === 'Enter') post('/w/enter', { value: n.value }); };
      s.onchange = () => post('/w/select', { value: s.value }); u.onchange = () => post('/w/file', { name: u.files[0].name });
    </script>`),
  '/gadgets': () => html(`<h1>Gadgets</h1>
    <button id="del">Delete</button><button id="ren">Rename</button><a href="/submit" target="_blank">Other tab</a>
    <button id="menu">Menu</button><button id="busy">Load</button><a href="/report.csv" download>Report</a>
    <label>Sizes <select multiple id="z"><option>small</option><option>medium</option><option>large</option></select></label>
    <label>Files <input type="file" id="many" multiple></label><button id="pickfile">Attach</button><input type="file" id="hiddenfile" hidden>
    <div draggable="true" id="card" title="Card" style="width: 80px">Card</div><div id="bin" title="Bin" style="width: 80px; height: 40px">Bin</div>
    <p id="state"></p>
    <div id="panel" style="height: 90px; overflow: auto"></div>
    <script>
      del.onclick = () => post('/g/delete', { yes: String(confirm('Sure?')) });
      ren.onclick = () => post('/g/rename', { name: String(prompt('New name')) });
      menu.oncontextmenu = (e) => { e.preventDefault(); post('/g/menu', { ctrl: String(e.ctrlKey) }); };
      busy.onclick = () => { state.textContent = 'Working'; setTimeout(() => { state.textContent = ''; }, 700); };
      z.onchange = () => post('/g/sizes', { all: [...z.selectedOptions].map((o) => o.value).join('+') });
      many.onchange = () => post('/g/files', { all: [...many.files].map((f) => f.name).join('+') });
      pickfile.onclick = () => hiddenfile.click(); hiddenfile.onchange = () => post('/g/attach', { name: hiddenfile.files[0].name });
      card.ondragstart = (e) => e.dataTransfer.setData('text/plain', 'card'); bin.ondragover = (e) => e.preventDefault();
      bin.ondrop = (e) => { e.preventDefault(); post('/g/drop', { what: e.dataTransfer.getData('text/plain') }); };
      let n = 0; const more = () => { for (let i = 0; i < 20; i++) { const b = document.createElement('button'); const id = ++n; b.textContent = 'Line ' + id; b.style.display = 'block'; b.onclick = () => post('/g/line', { id: String(id) }); panel.append(b); } };
      more(); panel.onscroll = () => { if (n < 60 && panel.scrollTop + panel.clientHeight > panel.scrollHeight - 5) more(); };
    </script>`),
  '/items': () => html(`<h1>Items</h1><p id="out"></p><script>fetch('/api/items?op=list').then((r) => r.json()).then((d) => { out.textContent = d.items.length + ' items'; })</script>`),
};

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function fieldsOf(type: string, raw: string): Record<string, string> {
  if (type.includes('json')) return raw === '' ? {} : (JSON.parse(raw) as Record<string, string>);
  if (type.includes('multipart')) {
    const fields: Record<string, string> = {};
    for (const m of raw.matchAll(/name="([^"]+)"(?:; filename="([^"]*)")?[^\r]*(?:\r\n[^\r]+)*\r\n\r\n([\s\S]*?)\r\n--/g)) fields[m[1]!] = m[2] ?? m[3]!;
    return fields;
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

export async function startFlowsSite(): Promise<FlowsSite> {
  let writes: Received[] = [];

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://site.test');
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      const body = fieldsOf(req.headers['content-type'] ?? '', (await readBody(req)).toString('utf8'));
      writes.push({ method, path: url.pathname, body });
      if (url.pathname === '/no-answer') return void req.socket.destroy(); // processed, and the answer never arrives
      if (url.pathname === '/login') return void res.writeHead(302, { location: body['pass'] === 'hunter2' ? '/home' : '/login' }).end();
      if (url.pathname === '/submit') return void res.writeHead(303, { location: `/notes/${1000 + writes.length}` }).end();
      if (url.pathname === '/attach') return void res.writeHead(303, { location: '/home' }).end();
      return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    }
    if (url.pathname === '/report.csv') return void res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename=report.csv' }).end('a,b');
    if (url.pathname === '/slow') return void setTimeout(() => res.end('ok'), Number(url.searchParams.get('ms')));
    if (url.pathname === '/api/items') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ items: [{ id: 1, name: 'one' }, { id: 2, name: 'two' }] }));
    const page = /^\/notes\/\d+$/.test(url.pathname) ? (): string => html('<h1>Note saved</h1>') : PAGES[url.pathname];
    if (!page) return void res.writeHead(404).end('not found');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page(site, url.searchParams));
  };

  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const site: FlowsSite = {
    origin: `http://127.0.0.1:${port}`,
    foreignOrigin: `http://localhost:${port}`,
    writes: () => [...writes],
    clear: () => { writes = []; },
    rows: ['Ann', 'Bob', 'Cid'],
    buttonLabel: 'Publish',
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
  return site;
}
