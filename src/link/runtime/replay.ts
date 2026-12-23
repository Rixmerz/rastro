// The HTTP engine: runs a recipe with fetch, no browser. Rastro uses it, the
// recipe check runs it against stored responses, and `flow emit` copies this
// very file into the TypeScript clients. replay-py.ts holds the Python port;
// test/replay-battery.test.ts runs the same cases against all three.
//
// Rules it lives by: a write is on the books before it leaves, so a lost
// answer is never "nothing was sent"; every hop's host is checked before a
// write goes there; credentials do not follow a redirect to another site; any
// surprise stops the run.

import { project, selectJson } from '../../flow/json-path.ts';
import { matchesRequestPattern } from '../../flow/request-pattern.ts';
import { answerProblem, landing, landsOn, missingText } from './checks.ts';
import { applyRule } from './extract.ts';
import { submitForm, type SentPart } from './forms.ts';
import { followPages, pageLimitNote, withItems } from './pages.ts';
import { escapeXml, fill, fillDeep, isWrite, makeValue, pathSegment, staticUrl, type Resolve } from './template.ts';
import { decodeBytes, encodeBytes, formEncode } from './text.ts';
import type { GeneratedKind, RecipeRequest, Runnable } from './types.ts';

export interface SentWrite {
  method: string;
  /** Without its query, which can carry a session key. */
  url: string;
  /** Sent by page script rather than a form. */
  xhr?: true;
  /** Missing when no answer came: the server may have processed it. */
  status?: number;
  /** Where the answer redirected to: usually the created thing. */
  location?: string;
}

export interface ReplayResult {
  ok: boolean;
  outputs: Record<string, unknown>;
  requestsSent: number;
  writes: SentWrite[];
  finalUrl?: string;
  failedRequest?: string;
  reason?: string;
  /** What a caller should know about a result that is not wrong, such as a list cut short. */
  notes: string[];
}

export interface ReplayJar {
  header(url: string): string;
  get(name: string, url: string): string | undefined;
  store(url: string, setCookies: string[]): void;
}

export interface ReplayOptions {
  /** Parameter values, keyring ones already resolved. */
  params: Record<string, string>;
  jar: ReplayJar;
  /** Whether `request` (its id) may write to `host` (`name` or `name:port`); it may throw with a reason of its own. */
  allowHost(host: string, method: string, url: string, request: string): boolean;
  /** Reads an upload; throws for a path the caller does not allow. */
  readFile(path: string): { name: string; bytes: Uint8Array };
  fetch?: typeof fetch;
  timeoutMs?: number;
  makeValue?: (kind: GeneratedKind) => string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Fetch only the recorded page of a list. */
  firstPageOnly?: boolean;
}

const MAX_REDIRECTS = 10;
/** Headers that are about the client, not about the site: the only ones that cross to another origin. */
const NEUTRAL_HEADERS = ['accept', 'accept-language', 'content-type', 'user-agent'];
/** Failures that happen before a byte of the request leaves. */
const NEVER_LEFT = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_INVALID_ARG|CERT_|DEPTH_|SELF_SIGNED|UNABLE_TO_|ERR_TLS|ERR_INVALID)/;

/** File types by extension, for a different file than the recorded one. */
const FILE_TYPES: Record<string, string> = {
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', md: 'text/markdown', html: 'text/html', xml: 'text/xml', json: 'application/json', zip: 'application/zip',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', mp3: 'audio/mpeg', mp4: 'video/mp4',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function fileType(name: string): string {
  return FILE_TYPES[/\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}

function pathOnly(url: string): string {
  return new URL(url).pathname;
}

function withoutQuery(url: string): string {
  const u = new URL(url);
  return u.origin + u.pathname;
}

function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const cause = (err as { cause?: { code?: string; message?: string } } | null)?.cause;
  const why = cause?.code ?? cause?.message;
  return why ? `${message} (${why})` : message;
}

function multipartBody(parts: SentPart[], charset: string | undefined, opts: ReplayOptions): { body: Uint8Array; type: string } {
  const boundary = `----rastro${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const chunks: Uint8Array[] = [];
  // As browsers write names: only what would end the header or the quotes.
  const quoted = (s: string): string => s.replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/"/g, '%22');
  const text = (s: string): number => chunks.push(encodeBytes(s, charset));
  for (const part of parts) {
    const file = part.file !== undefined ? opts.readFile(part.file) : part.empty ? { name: '', bytes: new Uint8Array() } : undefined;
    const name = part.filename ?? file?.name;
    text(`--${boundary}\r\nContent-Disposition: form-data; name="${quoted(part.name)}"${file ? `; filename="${quoted(name!)}"` : ''}\r\n`);
    if (file) {
      text(`Content-Type: ${name ? fileType(name) : 'application/octet-stream'}\r\n\r\n`);
      chunks.push(file.bytes);
    } else {
      if (part.contentType) text(`Content-Type: ${part.contentType}\r\n`);
      text(`\r\n${part.value ?? ''}`);
    }
    text('\r\n');
  }
  text(`--${boundary}--\r\n`);
  const body = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  return { body, type: `multipart/form-data; boundary=${boundary}` };
}

interface Outgoing {
  id: string;
  method: string;
  url: string;
  headers: Headers;
  body?: string | Uint8Array;
}

/** A form control's line breaks travel as CRLF, whatever the caller typed. */
const crlf = (text: string): string => text.replace(/\r\n|\r|\n/g, '\r\n');

function pairsText(parts: { name: string; value: string }[], charset: string | undefined): string {
  return parts.map((p) => `${formEncode(p.name, charset)}=${formEncode(p.value, charset)}`).join('&');
}

function buildRequest(req: RecipeRequest, resolve: Resolve, page: { html: string; url: string } | undefined, opts: ReplayOptions): Outgoing {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers ?? {})) headers.set(name, fill(value, resolve));
  const out: Outgoing = { id: req.id, method: req.method, url: '', headers };

  if (req.submit) {
    if (!page) throw new Error(`the page of ${req.submit.page} was not kept`);
    const sent = submitForm(page, req.submit, req.method, resolve);
    const parts = sent.parts.map((p): SentPart => (p.value === undefined ? p : { ...p, value: crlf(p.value) }));
    out.url = sent.url;
    if (sent.multipart) {
      const { body, type } = multipartBody(parts, req.charset, opts);
      out.body = body;
      headers.set('content-type', type);
    } else {
      out.body = pairsText(parts.map((p) => ({ name: p.name, value: p.file !== undefined ? opts.readFile(p.file).name : (p.value ?? '') })), req.charset);
      headers.set('content-type', 'application/x-www-form-urlencoded');
    }
    return out;
  }

  const handedOut = /^\{\{[^{}]*\}\}$/.test(req.url);
  const url = new URL(handedOut ? fill(req.url, resolve) : fill(req.url, resolve, pathSegment));
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${url.protocol} addresses are not requested`);
  const own = (text: string): string => (req.xhr ? text : crlf(text));
  if (req.query && req.query.length > 0) {
    const query = pairsText(req.query.map((q) => ({ name: fill(q.name, resolve), value: fill(q.value, resolve) })), req.charset);
    url.search = url.search ? `${url.search}&${query}` : query;
  }
  out.url = url.href;
  if (req.form) {
    out.body = pairsText(req.form.map((f) => ({ name: fill(f.name, resolve), value: own(fill(f.value, resolve)) })), req.charset);
    if (!headers.has('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded');
  } else if (req.json !== undefined) {
    out.body = JSON.stringify(fillDeep(req.json, resolve));
  } else if (req.raw !== undefined) {
    out.body = fill(req.raw, resolve, req.escape === 'xml' ? escapeXml : undefined);
  } else if (req.file !== undefined) {
    const file = opts.readFile(fill(req.file, resolve));
    out.body = file.bytes;
    if (headers.has('content-type')) headers.set('content-type', fileType(file.name));
  } else if (req.multipart) {
    const parts = req.multipart.map((p): SentPart => (p.file !== undefined ? { ...p, file: fill(p.file, resolve) } : { ...p, name: fill(p.name, resolve), value: own(fill(p.value ?? '', resolve)) }));
    const { body, type } = multipartBody(parts, req.charset, opts);
    out.body = body;
    headers.set('content-type', type);
  }
  return out;
}

interface Answered {
  first: Response;
  last: Response;
  url: string;
  text: string;
  charset: string;
}

const statusClass = (status: number): string => `${Math.floor(status / 100)}xx`;

/** Sends one request, following redirects by hand so every hop's Set-Cookie
 * reaches the jar and every hop's host is checked. A redirect where the
 * recording had none (a login page) is an answer, not a road. */
async function send(out: Outgoing, opts: ReplayOptions, expect: string | undefined, onFirst: (first: Response) => void): Promise<Answered> {
  let { method, url, body } = out;
  const headers = new Headers(out.headers);
  let first: Response | undefined;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const cookie = opts.jar.header(url);
    if (cookie) headers.set('cookie', cookie);
    else headers.delete('cookie');
    const init: RequestInit = { method, headers, redirect: 'manual', signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000) };
    if (body !== undefined) init.body = body as BodyInit;
    const res = await (opts.fetch ?? fetch)(url, init);
    opts.jar.store(url, res.headers.getSetCookie());
    if (!first) {
      first = res;
      onFirst(res);
    }
    const location = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || location === null || (expect !== undefined && expect !== '3xx' && hop === 0)) {
      const { text, charset } = decodeBytes(new Uint8Array(await res.arrayBuffer()), res.headers.get('content-type') ?? '');
      return { first, last: res, url, text, charset };
    }
    await res.arrayBuffer().catch(() => undefined);
    const next = new URL(location, url);
    const here = new URL(url);
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && isWrite(method))) {
      method = 'GET';
      body = undefined;
      headers.delete('content-type');
    }
    // A 307 or 308 repeats the write wherever the server points: that host
    // needs the same permission the first one did.
    if (isWrite(method)) {
      if (!opts.allowHost(next.host, method, next.href, out.id)) throw new Error(`${method} ${pathOnly(url)} was redirected to ${next.hostname}, outside the allowed hosts; not followed`);
      if (here.protocol === 'https:' && next.protocol !== 'https:') throw new Error(`${method} ${pathOnly(url)} was redirected out of https; not followed`);
    }
    if (next.origin !== here.origin) for (const [name] of [...headers]) if (!NEUTRAL_HEADERS.includes(name)) headers.delete(name);
    url = next.href;
  }
  throw new Error(`too many redirects from ${pathOnly(out.url)}`);
}

export async function replay(recipe: Runnable, opts: ReplayOptions): Promise<ReplayResult> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const vars = new Map(Object.entries(opts.params));
  for (const [name, kind] of Object.entries(recipe.generate ?? {})) vars.set(name, (opts.makeValue ?? makeValue)(kind));

  const result: ReplayResult = { ok: false, outputs: {}, requestsSent: 0, writes: [], notes: [] };
  const responses: { method: string; url: string; status: number; body: string }[] = [];
  const pages = new Map<string, { html: string; url: string }>();
  const wanted = new Set(recipe.requests.flatMap((r) => (r.submit ? [r.submit.page] : [])));
  let currentUrl = '';
  // Where the last navigation or form landed: what a person would be looking
  // at, unlike the URL of a trailing script call.
  let shown: string | undefined;
  const resolve: Resolve = (name) => (name.startsWith('cookie:') ? opts.jar.get(name.slice(7), currentUrl) : vars.get(name));

  for (const req of recipe.requests) {
    let write: SentWrite | undefined;
    const label = (): string => `${req.id} ${req.method} ${write || currentUrl ? pathOnly(currentUrl) : req.url}`;
    try {
      // A cookie in the URL or a field is the one of this request's site.
      const fixed = staticUrl(req.url);
      if (fixed) currentUrl = fixed.href;
      const out = buildRequest(req, resolve, req.submit && pages.get(req.submit.page), opts);
      currentUrl = out.url;
      const requestUrl = out.url;
      const host = new URL(requestUrl).host;
      const known = fixed?.host === host || (recipe.hosts ?? []).includes(new URL(requestUrl).hostname);
      if ((isWrite(req.method) || !known) && !opts.allowHost(host, req.method, requestUrl, req.id)) throw new Error(`${label()} would go to ${host}, outside the allowed hosts; not sent`);
      if (req.waitMs) await sleep(req.waitMs);

      if (isWrite(req.method)) {
        write = { method: req.method, url: withoutQuery(requestUrl) };
        if (req.xhr) write.xhr = true;
        result.writes.push(write);
      }
      const deadline = now() + (req.poll?.forMs ?? 0);
      let got: Answered;
      let found: Map<string, string>;
      let missing: string | undefined;
      for (;;) {
        got = await send(out, opts, req.expect, (first) => {
          result.requestsSent += 1;
          if (!write) return;
          write.status = first.status;
          const location = first.headers.get('location');
          if (location !== null) write.location = new URL(location, requestUrl).href;
        });
        const { first, last, url, text } = got;
        currentUrl = url;
        if (!req.xhr) shown = url;
        const location = first.headers.get('location');
        const target = location === null ? undefined : new URL(location, requestUrl).href;
        const at = `${req.id} ${req.method} ${pathOnly(requestUrl)}`;
        if (req.expect ? statusClass(first.status) !== req.expect : first.status >= 400) {
          throw new Error(`${at} answered ${first.status}${target ? ` → ${pathOnly(target)}` : ''}${req.expect ? ` where ${req.expect} was recorded` : ''}`);
        }
        if (last !== first && (last.status < 200 || last.status >= 300)) throw new Error(`${at} ended at ${pathOnly(url)} with ${last.status}`);
        if (req.lands !== undefined && !landsOn(req.lands, url)) throw new Error(`${at} landed on ${landing(url)}, recorded ${req.lands}`);
        const problem = req.answer && answerProblem(req.answer, text);
        if (problem) throw new Error(`${at} answered ${first.status} with ${problem}`);
        const unsaid = req.says && missingText(req.says.map((t) => fill(t, resolve)), text);
        if (unsaid !== undefined) throw new Error(`${at}: the response does not say ${JSON.stringify(unsaid)}`);

        const source = { body: text, url, header: (name: string) => last.headers.get(name) ?? first.headers.get(name) ?? undefined, ...(target ? { location: target } : {}) };
        found = new Map();
        missing = undefined;
        for (const [name, rule] of Object.entries(req.extract ?? {})) {
          const value = applyRule(rule, source, resolve);
          if (value === undefined) missing ??= name;
          else found.set(name, value);
        }
        if (missing === undefined || !req.poll || now() >= deadline) break;
        await sleep(req.poll.everyMs);
      }
      if (missing !== undefined) throw new Error(`${req.id}: could not extract ${missing} from the response${req.poll ? ` in ${req.poll.forMs / 1000} s` : ''}`);
      for (const [name, value] of found) vars.set(name, value);

      let text = got.text;
      if (wanted.has(req.id)) pages.set(req.id, { html: text, url: got.url });
      if (req.paginate && !opts.firstPageOnly) {
        const p = req.paginate;
        const read = (body: string, what: string): unknown => {
          try {
            return JSON.parse(body);
          } catch {
            throw new Error(`${req.id}: ${what} is not JSON`);
          }
        };
        const root = read(text, 'the first page');
        const list = await followPages(p, got.url, root, async (url, n) => {
          const page = await send({ id: req.id, method: 'GET', url, headers: out.headers }, opts, undefined, () => {
            result.requestsSent += 1;
          });
          if (page.last.status < 200 || page.last.status >= 300) throw new Error(`${req.id}: page ${n} (${pathOnly(url)}) answered ${page.last.status}`);
          return read(page.text, `page ${n}`);
        });
        if (list.pages > 1) text = JSON.stringify(withItems(root, p.items, list.items));
        if (list.cut) result.notes.push(pageLimitNote(req.id, list));
      }
      responses.push({ method: req.method, url: requestUrl, status: got.first.status, body: text });
    } catch (err) {
      const code = (err as { cause?: { code?: string } } | null)?.cause?.code ?? '';
      if (write && write.status === undefined && NEVER_LEFT.test(code)) result.writes.pop();
      result.failedRequest = req.id;
      result.reason = write && write.status === undefined ? `${label()}: ${errorText(err)}` : errorText(err);
      if (shown ?? currentUrl) result.finalUrl = shown ?? currentUrl;
      return result;
    }
  }

  result.finalUrl = shown ?? currentUrl;
  for (const spec of recipe.outputs ?? []) {
    let value: unknown;
    let pattern = spec.request;
    try {
      pattern = fill(spec.request, resolve);
      const match = responses.filter((r) => matchesRequestPattern(pattern, r)).at(-1);
      value = match && JSON.parse(match.body);
      if (value !== undefined && spec.json !== undefined) value = selectJson(value, spec.json);
    } catch {
      value = undefined;
    }
    if (value === undefined) return { ...result, failedRequest: spec.as, reason: `capture ${spec.as}: no JSON from ${pattern} in the replay` };
    result.outputs[spec.as] = spec.fields ? project(value, spec.fields) : value;
  }
  return { ...result, ok: true };
}
