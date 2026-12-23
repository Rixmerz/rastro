// Pages for the effects, trace and reliability tests: each one does a single
// thing whose truth the server also knows.

import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Hit {
  method: string;
  path: string;
  body: string;
}

export interface EnginePages {
  origin: string;
  /** The same server under another origin. */
  other: string;
  hits: Hit[];
  close(): Promise<void>;
}

const button = (label: string, onclick: string): string => `<button onclick="${onclick}">${label}</button>`;

const PAGES: Record<string, string> = {
  '/blank': '<p>nothing here</p>',
  '/nothing': button('Nothing', ''),
  '/declined': `${button('Pay', "document.getElementById('m').textContent='Error: the card was declined'")}<p id="m" role="alert"></p>`,
  '/rows': `<ul><li>Buy milk ${button('Delete milk', 'this.parentNode.remove()')}</li><li>Buy bread</li></ul>`,
  '/undo': `${button('Archive', "document.getElementById('x').innerHTML='<button>Undo</button>'")}<div id="x"></div>`,
  '/toggle': '<label><input type="checkbox"> Accept</label>',
  '/silent': button('Mark', "this.setAttribute('data-seen','1')"),
  '/storage': button('Save', "localStorage.setItem('cart','1')"),
  '/hash': '<a href="#details">Details</a><p id="details">more</p>',
  '/push': button('Order', "history.pushState({},'','/orders/42')"),
  '/autosave': button('Edit', "setTimeout(()=>fetch('/api/ok/draft',{method:'POST',body:'x'}),900)"),
  '/stuck-order': `${button('Place order', '')}
    <script>document.querySelector('button').addEventListener('pointerdown',()=>{fetch('/api/hang/order',{method:'POST',body:'x'});const t=Date.now();while(Date.now()-t<2500);})</script>`,
  '/covered': `<div style="position:fixed;inset:0;background:#fff"></div>${button('Hidden', "fetch('/api/ok/never',{method:'POST'})")}`,
  '/worker': `${button('Work', "w.postMessage(1)")}<script>const w=new Worker('/worker.js')</script>`,
  '/hanging': `<p>usable</p>${button('Go', '')}<img src="/api/hang/pixel">`,
  '/hanging-fetch': `${button('Leave', "location.href='/nothing'")}<script>fetch('/api/hang/first')</script>`,
  '/loop': button('Loop', 'for(;;);'),
  '/moving': `${button('Go', '')}<div id="d"></div><script>setInterval(()=>{document.getElementById('d').style.left=Math.random()+'px'},30)</script>`,
  '/nostore': button('Submit', "fetch('/api/nostore').then(r=>{document.title=String(r.status)})"),
  '/price': `${button('Load', "fetch('/api/price').then(r=>r.json())")}${button('Fail', "fetch('/api/missing')")}`,
};

const WORKER = "onmessage=()=>fetch('/api/ok/from-worker',{method:'POST',body:'w'})";

function answer(req: IncomingMessage, res: ServerResponse, path: string): void {
  if (path.startsWith('/api/hang/')) return; // never
  if (path.startsWith('/api/ok/')) {
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  } else if (path === '/api/nostore') {
    res.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end('{"why":"the stock service is down"}');
  } else if (path === '/api/price') {
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"name":"Caf\\u00e9","price":"19,90","token":"tok-very-secret"}');
  } else if (path === '/api/echo') {
    res.writeHead(500, { 'content-type': 'text/plain' }).end('replayed');
  } else if (path === '/api/redirect') {
    res.writeHead(307, { location: '/api/ok/elsewhere' }).end();
  } else if (path === '/worker.js') {
    res.writeHead(200, { 'content-type': 'text/javascript' }).end(WORKER);
  } else if (path === '/cached.js') {
    res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'max-age=3600' }).end('0');
  } else if (path === '/cached' || path === '/cached2') {
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>c</title><script src="/cached.js"></script>');
  } else {
    const body = PAGES[path];
    res.writeHead(body === undefined ? 404 : 200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><meta charset="utf-8"><title>${path}</title>${body ?? 'not found'}`);
  }
}

export async function startEnginePages(): Promise<EnginePages> {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    const hit: Hit = { method: req.method ?? '', path, body };
    hits.push(hit);
    req.on('end', () => {
      hit.body = body;
      answer(req, res, path);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    other: `http://localhost:${String(port)}`,
    hits,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
