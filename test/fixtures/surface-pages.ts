// Pages for the tests of what the agent sees and does: each has one thing that
// used to need `view --all`, `eval` or luck. What a page did is told by the
// server (`log()`), not by the page or by the tool under test.

import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface SurfaceServer {
  origin: string;
  /** What the pages reported with `L()`, in order. */
  log(): string[];
  reset(): void;
  close(): Promise<void>;
}

const page = (title: string, body: string, head = ''): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><link rel="icon" href="data:,">
<script>const L = (...a) => fetch('/log?e=' + encodeURIComponent(a.join(' ')), { keepalive: true }); const $ = (id) => document.getElementById(id);</script>
${head}</head><body>${body}</body></html>`;

const PAGES: Record<string, () => string> = {
  '/': () => page('Home', '<main><h1>Home</h1><a href="/form">Form</a></main>'),

  '/form': () =>
    page(
      'Order',
      `<main><h1>Order</h1><form id="f">
<label>Name <input id="name"></label>
<label>Amount <input id="amount" oninput="this.value = this.value.replace(/[^0-9]/g, '')"></label>
<label>Notes <textarea id="notes"></textarea></label>
<label>Country <select id="country"><option value="">Choose</option><option value="ar">Argentina</option><option value="cl">Chile</option></select></label>
<label>Extras <select id="extras" multiple><option>Spa</option><option>Crib</option><option>Parking</option></select></label>
<label><input type="checkbox" id="terms"> I accept</label>
<label><input type="radio" name="pay" value="card"> Card</label>
<label><input type="radio" name="pay" value="cash"> Cash</label>
<label>Day <input type="date" id="day"></label>
<label>Hour <input type="time" id="hour"></label>
<label>Password <input type="password" id="pw" maxlength="8"></label>
<label>Read only <input id="ro" readonly value="fixed"></label>
<label>Off <input id="off" disabled></label>
<label>Volume <input type="range" id="vol" min="0" max="10" value="3"></label>
<button type="submit">Send order</button></form><p id="r"></p></main>
<script>$('f').onsubmit = (e) => { e.preventDefault(); L('order', ['name','amount','notes','country','day','hour'].map((i) => $(i).value).join('|'), [...$('extras').selectedOptions].map((o) => o.value).join('+'), $('terms').checked, document.querySelector('[name=pay]:checked')?.value); $('r').textContent = 'Order received'; };
for (const el of document.querySelectorAll('input,select,textarea')) el.addEventListener('change', () => L('change', el.id || el.value));</script>`,
    ),

  '/invalid': () =>
    page('Invalid', `<main><label>Email <input id="e" aria-invalid="true" aria-describedby="err" value="nope"></label><p id="err">That is not an email</p></main>`),

  '/table': () =>
    page(
      'Orders',
      `<main><h1>Orders</h1><table><thead><tr><th>No.</th><th>Customer</th><th>Total</th><th></th></tr></thead><tbody>${Array.from({ length: 12 }, (_, i) => `<tr><td>${1040 + i}</td><td>Customer ${i}</td><td>$${i * 7}.00</td><td><button onclick="L('edit',${1040 + i})">Edit</button> <button onclick="L('archive',${1040 + i})">Archive</button></td></tr>`).join('')}</tbody></table></main>`,
    ),

  '/rows': () =>
    page(
      'Rows',
      `<main><table><tbody>${['Ana Torres', 'Luis Paz'].map((n, i) => `<tr style="cursor:pointer" onclick="L('open',${i})"><td>104${i}</td><td>${n}</td><td><button onclick="event.stopPropagation();L('del',${i})">Delete</button></td></tr>`).join('')}</tbody></table></main>`,
    ),

  '/cards': () =>
    page(
      'Shop',
      `<style>.card{cursor:pointer;border:1px solid;padding:9px;width:200px}.btn{border:1px solid;display:inline-block;padding:3px}</style>
<main><h1>Shop</h1>
<div class="card" onclick="L('card','mug')"><b>Mug</b><div class="btn add" onclick="event.stopPropagation();L('add','mug')">Add to cart</div></div>
<div class="card" onclick="L('card','cap')"><b>Cap</b><div class="btn add" onclick="event.stopPropagation();L('add','cap')">Add to cart</div></div>
<button class="icon del" onclick="L('icon')"></button>
<button><h3>Remove all</h3></button> <a href="/"><img alt="Leave" src="data:," width="20" height="20"></a>
<details id="d" ontoggle="L('toggle',this.open)"><summary>Cancellation terms</summary><p>48 hours before</p></details>
<div contenteditable id="ed" style="border:1px solid;min-height:30px" oninput="L('typed',this.innerText.trim())"></div>
<input type="checkbox" id="news" style="display:none" onchange="L('news',this.checked)"><label for="news">Send me news</label>
<div role="tablist"><button role="tab" aria-selected="true">Summary</button><button role="tab" aria-selected="false">Invoices</button></div>
<button aria-pressed="true">Bold</button></main>`,
    ),

  '/report': () =>
    page(
      'Report',
      `<main><h1>Report</h1><table><thead><tr><th>Clinic</th><th>Jan</th><th>Feb</th><th>Mar</th></tr></thead><tbody><tr><td>North</td><td></td><td>340</td><td>410</td></tr></tbody></table>
<p>Rating: <img alt="4 of 5 stars" src="data:,"> from 128 reviews</p>
<iframe title="Contract" src="/contract" width="300" height="80"></iframe>
<x-price></x-price><canvas width="50" height="50" aria-label="Sales chart"></canvas>
<p style="display:none">Never shown</p><p>Password hint <input type="password" value="hunter2hunter2"></p></main>
<script>customElements.define('x-price', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<p>Total due: $99</p>'; } });</script>`,
    ),
  '/contract': () => page('Contract', '<p>Clause 7: thirty days notice</p>'),

  '/dialogs': () =>
    page(
      'Dialogs',
      `<main><button onclick="L('delete', confirm('Delete the account forever?'))">Delete account</button>
<button onclick="L('name', prompt('New name?', 'Old'))">Rename</button>
<button onclick="alert('Saved'); L('alerted')">Notify</button></main>`,
    ),
  '/draft': () =>
    page('Draft', `<main><label>Text <textarea id="t"></textarea></label> <a href="/">Leave</a></main><script>addEventListener('beforeunload', (e) => { if ($('t').value) e.preventDefault(); });</script>`),

  '/keys': () =>
    page(
      'Keys',
      `<main><button onclick="L('pressed')">Copy link</button><p id="s">Slide 1</p></main>
<script>let n = 1; addEventListener('keydown', (e) => { if (e.ctrlKey && e.key === 'k') { e.preventDefault(); L('palette'); } if (e.key === 'ArrowRight') $('s').textContent = 'Slide ' + ++n; });</script>`,
    ),

  '/mouse': () =>
    page(
      'Mouse',
      `<style>.col{width:200px;min-height:120px;border:1px solid;float:left;margin:9px}</style><main>
<div id="file" oncontextmenu="event.preventDefault();L('menu')" style="width:150px">contract.pdf</div>
<button ondblclick="L('double')" onclick="L('click', event.ctrlKey ? 'ctrl' : 'plain')">Target</button>
<button onmouseenter="$('tip').textContent='Tip shown'">Hover me</button><p id="tip"></p>
<div class="col" id="a"><div role="button" tabindex="0" draggable="true" id="c" ondragstart="event.dataTransfer.setData('text','c')">Card one</div></div>
<div class="col" id="b" role="region" aria-label="Done" ondragover="event.preventDefault()" ondrop="this.append($('c'));L('dropped')"><button>Column done</button></div></main>`,
    ),

  '/calendar': () =>
    page(
      'Calendar',
      `<style>span{cursor:pointer}</style><main><h1>Appointment</h1><div id="head"><span id="p">‹</span> <b id="m"></b> <span id="n">›</span></div><div id="days"></div><p id="r"></p></main>
<script>let m = 3; const names = ['January','February','March','April']; const draw = () => { $('m').textContent = names[m - 1] + ' 2027'; $('days').innerHTML = [14, 15, 16].map((d) => '<button>' + d + '</button>').join(''); for (const b of $('days').children) b.onclick = () => { L('booked', m, b.textContent); $('r').textContent = 'Booked'; }; };
$('n').onclick = () => { m++; draw(); }; $('p').onclick = () => { m--; draw(); }; draw();</script>`,
    ),

  '/panel': () =>
    page(
      'Panel',
      `<style>html,body{height:100%;margin:0;overflow:hidden}#box{height:200px;overflow:auto}</style><main><div id="box">${Array.from({ length: 60 }, (_, i) => `<p>Clause ${i + 1}</p>`).join('')}<button onclick="L('agreed')">Agree</button></div></main>`,
    ),
  '/tall': () => page('Tall', `<main><h1>Tall</h1><button>Top button</button><div style="height:4000px"></div><button>Bottom button</button></main>`),
  '/feed': () =>
    page(
      'Feed',
      `<main id="m"></main><script>let n = 0; const more = () => { for (let i = 0; i < 20 && n < 200; i++) $('m').insertAdjacentHTML('beforeend', '<p style="height:40px">Post ' + ++n + '.</p>'); }; more(); more();
addEventListener('scroll', () => { if (scrollY + innerHeight > document.body.scrollHeight - 200) setTimeout(more, 50); });</script>`,
    ),

  '/files': () =>
    page(
      'Files',
      `<main><a href="/file/invoice.txt?m=january">January</a> <a href="/file/invoice.txt?m=february">February</a> <a href="/slow/big.bin">Full copy</a> <a href="/slow/big.bin?late">Late copy</a>
<input type="file" id="one" aria-label="One file" onchange="L('got', [...this.files].map((f) => f.name).join('+'))">
<input type="file" id="many" multiple aria-label="Many files" onchange="L('got', [...this.files].map((f) => f.name).join('+'))">
<input type="file" id="hid" style="display:none" onchange="L('got hidden', [...this.files].map((f) => f.name).join('+'))"><button onclick="$('hid').click()">Choose photo</button></main>`,
    ),

  '/signin': () => page('Sign in', `<main><button onclick="window.open('/idp','w','width=300,height=300')">Continue with ID</button><p id="r">Signed out</p></main><script>addEventListener('message', () => { $('r').textContent = 'Signed in'; });</script>`),
  '/idp': () => page('ID', `<main><button onclick="opener.postMessage('ok','*'); window.close()">Authorize</button></main>`),

  '/errors': () =>
    page(
      'Errors',
      `<main><button onclick="L('under')">Pay</button> <button disabled>Not yet</button><p>Fine</p></main><div id="veil" class="layer" style="position:fixed;inset:0;background:#0003"></div>`,
    ),

  '/late': () =>
    page('Late', `<main><p id="w">Loading data</p><button id="b" disabled>Go on</button></main><script>setTimeout(() => { $('w').textContent = 'Ready now'; $('b').disabled = false; history.pushState(null, '', '/late/done'); }, 900);</script>`),

  '/attrs': () => page('Attrs', `<main><button onclick="this.dataset.a = (+this.dataset.a || 0) + 1; this.title = this.dataset.a">Mark</button><button onclick="document.querySelector('main').insertAdjacentHTML('beforeend', '<img src=\\'data:image/gif;base64,R0lGODlhAQABAAAAACw=\\'>')">Picture</button></main>`),
  '/noise': () => page('Noise', `<main><button onclick="console.log('fine'); console.warn('careful'); console.error('broken')">Log</button><button>Quiet</button></main>`),
  '/many': () => page('Many', `<main><h1>Many</h1><form>${Array.from({ length: 30 }, (_, i) => `<label>Field ${i + 1} <input></label>`).join('')}<button>Cancel</button><button>Save changes</button></form></main><nav>${Array.from({ length: 90 }, (_, i) => `<a href="/p/${i}">Item ${i}</a>`).join(' ')}</nav>`),
  '/geo': () => page('Geo', `<main><button onclick="navigator.geolocation.getCurrentPosition((p) => L('at', p.coords.latitude, p.coords.longitude), () => L('denied'))">Near me</button></main>`),
};

/** Markup whose name is in its children, and the name it must be shown with. */
export const NAMES: [html: string, shown: string][] = [
  ['<button><h3>Remove</h3></button>', 'button «Remove»'],
  ['<a href="/"><img alt="Leave" src="data:,"></a>', 'link «Leave»'],
  ['<button><p>Save draft</p></button>', 'button «Save draft»'],
  ['<a href="/"><h2>Blue mug</h2><p>$12</p></a>', 'link «Blue mug $12»'],
  ['<button><span>Buy</span> <b>now</b></button>', 'button «Buy now»'],
  ['<a href="/"><div><div>Deep text</div></div></a>', 'link «Deep text»'],
  ['<button><svg role="img" aria-label="Search" width="9" height="9"></svg></button>', 'button «Search»'],
  ['<button aria-label="Close"><i>x</i></button>', 'button «Close»'],
  ['<button title="Settings"></button>', 'button «Settings»'],
  ['<a href="/"><ul><li>One</li><li>Two</li></ul></a>', 'link «One Two»'],
  ['<button><img alt="Trolley" src="data:,"> <strong>3</strong></button>', 'button «Trolley 3»'],
  ['<button class="btn trash"></button>', 'button «» looks like «.btn.trash»'],
];

/** Walls and pages that only look like one: what `detectBlocked` has to say. */
export const WALLS: { path: string; name: string; expected: string | undefined; html: string; headers?: Record<string, string> }[] = [
  { path: '/w/v3-badge', name: 'an invisible reCAPTCHA v3 badge on a normal page', expected: undefined, html: `<h1>Shop</h1><a href="/">One</a><a href="/">Two</a><div class="grecaptcha-badge" style="width:256px;height:60px"><iframe title="reCAPTCHA" src="/contract?size=invisible" width="256" height="60"></iframe></div>` },
  { path: '/w/v2-login', name: 'a visible reCAPTCHA that is all there is to do', expected: 'captcha', html: `<h1>One more step</h1><iframe title="reCAPTCHA" src="/contract" width="300" height="80"></iframe><button>Continue</button>` },
  { path: '/w/in-form', name: 'a captcha inside a comment form of a page that works', expected: undefined, html: `<h1>Post</h1>${'<a href="/">Read</a> '.repeat(8)}<form><textarea></textarea><iframe title="reCAPTCHA" src="/contract" width="300" height="80"></iframe><button>Comment</button></form>` },
  { path: '/w/hotpink', name: 'a field called hotpink', expected: undefined, html: '<label>Colour <input name="hotpink"></label>' },
  { path: '/w/slot', name: 'fields called slotPicker and spotPrice', expected: undefined, html: '<input name="slotPicker"><input id="spotPrice">' },
  { path: '/w/otp', name: 'a field called otp', expected: '2fa', html: '<h1>Enter the code</h1><input name="otp"><button>Verify</button>' },
  { path: '/w/otp-camel', name: 'a field called userOtp', expected: '2fa', html: '<h1>Enter the code</h1><input id="userOtp"><button>Verify</button>' },
  { path: '/w/one-time', name: 'autocomplete one-time-code', expected: '2fa', html: '<input autocomplete="one-time-code" name="x">' },
  { path: '/w/six', name: 'a code of six boxes', expected: '2fa', html: `<h1>We sent you a code</h1>${'<input maxlength="1" inputmode="numeric" size="1"> '.repeat(6)}` },
  { path: '/w/hidden-otp', name: 'a hidden otp field', expected: undefined, html: '<input type="hidden" name="otp"><input name="otp" style="display:none"><a href="/">Home</a>' },
  { path: '/w/cf', name: 'the header Cloudflare announces its challenge with', expected: 'captcha', html: '<h1>Un momento</h1>', headers: { 'cf-mitigated': 'challenge' } },
  { path: '/w/es', name: 'a wall in Spanish', expected: 'bot-block', html: '<h1>Verifica que eres humano</h1><button>Continuar</button>' },
  { path: '/w/en', name: 'a wall in English', expected: 'bot-block', html: '<h1>Checking your browser before you continue</h1>' },
  { path: '/w/de', name: 'a wall in German', expected: 'bot-block', html: '<h1>Ich bin kein Roboter</h1>' },
  { path: '/w/article', name: 'an article about robots', expected: undefined, html: `<h1>Are you a robot?</h1><p>An essay on captchas.</p>${'<a href="/">More</a> '.repeat(6)}` },
];

export async function startSurfaceServer(): Promise<SurfaceServer> {
  const log: string[] = [];
  const send = (res: ServerResponse, status: number, type: string, body: string | Buffer, headers: Record<string, string> = {}): void => {
    res.writeHead(status, { 'content-type': type, ...headers });
    res.end(body);
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    if (path === '/log') {
      log.push(url.searchParams.get('e') ?? '');
      return send(res, 200, 'text/plain', '');
    }
    if (path.startsWith('/file/')) return send(res, 200, 'application/octet-stream', `invoice of ${url.searchParams.get('m') ?? '?'}`, { 'content-disposition': 'attachment' });
    if (path === '/slow/big.bin') {
      // The browser decides what a file is with its first 1024 bytes: `late`
      // holds them back, so that the download starts after its click.
      const first = url.searchParams.has('late') ? 500 : 2000;
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment', 'content-length': '3000' });
      res.write(Buffer.alloc(first));
      setTimeout(() => res.end(Buffer.alloc(3000 - first)), 2000);
      return;
    }
    if (path === '/private') {
      const ok = req.headers.authorization === `Basic ${Buffer.from('ann:open-sesame').toString('base64')}`;
      return ok ? send(res, 200, 'text/html', page('Private', '<main>Code K-77</main>')) : send(res, 401, 'text/html', 'no', { 'www-authenticate': 'Basic realm="x"' });
    }
    if (path === '/late/done') return send(res, 200, 'text/html', PAGES['/late']!());
    if (path === '/names') return send(res, 200, 'text/html; charset=utf-8', page('Names', `<main>${NAMES[Number(url.searchParams.get('n'))]![0]}</main>`));
    if (path === '/doc.pdf') return send(res, 200, 'application/pdf', '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
    const wall = WALLS.find((w) => w.path === path);
    if (wall) return send(res, 200, 'text/html; charset=utf-8', page('Page', wall.html), wall.headers);
    const html = PAGES[path];
    return html ? send(res, 200, 'text/html; charset=utf-8', html()) : send(res, 404, 'text/html', page('Missing', '<main>Not found</main>'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    log: () => log,
    reset: () => {
      log.length = 0;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
