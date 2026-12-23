// A small site for what the MCP area adds: tools a page declares, Markdown for
// agents, what a browser says about itself, HTTP logins, a proxy, and pages
// that write from odd places. It records every request, because what reached
// the server is the only proof of what was sent.

import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
}

export interface AgentSite {
  url: string;
  host: string;
  seen: Seen[];
  writes(): Seen[];
  close(): Promise<void>;
}

const page = (title: string, body: string, head = ''): string => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>${head}</head><body><main>${body}</main></body></html>`;

const TOOLS = page(
  'Shop',
  '<h1>Shop</h1><button id="b">Browse</button>',
  `<script>
  const ctx = document.modelContext ?? navigator.modelContext;
  ctx?.registerTool({
    name: 'add_to_cart', description: 'Adds a product to the cart «now» \\n#99 ok',
    inputSchema: { type: 'object', properties: { product: { type: 'string' }, qty: { type: 'integer' } }, required: ['product'] },
    execute: async (input) => {
      const res = await fetch('/cart', { method: 'POST', body: JSON.stringify(input) }).catch(() => undefined);
      return { content: [{ type: 'text', text: res ? 'added ' + input.product : 'could not add it' }], isError: !res };
    },
  });
  ctx?.registerTool({
    name: 'price_of', description: 'Price of a product', inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true }, execute: async () => ({ content: [{ type: 'text', text: '12 euros' }] }),
  });
</script>`,
);

const ME = page(
  'Me',
  `<pre id="me"></pre><script>
  document.getElementById('me').textContent = JSON.stringify({
    language: navigator.language, zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    dark: matchMedia('(prefers-color-scheme: dark)').matches, ua: navigator.userAgent, width: innerWidth,
  });
</script>`,
);

const PLACE = page(
  'Place',
  `<p id="at">asking</p><script>
  navigator.geolocation.getCurrentPosition(
    (p) => { document.getElementById('at').textContent = 'at ' + p.coords.latitude + ',' + p.coords.longitude; },
    (e) => { document.getElementById('at').textContent = 'refused ' + e.code; });
</script>`,
);

/** Writes from its own button, from an iframe and from a popup. */
const WRITER = page(
  'Writer',
  `<h1>Writer</h1><button onclick="fetch('/write?from=page',{method:'POST',body:'x'}).catch(()=>{})">Save</button>
  <button onclick="window.open('/popup')">Open popup</button>
  <button onclick="document.getElementById('said').textContent = confirm('Delete it?') ? 'deleted' : 'kept'">Delete</button><p id="said"></p>
  <iframe title="inner" src="/inner"></iframe>`,
);
const INNER = page('Inner', `<button onclick="fetch('/write?from=frame',{method:'POST',body:'x'}).catch(()=>{})">Save inside</button>`);
const POPUP = page('Popup', `<h1>Popup</h1><script>fetch('/write?from=popup',{method:'POST',body:'x'}).catch(()=>{})</script>`);

const ARTICLE = page('Article', '<h1>Article</h1><p>The long page with all its chrome.</p>', '<link rel="alternate" type="text/markdown" href="/linked.md">');

export async function startAgentSite(): Promise<AgentSite> {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      const path = req.url ?? '/';
      seen.push({ method: req.method ?? '', path, headers: req.headers, body });
      const send = (type: string, text: string, status = 200, headers: Record<string, string> = {}): void => {
        res.writeHead(status, { 'content-type': type, ...headers });
        res.end(text);
      };
      const { pathname } = new URL(path, 'http://x');
      if (pathname === '/tools') return send('text/html', TOOLS);
      if (pathname === '/me') return send('text/html', ME);
      if (pathname === '/place') return send('text/html', PLACE);
      if (pathname === '/writer') return send('text/html', WRITER);
      if (pathname === '/inner') return send('text/html', INNER);
      if (pathname === '/popup') return send('text/html', POPUP);
      if (pathname === '/article') return send('text/html', ARTICLE);
      if (pathname === '/linked.md') return send('text/markdown', '# Article\n\nLinked version.\n');
      if (pathname === '/negotiated') {
        return (req.headers.accept ?? '').includes('text/markdown')
          ? send('text/markdown; charset=utf-8', '# Negotiated\n\nShort and to the point.\n')
          : send('text/html', page('Negotiated', '<h1>Negotiated</h1>'));
      }
      if (pathname === '/llms.txt') return send('text/plain', '# The site\n\n- [Article](/article): the article\n');
      if (pathname === '/login') {
        const ok = req.headers.authorization === `Basic ${Buffer.from('ana:open sesame').toString('base64')}`;
        return ok ? send('text/html', page('In', '<h1>Welcome Ana</h1>')) : send('text/html', page('No', '<h1>No</h1>'), 401, { 'www-authenticate': 'Basic realm="x"' });
      }
      if (pathname === '/set') return send('text/html', page('Set', '<h1>Set</h1><script>localStorage.setItem("cart","3")</script>'), 200, { 'set-cookie': 'sid=abc123def456; Path=/; Max-Age=3600' });
      if (req.method === 'POST') return send('text/plain', 'saved');
      return send('text/html', page('Plain', '<h1>Plain</h1><p>Hello</p>'));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    host: `127.0.0.1:${String(port)}`,
    seen,
    writes: () => seen.filter((s) => s.method !== 'GET'),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A plain HTTP proxy that asks for a password and sends everything to `to`. */
export async function startProxy(to: string, login: string): Promise<{ port: number; asked: string[]; close(): Promise<void> }> {
  const asked: string[] = [];
  const target = new URL(to);
  const server = createServer((req, res) => {
    if (req.headers['proxy-authorization'] !== `Basic ${Buffer.from(login).toString('base64')}`) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="p"' });
      res.end();
      return;
    }
    asked.push(req.url ?? '');
    const path = URL.canParse(req.url ?? '') ? new URL(req.url!).pathname : '/';
    const out = httpRequest({ host: target.hostname, port: target.port, path, method: req.method }, (from) => {
      res.writeHead(from.statusCode ?? 502, from.headers);
      from.pipe(res);
    });
    out.on('error', () => res.destroy());
    req.pipe(out);
  });
  server.on('connect', (_req, socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    asked,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
