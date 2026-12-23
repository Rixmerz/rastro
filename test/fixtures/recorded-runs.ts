// Pairs of runs of one flow as the trace records them: the first is linked,
// the second, with other data and another session, is what the browser would
// have sent then. Two tables: values that are easy to link wrong, and the
// kinds of site there are. Run by test/recorded-runs.test.ts.

import type { RequestRecord } from '../../src/core/types.ts';

export interface RecordedExchange {
  method: string;
  /** Path on the site, or a whole address. */
  url: string;
  /** Request headers that carry meaning. */
  headers?: Record<string, string>;
  body?: string;
  resourceType: 'document' | 'fetch';
  status: number;
  responseHeaders?: Record<string, string>;
  response: string;
}

export interface RecordedRun {
  params: Record<string, string>;
  cookies?: Record<string, string>;
  /** Parameter that names each attached file, by base name. */
  uploads?: Record<string, string>;
  exchanges: RecordedExchange[];
}

/** What linking the first run and replaying it with the second's data must do. */
export type Expectation =
  /** The site receives exactly what the browser sent. */
  | { sends: 'the same'; warning?: RegExp }
  /** `flow link` refuses, with this reason. */
  | { refused: RegExp }
  /** The recipe links, and the second browser run proves it wrong. */
  | { caught: RegExp }
  /** The recipe sends the same, and the replay says that it did not work. */
  | { fails: RegExp };

export interface RunPair {
  name: string;
  run(k: 1 | 2, bucket: string): RecordedRun;
  expect: Expectation;
}

type More = Partial<Pick<RecordedExchange, 'headers' | 'responseHeaders' | 'status'>>;

const call = (method: string, url: string, body: unknown, answer: unknown = { ok: true }, more: More = {}): RecordedExchange => ({
  method,
  url,
  body: typeof body === 'string' ? body : JSON.stringify(body),
  resourceType: 'fetch',
  status: 200,
  response: JSON.stringify(answer),
  ...more,
  headers: { 'content-type': 'application/json', ...more.headers },
  responseHeaders: { 'content-type': 'application/json', ...more.responseHeaders },
});
const page = (url: string, response: string): RecordedExchange => ({ method: 'GET', url, resourceType: 'document', status: 200, responseHeaders: { 'content-type': 'text/html' }, response });
const api = (url: string, answer: unknown, more: More = {}): RecordedExchange => ({ method: 'GET', url, resourceType: 'fetch', status: 200, response: JSON.stringify(answer), ...more, responseHeaders: { 'content-type': 'application/json', ...more.responseHeaders } });
/** A classic form: it answers with a redirect, which the browser follows. */
const form = (url: string, fields: Record<string, string>): RecordedExchange => ({
  method: 'POST',
  url,
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
  resourceType: 'document',
  status: 303,
  responseHeaders: { location: '/ok' },
  response: '',
});

const TITLES = ['Homework for Thursday', 'Meeting on Friday 18'];
const titled = (exchanges: (k: 1 | 2, title: string) => RecordedExchange[], cookies?: (k: 1 | 2) => Record<string, string>) => (k: 1 | 2): RecordedRun => ({
  params: { title: TITLES[k - 1]! },
  ...(cookies ? { cookies: cookies(k) } : {}),
  exchanges: exchanges(k, TITLES[k - 1]!),
});
const jwt = (k: number): string => `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI${k}2MyJ9.c2lnbmF0dXJh${k}ZmlybWE`;
const SAME: Expectation = { sends: 'the same' };

/** Values copied from the recording that change from one run to the next, and two controls. */
export const EASY_TO_LINK_WRONG: RunPair[] = [
  { name: 'control: a token and a title', run: titled((k, t) => [page('/new', `<input name="csrf" value="tok${k}Abc987${k}">`), form('/note', { csrf: `tok${k}Abc987${k}`, t })]), expect: SAME },
  { name: 'control: create, then publish by the id it answered', run: titled((k, t) => [call('POST', '/api/create', { t }, { id: 50000 + k }), call('POST', '/api/publish', { id: 50000 + k })]), expect: SAME },
  { name: 'an id in the path, handed out by an earlier answer', run: titled((k, t) => [call('POST', '/drafts', {}, { id: 991200 + k }), call('PUT', `/drafts/${991200 + k}`, { t })]), expect: SAME },
  {
    name: 'a one-digit parameter in the path',
    run: (k) => ({ params: { title: TITLES[k - 1]!, course: String(6 + k) }, exchanges: [form(`/courses/${6 + k}/notes`, { t: TITLES[k - 1]! })] }),
    expect: SAME,
  },
  { name: 'a date the page writes another way', run: (k) => ({ params: { day: `2026-01-2${k}` }, exchanges: [form('/s', { day: `${20 + k}/01/2026` })] }), expect: SAME },
  { name: 'a date that reads the same both ways', run: (k) => ({ params: { day: `2026-01-0${k}` }, exchanges: [form('/s', { day: `0${k}/01/2026` })] }), expect: { refused: /fits DD\/MM\/YYYY and MM\/DD\/YYYY/ } },
  { name: 'a one-digit parameter among equal digits', run: (k) => ({ params: { section: String(k) }, exchanges: [call('POST', '/s', { section: k, visible: 1, priority: 1 })] }), expect: SAME },
  {
    name: 'a run that takes the other branch',
    run: (k) => ({ params: { title: TITLES[k - 1]! }, exchanges: k === 1 ? [page('/l', '<p>nothing</p>'), form('/note', { t: TITLES[0]! })] : [page('/l', '<p>it is there</p>')] }),
    expect: { caught: /POST \/note, which the browser did not send/ },
  },
  { name: 'a constant that happens to be on a page', run: (k) => ({ params: {}, exchanges: [page('/p', `<p>Showing ${[1000, 2500][k - 1]} records</p>`), form('/pay', { amount: '1000' })] }), expect: { sends: 'the same', warning: /sent as recorded on every run/ } },
  { name: 'an idempotency key', run: titled((k, t) => [call('POST', '/order', { t, requestId: `3f2b8c1e-5d47-4a90-b1c2-9e8d7f6a5b4${k}` })]), expect: SAME },
  {
    name: 'a file sent as the whole body',
    run: (k) => ({ params: { file: `/reports/${k}.txt` }, uploads: { [`${k}.txt`]: 'file' }, exchanges: [call('PUT', '/up', ['JANUARY PAYROLL', 'FEBRUARY PAYROLL'][k - 1], {}, { headers: { 'content-type': 'text/plain' } })] }),
    expect: SAME,
  },
  { name: 'a parameter that is part of a word of the path', run: (k) => ({ params: { t: ['note', 'notice'][k - 1]! }, exchanges: [form('/notes/save', { t: ['note', 'notice'][k - 1]! })] }), expect: SAME },
  { name: 'a header that repeats a cookie, decoded', run: titled((k, t) => [call('POST', '/s', { t }, {}, { headers: { 'x-xsrf-token': `eyJpdiI6I${k}M=` } })], (k) => ({ 'XSRF-TOKEN': `eyJpdiI6I${k}M%3D` })), expect: SAME },
  {
    name: 'the third row of a list that grew',
    run: (k) => ({ params: {}, exchanges: [api('/api/list', { items: [...(k === 2 ? [{ id: 9000 }] : []), { id: 5001 }, { id: 5002 }, { id: 5003 }] }), call('POST', '/del', { id: 5003 })] }),
    expect: { refused: /read by position \(items\[2\]\.id\)/ },
  },
  {
    name: 'a counter that equals the id by chance',
    run: (k) => ({ params: {}, exchanges: [call('POST', '/c', { a: 1 }, { stats: { total: [1042, 1077][k - 1] }, note: { id: 1041 + k } }), call('POST', '/pub', { noteId: 1041 + k })] }),
    expect: SAME,
  },
  { name: 'a two-digit id', run: (k) => ({ params: {}, exchanges: [call('POST', '/c', { a: 1 }, { id: 41 + k }), call('POST', '/pub', { noteId: 41 + k })] }), expect: SAME },
];

export const KINDS_OF_SITE: RunPair[] = [
  { name: 'classic form, token in an input', run: titled((k, t) => [page('/n', `<input name="csrf" value="tok${k}Abc987">`), form('/s', { csrf: `tok${k}Abc987`, t })]), expect: SAME },
  { name: 'Rails: token in a meta', run: titled((k, t) => [page('/n', `<meta name="csrf-token" content="Ab${k}9xYz8765kLmN">`), call('POST', '/s', { t }, {}, { headers: { 'x-csrf-token': `Ab${k}9xYz8765kLmN` } })]), expect: SAME },
  { name: 'Django: header = csrftoken cookie', run: titled((k, t) => [call('POST', '/s', { t }, {}, { headers: { 'x-csrftoken': `d${k}jAngoTok3n9876` } })], (k) => ({ csrftoken: `d${k}jAngoTok3n9876` })), expect: SAME },
  {
    name: 'Laravel, Angular: encoded XSRF-TOKEN',
    run: titled((k, t) => [call('POST', '/s', { t }, {}, { headers: { 'x-xsrf-token': `eyJpdiI6IjZ0Y2F${k}bWJtN0xQS3pYd2pUQ1E9PSIsInZhbHVlIjoi=` } })], (k) => ({ 'XSRF-TOKEN': `eyJpdiI6IjZ0Y2F${k}bWJtN0xQS3pYd2pUQ1E9PSIsInZhbHVlIjoi%3D` })),
    expect: SAME,
  },
  { name: 'PHP json_encode: token with \\/ in a script', run: titled((k, t) => [page('/n', `<script>window.cfg={"tok":"Zq${k}8aBcD\\/rT5eFgH9\\/uV7wX3yZ"}</script>`), call('POST', '/s', { t, tok: `Zq${k}8aBcD/rT5eFgH9/uV7wX3yZ` })]), expect: SAME },
  {
    name: 'ASP.NET Core: token with &#x2B;',
    run: titled((k, t) => [page('/n', `<input name="__RequestVerificationToken" value="CfDJ8Kx${k}Ab7QmN2&#x2B;cdRt5YhU&#x2F;9wPzLk==">`), form('/s', { __RequestVerificationToken: `CfDJ8Kx${k}Ab7QmN2+cdRt5YhU/9wPzLk==`, t })]),
    expect: SAME,
  },
  { name: 'GraphQL with variables', run: titled((k, t) => [call('POST', '/graphql', { operationName: 'Create', variables: { t }, query: 'mutation Create($t:String!){create(t:$t){id}}' }, { data: { create: { id: 9000 + k } } })]), expect: SAME },
  {
    name: 'GraphQL that answers 200 with errors',
    run: titled((k, t) => [call('POST', '/graphql', { variables: { t }, query: 'mutation{create}' }, k === 1 ? { data: { create: 1 } } : { errors: [{ message: 'Not allowed' }], data: null })]),
    expect: { fails: /answered 200 with errors: \[\{"message":"Not allowed"\}\]/ },
  },
  { name: 'bearer token from localStorage', run: titled((k, t) => [call('POST', '/s', { t }, {}, { headers: { authorization: `Bearer ${jwt(k)}` } })]), expect: { refused: /Authorization header that no earlier response produced/ } },
  { name: 'OAuth: bearer issued in the run', run: titled((k, t) => [call('POST', '/oauth/token', { grant: 'refresh' }, { access_token: jwt(k) }), call('POST', '/s', { t }, {}, { headers: { authorization: `Bearer ${jwt(k)}` } })]), expect: SAME },
  { name: 'token from localStorage in a header of its own', run: titled((k, t) => [call('POST', '/s', { t }, {}, { headers: { 'x-auth-token': jwt(k) } })]), expect: { refused: /x-auth-token/ } },
  { name: 'signed requests', run: titled((k, t) => [call('POST', '/s', { t }, {}, { headers: { 'x-timestamp': `17000000${k}0`, 'x-signature': `9f86d081884c7d65${k}a2feaa0c55ad01` } })]), expect: { refused: /x-signature|x-timestamp/ } },
  {
    name: 'Next.js server action',
    run: titled((_k, t) => [call('POST', '/notes', [t], {}, { headers: { accept: 'text/x-component', 'next-action': '7f3c0e1a9b2d4c5e6f708192a3b4c5d6e7f80912' } })]),
    expect: { sends: 'the same', warning: /next-action/ },
  },
  { name: 'optimistic lock: If-Match and ETag', run: titled((k, t) => [api('/api/doc/abc', { v: 1 }, { responseHeaders: { etag: `"v${k}77a1"` } }), call('PUT', '/api/doc/abc', { t }, {}, { headers: { 'if-match': `"v${k}77a1"` } })]), expect: SAME },
  { name: 'idempotency key in the body', run: titled((k, t) => [call('POST', '/s', { t, requestId: `3f2b8c1e-5d47-4a90-b1c2-9e8d7f6a5b4${k}` })]), expect: SAME },
  {
    name: 'the time of the client',
    run: titled((k, t) => [call('POST', '/s', { t, createdAt: `2026-12-2${k}T10:0${k}:00.000Z` }, {}, { responseHeaders: { date: new Date(`2026-12-2${k}T10:0${k}:00.000Z`).toUTCString() } })]),
    expect: SAME,
  },
  { name: 'session token in the path', run: titled((k, t) => [page(`/cpsess481516234${k}/`, `<a href="/cpsess481516234${k}/mail">x</a>`), form(`/cpsess481516234${k}/save`, { t })]), expect: { refused: /cpsess|path/ } },
  {
    name: 'an id in the name of a field',
    run: (k) => ({
      params: { student: `245${5 + k}`, grade: ['6.5', '2.0'][k - 1]! },
      exchanges: [page(`/g?u=245${5 + k}`, `<input name="sesskey" value="Kx${k}2hsLq01">`), form('/g/save', { sesskey: `Kx${k}2hsLq01`, [`grade[245${5 + k}]`]: ['6.5', '2.0'][k - 1]! })],
    }),
    expect: SAME,
  },
  {
    name: 'upload to a signed address',
    run: (k, bucket) => {
      const target = `${bucket}/u/obj${k}991?X-Amz-Signature=ab${k}12cd34ef56ab12cd34`;
      return {
        params: { file: `/reports/report${k}.pdf` },
        uploads: { [`report${k}.pdf`]: 'file' },
        exchanges: [call('POST', '/api/uploads', { name: `report${k}.pdf` }, { url: target, id: 7000 + k }), call('PUT', target, `%PDF CONTENT ${k}`, {}, { headers: { 'content-type': 'application/pdf' } }), call('POST', '/api/attachments', { id: 7000 + k })],
      };
    },
    expect: SAME,
  },
  { name: 'gRPC-web: binary body', run: titled((_k, t) => [call('POST', '/svc/Create', `\u0000\u0000\u0000\u0000${String.fromCharCode(t.length + 2)}\n${String.fromCharCode(t.length)}${t}`, {}, { headers: { 'content-type': 'application/grpc-web+proto' } })]), expect: { refused: /binary/ } },
  {
    name: 'a job in a queue: 202, ask until done, write',
    run: titled((k, t) => [
      call('POST', '/jobs', { t }, { job: 7700 + k }, { status: 202 }),
      api(`/jobs/${7700 + k}`, { state: 'pending' }),
      api(`/jobs/${7700 + k}`, { state: 'done', file: 88000 + k }),
      call('POST', '/publish', { file: 88000 + k }),
    ]),
    expect: SAME,
  },
  { name: 'captcha', run: titled((k, t) => [form('/s', { t, 'cf-turnstile-response': `0.Zk3${k}aB9xQ7wE5rT1yU8iO2pA` })]), expect: { refused: /captcha/i } },
];

/** The rows of the request table one run leaves, and their response bodies. */
export function recordsOf(run: RecordedRun, site: string): { requests: RequestRecord[]; body: (r: RequestRecord) => string | null } {
  const requests: RequestRecord[] = [];
  const bodies = new Map<string, string>();
  const add = (e: RecordedExchange, redirectedFrom?: string): string => {
    const id = `r${requests.length + 1}`;
    const t = requests.length * 100;
    requests.push({
      id,
      cdpId: `c${id}`,
      tabId: 't1',
      t,
      method: e.method,
      url: new URL(e.url, site).href,
      resourceType: e.resourceType,
      status: e.status,
      initiator: { type: 'other', stackHasInterval: false },
      requestHeaders: e.headers ?? {},
      ...(e.responseHeaders ? { responseHeaders: e.responseHeaders } : {}),
      ...(e.body === undefined ? {} : { postData: e.body }),
      mimeType: e.responseHeaders?.['content-type'] ?? 'text/html',
      timing: { startMs: t },
      origin: 'page',
      ...(redirectedFrom === undefined ? {} : { redirectedFrom }),
      isNavigation: e.resourceType === 'document',
      actionId: 1,
      bucket: 'attributed',
    });
    bodies.set(id, e.response);
    return id;
  };
  for (const e of run.exchanges) {
    const id = add(e);
    if (e.responseHeaders?.['location']) add(page(e.responseHeaders['location'], '<p>ok</p>'), id);
  }
  return { requests, body: (r) => bodies.get(r.id) ?? null };
}
