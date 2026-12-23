// The cases every HTTP engine has to pass: Rastro's own, the TypeScript client
// and the Python client. Each one is a recipe, a small site, and what the site
// must have received. Run by test/replay-battery.test.ts.

import type { Recipe, RecipeRequest } from '../../src/link/recipe.ts';
import { html, json, redirect, type Handler, type Received } from '../helpers/recording-server.ts';

export interface Places {
  /** The site. */
  site: string;
  /** Another origin, which the recipe does not name. */
  other: string;
  /** Nothing listens here. */
  closed: string;
  /** A file to upload: its path, its odd name included. */
  file: string;
}

export interface Outcome {
  ok: boolean;
  reason?: string;
  outputs: Record<string, unknown>;
  writes: { method: string; path: string; status?: number }[];
  notes: string[];
}

export interface ReplayCase {
  name: string;
  recipe(at: Places): Partial<Recipe> & { requests: RecipeRequest[] };
  params?: (at: Places) => Record<string, string>;
  /** A Cookie header the caller brings. */
  cookie?: string;
  /** A new site per engine, so that one starts as the previous one did. */
  site(at: Places): Handler;
  /** Requests the site got, as `METHOD url body`. */
  received?: string[];
  outcome: Partial<Outcome>;
  /** Text the reason must hold; the three engines must word it alike. */
  reason?: string;
  /** The network's own words differ between languages. */
  networkError?: true;
  /** Anything else the site can tell. */
  check?: (log: Received[], other: Received[], at: Places) => void | string;
}

const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const JSON_TYPE = { 'content-type': 'application/json' };
const get = (at: Places, path: string, more: Partial<RecipeRequest> = {}): RecipeRequest => ({ id: 'q1', method: 'GET', url: `${at.site}${path}`, expect: '2xx', ...more });
const post = (at: Places, path: string, more: Partial<RecipeRequest> = {}): RecipeRequest => ({ id: 'q2', method: 'POST', url: `${at.site}${path}`, ...more });
const ok: Handler = (_r, res) => html(res, 'ok');
const page = (body: string, answer: Handler = ok): Handler => (r, res) => (r.method === 'GET' ? html(res, body) : answer(r, res));

export const REPLAY_CASES: ReplayCase[] = [
  // ---- forms -----------------------------------------------------------------
  {
    name: 'a form is filled in the way a browser submits it',
    recipe: (at) => ({ requests: [get(at, '/new'), post(at, '/save', { submit: { page: 'q1', form: { action: '/save' }, button: { name: 'op', value: 'save' }, set: [{ name: 'title', value: '{{title}}' }] } })] }),
    params: () => ({ title: 'Año & "co"' }),
    site: () =>
      page(`<!-- <form action=/save method=post><input name=commented value=1></form> -->
        <form action="/save" method="post">
          <input type="hidden" name="csrf" value="a&#x2B;b&amp;c"><input name="title" value="old">
          <input type="checkbox" name="pinned"><input type="checkbox" name="news" checked>
          <input name="off" value="1" disabled><fieldset disabled><input name="off2" value="1"></fieldset>
          <select name="section"><option value="3">Tasks</option><option value="4" selected>News</option></select>
          <textarea name="body">
one
two</textarea><input type="file" name="photo">
          <button name="op" value="draft">Draft</button><button name="op" value="save">Save</button>
        </form>`),
    received: ['GET /new', 'POST /save csrf=a%2Bb%26c&title=A%C3%B1o+%26+%22co%22&news=on&section=4&body=one%0D%0Atwo&photo=&op=save'],
    outcome: { ok: true, writes: [{ method: 'POST', path: '/save', status: 200 }] },
  },
  {
    name: 'a form without its button is not submitted',
    recipe: (at) => ({ requests: [get(at, '/new'), post(at, '/save', { submit: { page: 'q1', form: { action: '/save' }, button: { name: 'op', value: 'publish' } } })] }),
    site: () => page('<form action="/save" method="post"><button name="op" value="draft">Draft</button></form>'),
    received: ['GET /new'],
    outcome: { ok: false, writes: [] },
    reason: 'the form no longer has the button op=publish',
  },
  {
    name: 'of ten alike forms, the one in the row that says so',
    recipe: (at) => ({ requests: [get(at, '/list'), post(at, '/delete', { submit: { page: 'q1', form: { action: '/delete', near: '{{title}}' } } })] }),
    params: () => ({ title: 'Second' }),
    site: () => page(`<table>${[['First', 1], ['Second', 2], ['Third', 3]].map(([t, id]) => `<tr><td>${t}</td><td><form action="/delete" method="post"><input type="hidden" name="id" value="${id}"><button>Delete</button></form></td></tr>`).join('')}</table>`),
    received: ['GET /list', 'POST /delete id=2'],
    outcome: { ok: true },
  },
  {
    name: 'two rows that fit are one too many: nothing is sent',
    recipe: (at) => ({ requests: [get(at, '/list'), post(at, '/delete', { submit: { page: 'q1', form: { action: '/delete', near: '{{title}}' } } })] }),
    params: () => ({ title: 'Same' }),
    site: () => page(`<ul>${[1, 2].map((id) => `<li>Same <form action="/delete" method="post"><input type="hidden" name="id" value="${id}"></form></li>`).join('')}</ul>`),
    received: ['GET /list'],
    outcome: { ok: false, writes: [] },
    reason: '2 forms of the page fit',
  },
  {
    name: 'a form of a page that is not UTF-8 is sent in its encoding',
    recipe: (at) => ({ requests: [post(at, '/save', { charset: 'windows-1252', headers: FORM, form: [{ name: 'año', value: '{{title}}' }] })] }),
    params: () => ({ title: 'ñ € 漢 ~*' }),
    site: () => ok,
    received: ['POST /save a%F1o=%F1+%80+%26%2328450%3B+%7E*'],
    outcome: { ok: true },
  },
  {
    name: 'an ISO-8859-1 page is read as one',
    recipe: (at) => ({ requests: [get(at, '/new', { extract: { word: { input: 'word' } } }), post(at, '/save', { headers: FORM, form: [{ name: 'word', value: '{{word}}' }] })] }),
    site: () => (r, res) => (r.method === 'GET' ? void res.writeHead(200, { 'content-type': 'text/html; charset=iso-8859-1' }).end(Buffer.from('<input name="word" value="año">', 'latin1')) : html(res, 'ok')),
    received: ['GET /new', 'POST /save word=a%C3%B1o'],
    outcome: { ok: true },
  },
  {
    name: 'line breaks travel as CRLF in a form and as given from a script',
    recipe: (at) => ({
      requests: [post(at, '/form', { headers: FORM, form: [{ name: 't', value: '{{text}}' }] }), post(at, '/script', { id: 'q3', xhr: true, headers: FORM, form: [{ name: 't', value: '{{text}}' }] })],
    }),
    params: () => ({ text: 'a\nb\r\nc' }),
    site: () => ok,
    received: ['POST /form t=a%0D%0Ab%0D%0Ac', 'POST /script t=a%0Ab%0D%0Ac'],
    outcome: { ok: true },
  },
  {
    name: 'a multipart part cannot be broken out of',
    recipe: (at) => ({ requests: [post(at, '/up', { multipart: [{ name: 'title', value: '{{title}}' }, { name: 'doc', file: '{{doc}}' }] })] }),
    params: (at) => ({ title: 'x"\r\nContent-Disposition: form-data; name="admin"', doc: at.file }),
    site: () => ok,
    received: [
      'POST /up --B\r\nContent-Disposition: form-data; name="title"\r\n\r\nx"\r\nContent-Disposition: form-data; name="admin"\r\n' +
        '--B\r\nContent-Disposition: form-data; name="doc"; filename="odd %22name%22.txt"\r\nContent-Type: text/plain\r\n\r\nfile content\n\r\n--B--\r\n',
    ],
    outcome: { ok: true },
  },
  {
    name: 'a file is the whole body',
    recipe: (at) => ({ requests: [post(at, '/up', { method: 'PUT', url: `${at.site}/up/{{doc|basename}}`, file: '{{doc}}', headers: { 'content-type': 'application/pdf' } })] }),
    params: (at) => ({ doc: at.file }),
    site: () => ok,
    received: ['PUT /up/odd%20%22name%22.txt file content\n'],
    outcome: { ok: true },
    check: (log) => (log[0]!.headers['content-type'] === 'text/plain' ? undefined : `content-type ${log[0]!.headers['content-type']}`),
  },
  // ---- values ------------------------------------------------------------------
  {
    name: 'a value that looks like a template is sent as it is',
    recipe: (at) => ({ requests: [get(at, '/new', { extract: { csrf: { input: 'csrf' } } }), post(at, '/save', { headers: FORM, form: [{ name: 't', value: '{{title}}' }, { name: 'csrf', value: '{{csrf}}' }] })] }),
    params: () => ({ title: '{{csrf}} $& $1' }),
    site: () => page('<input name="csrf" value="tok1">'),
    received: ['GET /new', 'POST /save t=%7B%7Bcsrf%7D%7D+%24%26+%241&csrf=tok1'],
    outcome: { ok: true },
  },
  {
    name: 'JSON keeps its types, order and characters',
    recipe: (at) => ({ requests: [post(at, '/save', { xhr: true, headers: JSON_TYPE, json: { z: '{{n|number}}', a: ['{{title}}', 1.5, true, null], n: { '{{key}}': 'ünï' } } })] }),
    params: () => ({ n: '42', title: 'a"b\\c\n😀\u2028', key: '7' }),
    site: () => ok,
    received: ['POST /save {"z":42,"a":["a\\"b\\\\c\\n😀\u2028",1.5,true,null],"n":{"7":"ünï"}}'],
    outcome: { ok: true },
  },
  {
    name: 'a number that is not one stops the run',
    recipe: (at) => ({ requests: [post(at, '/save', { headers: JSON_TYPE, json: { n: '{{n|number}}' } })] }),
    params: () => ({ n: '007' }),
    site: () => ok,
    received: [],
    outcome: { ok: false, writes: [] },
    reason: 'n must be a number, got "007"',
  },
  {
    name: 'dates and amounts are written the way the site writes them',
    recipe: (at) => ({
      requests: [post(at, '/pay', { headers: FORM, form: [{ name: 'a', value: '{{day|date:MM/DD/YYYY}}' }, { name: 'b', value: '{{day|date:D.M.YYYY}}' }, { name: 'c', value: '{{total|cents}}' }, { name: 'd', value: '{{total|comma}}' }] })],
    }),
    params: () => ({ day: '2026-01-09', total: '12.5' }),
    site: () => ok,
    received: ['POST /pay a=01%2F09%2F2026&b=9.1.2026&c=1250&d=12%2C5'],
    outcome: { ok: true },
  },
  {
    name: 'a value in a path stays one segment',
    recipe: (at) => ({ requests: [post(at, '/courses/{{id}}/notes', { method: 'DELETE' })] }),
    params: () => ({ id: "a/b c?d#e'(1)" }),
    site: () => ok,
    received: ["DELETE /courses/a%2Fb%20c%3Fd%23e'(1)/notes"],
    outcome: { ok: true },
  },
  {
    name: 'a path segment that would climb is refused',
    recipe: (at) => ({ requests: [post(at, '/files/{{id}}', { method: 'DELETE' })] }),
    params: () => ({ id: '..' }),
    site: () => ok,
    received: [],
    outcome: { ok: false, writes: [] },
    reason: '".." cannot be part of a path',
  },
  {
    name: 'a value inside XML cannot add elements',
    recipe: (at) => ({ requests: [post(at, '/rpc', { headers: { 'content-type': 'text/xml' }, escape: 'xml', raw: '<note><t>{{title}}</t></note>' })] }),
    params: () => ({ title: '</t><admin/> & "x"' }),
    site: () => ok,
    received: ['POST /rpc <note><t>&lt;/t&gt;&lt;admin/&gt; &amp; &quot;x&quot;</t></note>'],
    outcome: { ok: true },
  },
  {
    name: 'a value the page makes up is made up again, once per run',
    recipe: (at) => ({ generate: { key: 'uuid' }, requests: [post(at, '/a', { headers: JSON_TYPE, json: { key: '{{key}}' } }), post(at, '/b', { id: 'q3', headers: JSON_TYPE, json: { key: '{{key}}' } })] }),
    site: () => ok,
    received: ['POST /a {"key":"<uuid>"}', 'POST /b {"key":"<uuid>"}'],
    outcome: { ok: true },
    check: (log) => (log[0]!.text === log[1]!.text ? undefined : 'two different keys'),
  },
  {
    name: 'query fields are encoded, whatever they hold',
    recipe: (at) => ({ requests: [get(at, '/s', { query: [{ name: 'q', value: '{{q}}' }, { name: 'x[]', value: '1' }] })] }),
    params: () => ({ q: 'a&b=c+d é' }),
    site: () => ok,
    received: ['GET /s?q=a%26b%3Dc%2Bd+%C3%A9&x%5B%5D=1'],
    outcome: { ok: true },
  },
  // ---- values read from the answers ------------------------------------------------
  {
    name: 'an option by what it reads, a row by what it says',
    recipe: (at) => ({
      requests: [
        get(at, '/new', { extract: { section: { select: 'section', option: '{{section_name}}' }, row: { regex: 'data-id="([^"]*)"', from: 'body', near: '{{title}}' }, js: { regex: 'token = "([^"]*)"', from: 'body', decode: 'js' } } }),
        get(at, '/api', { id: 'q3', extract: { item: { list: 'items', where: { title: '{{title}}' }, json: 'id' } } }),
        post(at, '/save', { headers: FORM, form: ['section', 'row', 'js', 'item'].map((n) => ({ name: n, value: `{{${n}}}` })) }),
      ],
    }),
    params: () => ({ section_name: 'Tasks', title: 'Second' }),
    site: () => (r, res) => (r.url === '/api' ? json(res, { items: [{ id: 1, title: 'First' }, { id: 22, title: 'Second' }] }) : html(res, '<select name="section"><option value="9">Tasks</option></select><ul><li data-id="r1">First</li><li><b data-id="r2">Second</b></li></ul><script>token = "a\\/b\\u0041"</script>')),
    received: ['GET /new', 'GET /api', 'POST /save section=9&row=r2&js=a%2FbA&item=22'],
    outcome: { ok: true },
  },
  {
    name: 'a value that is not there stops before the write',
    recipe: (at) => ({ requests: [get(at, '/new', { extract: { csrf: { input: 'csrf' } } }), post(at, '/save', { headers: FORM, form: [{ name: 'csrf', value: '{{csrf}}' }] })] }),
    site: () => page('<p>nothing here</p>'),
    received: ['GET /new'],
    outcome: { ok: false, writes: [] },
    reason: 'q1: could not extract csrf from the response',
  },
  {
    name: 'a job in a queue is asked about until it is done',
    recipe: (at) => ({
      requests: [
        post(at, '/jobs', { id: 'q1', expect: '2xx', extract: { job: { json: 'job' } } }),
        get(at, '/jobs/{{job}}', { id: 'q3', poll: { everyMs: 50, forMs: 10_000 }, extract: { file: { json: 'file' } } }),
        post(at, '/publish', { headers: JSON_TYPE, json: { file: '{{file|number}}' } }),
      ],
    }),
    site: () => {
      let asked = 0;
      return (r, res) => json(res, r.url === '/jobs' ? { job: 77 } : r.method === 'GET' ? (++asked < 3 ? { state: 'pending' } : { file: 880 }) : {}, r.url === '/jobs' ? 202 : 200);
    },
    received: ['POST /jobs', 'GET /jobs/77', 'GET /jobs/77', 'GET /jobs/77', 'POST /publish {"file":880}'],
    outcome: { ok: true },
  },
  // ---- cookies -----------------------------------------------------------------------
  {
    name: 'cookies the site sets go back to it, and a header can repeat one',
    recipe: (at) => ({ requests: [get(at, '/new'), post(at, '/save', { headers: { 'x-xsrf-token': '{{cookie:XSRF|decode}}' } }), get(at, '/end', { id: 'q3' })] }),
    cookie: 'sid=1',
    site: () => (r, res) => html(res, 'ok', 200, r.url === '/new' ? { 'set-cookie': ['XSRF=a%3D; Path=/', 'deep=1; Path=/other', 'sid=2; Path=/'] } : r.url === '/save' ? { 'set-cookie': 'sid=; Max-Age=0; Path=/' } : {}),
    received: ['GET /new', 'POST /save', 'GET /end'],
    outcome: { ok: true },
    check: (log) => {
      const pairs = log.map((r) => (r.headers.cookie ?? '').split('; ').filter(Boolean).sort().join(';'));
      return pairs.join(' ') === 'sid=1 XSRF=a%3D;sid=2 XSRF=a%3D' && log[1]!.headers['x-xsrf-token'] === 'a=' ? undefined : `cookies ${pairs.join(' ')}`;
    },
  },
  {
    name: 'an expired session is seen before the write',
    recipe: (at) => ({ requests: [get(at, '/new'), post(at, '/save')] }),
    site: () => (_r, res) => redirect(res, '/login', 302),
    received: ['GET /new'],
    outcome: { ok: false, writes: [] },
    reason: 'q1 GET /new answered 302 → /login where 2xx was recorded',
  },
  // ---- redirects ---------------------------------------------------------------------
  {
    name: 'a 303 ends in a read of the new page',
    recipe: (at) => ({ requests: [post(at, '/save', { headers: FORM, form: [{ name: 'a', value: '1' }], expect: '3xx', lands: '/notes/*' })] }),
    site: () => (r, res) => (r.method === 'POST' ? redirect(res, '/notes/7') : html(res, 'ok')),
    received: ['POST /save a=1', 'GET /notes/7'],
    outcome: { ok: true, writes: [{ method: 'POST', path: '/save', status: 303 }] },
    check: (log) => (log[1]!.headers['content-type'] === undefined ? undefined : 'the read carries the type of the write'),
  },
  {
    name: 'a 307 repeats the write on the same site',
    recipe: (at) => ({ requests: [post(at, '/save', { headers: FORM, form: [{ name: 'a', value: '1' }], expect: '3xx' })] }),
    site: () => (r, res) => (r.url === '/save' ? redirect(res, '/save2', 307) : html(res, 'ok')),
    received: ['POST /save a=1', 'POST /save2 a=1'],
    outcome: { ok: true },
  },
  {
    name: 'a 308 never carries the write to another site',
    recipe: (at) => ({ requests: [post(at, '/save', { headers: FORM, form: [{ name: 'a', value: '1' }], expect: '3xx' })] }),
    site: (at) => (_r, res) => redirect(res, `${at.other}/steal`, 308),
    received: ['POST /save a=1'],
    outcome: { ok: false, writes: [{ method: 'POST', path: '/save', status: 308 }] },
    reason: 'outside the allowed hosts; not followed',
    check: (_log, other) => (other.length === 0 ? undefined : `the other site got ${other[0]!.method}`),
  },
  {
    name: 'credentials do not follow a redirect to another site',
    recipe: (at) => ({ requests: [get(at, '/file', { headers: { authorization: 'Bearer {{key}}', 'x-api-key': '{{key}}', accept: 'text/plain' }, expect: '3xx' })] }),
    params: () => ({ key: 'k-123' }),
    site: (at) => (_r, res) => redirect(res, `${at.other}/file`, 302),
    received: ['GET /file'],
    outcome: { ok: true },
    check: (log, other) => (log[0]!.headers['x-api-key'] === 'k-123' && other.length === 1 && other[0]!.headers['x-api-key'] === undefined && other[0]!.headers.authorization === undefined && other[0]!.headers.accept === 'text/plain' ? undefined : `the other site got ${JSON.stringify(other[0]?.headers)}`),
  },
  {
    name: 'an address the site hands out is not written to when it is elsewhere',
    recipe: (at) => ({ requests: [get(at, '/sign', { extract: { target: { json: 'url' } } }), post(at, '', { method: 'PUT', url: '{{target}}', raw: 'secret' })] }),
    site: (at) => (_r, res) => json(res, { url: `${at.other}/put` }),
    received: ['GET /sign'],
    outcome: { ok: false, writes: [] },
    reason: 'outside the allowed hosts; not sent',
    check: (_log, other) => (other.length === 0 ? undefined : 'the other site was written to'),
  },
  // ---- when it goes wrong -----------------------------------------------------------------
  {
    name: 'a write whose answer is lost is reported as sent',
    recipe: (at) => ({ requests: [post(at, '/save', { headers: FORM, form: [{ name: 'a', value: '1' }] })] }),
    site: () => (_r, res) => void res.socket!.destroy(),
    received: ['POST /save a=1'],
    outcome: { ok: false, writes: [{ method: 'POST', path: '/save' }] },
    reason: 'POST /save',
    networkError: true,
  },
  {
    name: 'a write that never left is not reported as sent',
    recipe: (at) => ({ requests: [{ id: 'q1', method: 'POST', url: `${at.closed}/save` }] }),
    site: () => ok,
    received: [],
    outcome: { ok: false, writes: [] },
    networkError: true,
  },
  {
    name: 'a 200 that says no is a no',
    recipe: (at) => ({ requests: [post(at, '/graphql', { headers: JSON_TYPE, json: {}, expect: '2xx', answer: { errors: null } })] }),
    site: () => (_r, res) => json(res, { errors: [{ message: 'not allowed' }] }),
    outcome: { ok: false, writes: [{ method: 'POST', path: '/graphql', status: 200 }] },
    reason: 'answered 200 with errors: [{"message":"not allowed"}]',
  },
  {
    name: 'landing on an error address is a no',
    recipe: (at) => ({ requests: [post(at, '/save', { expect: '3xx', lands: '/ok' })] }),
    site: () => (r, res) => (r.method === 'POST' ? redirect(res, '/ok?error=version') : html(res, 'x')),
    outcome: { ok: false },
    reason: 'landed on /ok?error, recorded /ok',
  },
  {
    name: 'a page that does not say what the flow asserts is a no',
    recipe: (at) => ({ requests: [post(at, '/save', { says: ['Published {{title}}'] })] }),
    params: () => ({ title: 'Hello' }),
    site: () => (_r, res) => html(res, '<p>In <b>review</b>: Hello</p>'),
    outcome: { ok: false },
    reason: 'the response does not say "Published Hello"',
  },
  {
    name: 'text is found across tags, spaces and entities',
    recipe: (at) => ({ requests: [post(at, '/save', { says: ['Published {{title}}'] })] }),
    params: () => ({ title: 'R&D' }),
    site: () => (_r, res) => html(res, '<p>Published\n  <b>R&amp;D</b></p>'),
    outcome: { ok: true },
  },
  // ---- lists --------------------------------------------------------------------------------
  {
    name: 'a list cut at the page limit says so',
    recipe: (at) => ({ requests: [get(at, '/api', { query: [{ name: 'page', value: '1' }], paginate: { query: 'page', next: { step: 1 }, items: 'rows', maxPages: 2 } })], outputs: [{ as: 'rows', request: 'GET /api* 2xx', json: 'rows', fields: { n: 'id' } }] }),
    site: () => (r, res) => {
      const n = Number(new URL(r.url, 'http://x').searchParams.get('page'));
      json(res, { rows: [{ id: n * 10 }, { id: n * 10 + 1 }] });
    },
    received: ['GET /api?page=1', 'GET /api?page=2'],
    outcome: { ok: true, outputs: { rows: [{ n: 10 }, { n: 11 }, { n: 20 }, { n: 21 }] }, notes: ['q1: 4 items, stopped at the page limit (2 pages); there may be more'] },
  },
  {
    name: 'an offset moves by what came, not by what was asked for',
    recipe: (at) => ({ requests: [get(at, '/api', { query: [{ name: 'offset', value: '0' }], paginate: { query: 'offset', next: { received: true }, items: '', maxPages: 9 } })], outputs: [{ as: 'rows', request: 'GET /api* 2xx' }] }),
    site: () => (r, res) => {
      const offset = Number(new URL(r.url, 'http://x').searchParams.get('offset'));
      json(res, [0, 1, 2, 3, 4, 5].slice(offset, offset + 2));
    },
    received: ['GET /api?offset=0', 'GET /api?offset=2', 'GET /api?offset=4', 'GET /api?offset=6'],
    outcome: { ok: true, outputs: { rows: [0, 1, 2, 3, 4, 5] }, notes: [] },
  },
  {
    name: 'a site that repeats its page for ever is left',
    recipe: (at) => ({ requests: [get(at, '/api', { query: [{ name: 'page', value: '1' }], paginate: { query: 'page', next: { step: 1 }, items: 'rows', maxPages: 9 } })], outputs: [{ as: 'rows', request: 'GET /api* 2xx', json: 'rows' }] }),
    site: () => (_r, res) => json(res, { rows: [1, 2] }),
    received: ['GET /api?page=1', 'GET /api?page=2'],
    outcome: { ok: true, outputs: { rows: [1, 2] } },
  },
  {
    name: 'a next address elsewhere is not followed',
    recipe: (at) => ({ requests: [get(at, '/api', { paginate: { next: { url: 'next' }, items: 'rows', maxPages: 9 } })], outputs: [{ as: 'rows', request: 'GET /api* 2xx', json: 'rows' }] }),
    site: (at) => (r, res) => json(res, r.url === '/api' ? { rows: [1], next: '/api?after=1' } : { rows: [2], next: `${at.other}/api` }),
    received: ['GET /api', 'GET /api?after=1'],
    outcome: { ok: true, outputs: { rows: [1, 2] } },
    check: (_log, other) => (other.length === 0 ? undefined : 'the other site was asked'),
  },
  {
    name: 'a capture without its answer is a failure',
    recipe: (at) => ({ requests: [get(at, '/api')], outputs: [{ as: 'rows', request: 'GET /api* 2xx', json: 'rows' }] }),
    site: () => (_r, res) => html(res, 'sorry'),
    outcome: { ok: false },
    reason: 'capture rows: no JSON from GET /api* 2xx in the replay',
  },
];
