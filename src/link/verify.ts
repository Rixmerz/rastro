// Checks a recipe against a browser run of the same flow: replays it with that
// run's parameters against the responses the browser got, sending nothing, and
// compares each request with the one the browser sent. A value copied from the
// recording, or read from the wrong place, shows up as soon as a second run
// uses other values. Pure: no network, no clock.

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { randomInt, randomUUID } from 'node:crypto';
import { sanitize } from '../format/text.ts';
import type { Recipe } from './recipe.ts';
import { replay } from './runtime/replay.ts';
import type { GeneratedKind } from './runtime/types.ts';
import { pathPattern } from './submission.ts';
import { escapeRe } from './trace.ts';
import { decodeIn } from './runtime/text.ts';
import { headerOf, parseBody, type Exchange, type SentBody, type Traffic } from './traffic.ts';

export interface BrowserRun {
  traffic: Traffic;
  /** Parameter values of the run, keyring ones included. */
  params: Record<string, string>;
}

/** Headers a replay does not have to repeat to the letter. */
const LOOSE_HEADERS = /^(:|sec-|accept|user-agent$|referer$|origin$|content-type$|content-length$|cookie$|host$|connection$|cache-control$|pragma$|dnt$|priority$|te$|upgrade-insecure-requests$|if-none-match$|if-modified-since$|purpose$|range$)/;

const KIND_SHAPE: Record<GeneratedKind, string> = {
  uuid: '[0-9a-fA-F-]{36}',
  iso: '[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z',
  ms: '[0-9]{13}',
  s: '[0-9]{10}',
  date: '[0-9]{4}-[0-9]{2}-[0-9]{2}',
};

/** Stand-ins for the values that are new on every run: each one may equal whatever has its shape. */
class StandIns {
  private readonly shapes = new Map<string, string>();

  generated(kind: GeneratedKind): string {
    const digits = (n: number): string => Array.from({ length: n }, (_v, i) => (i === 0 ? 9 : randomInt(10))).join('');
    const value = kind === 'ms' ? digits(13) : kind === 's' ? digits(10) : kind === 'iso' ? `${digits(4)}-01-01T00:00:00.000Z` : kind === 'date' ? `${digits(4)}-01-01` : randomUUID();
    this.shapes.set(value, KIND_SHAPE[kind]);
    return value;
  }

  cookie(values: Set<string>): string {
    const token = `cookie${randomUUID().replaceAll('-', '')}`;
    const written = [...values].flatMap((v) => {
      try {
        return [v, decodeURIComponent(v)];
      } catch {
        return [v];
      }
    });
    this.shapes.set(token, written.length > 0 ? `(?:${written.map(escapeRe).join('|')})` : '(?!)');
    return token;
  }

  same(mine: string, theirs: string): boolean {
    if (mine === theirs) return true;
    const used = [...this.shapes].filter(([token]) => mine.includes(token));
    if (used.length === 0) return false;
    return new RegExp(`^${used.reduce((pattern, [token, shape]) => pattern.replaceAll(escapeRe(token), () => shape), escapeRe(mine))}$`).test(theirs);
  }
}

/** A body as named values, so a difference can be told without printing any. */
function flatten(body: SentBody): [string, string][] {
  const leaves = (node: unknown, path: string): [string, string][] => {
    if (node !== null && typeof node === 'object' && Object.keys(node).length > 0) return Object.entries(node).flatMap(([k, v]) => leaves(v, path ? `${path}.${k}` : k));
    return [[path || 'body', typeof node === 'string' ? node : `${typeof node}:${JSON.stringify(node)}`]];
  };
  switch (body.kind) {
    case 'form':
      return body.fields.map((f) => [f.name, f.value.replace(/\r\n?/g, '\n')]);
    case 'multipart':
      return body.parts.map((p) => (p.filename === undefined ? [p.name, p.value.replace(/\r\n?/g, '\n')] : [p.name, `file ${p.filename}`]));
    case 'json':
      return leaves(body.value, '');
    case 'text':
      return [['body', body.text]];
    case 'binary':
      return [['body', 'binary']];
    case 'none':
      return [];
  }
}

interface Sent {
  method: string;
  url: URL;
  headers: Headers;
  body: RequestInit['body'];
}

function bodyOf(sent: Sent, theirs: Exchange): SentBody {
  if (sent.body === undefined || sent.body === null) return { kind: 'none' };
  const bytes = typeof sent.body === 'string' ? undefined : (sent.body as Uint8Array);
  if (bytes && theirs.body.kind === 'binary') {
    const length = Number(headerOf(theirs.head.requestHeaders, 'content-length') ?? bytes.length);
    return { kind: length === bytes.length ? 'binary' : 'none' };
  }
  const postData = bytes ? decodeIn(bytes, theirs.charset) : (sent.body as string);
  const contentType = sent.headers.get('content-type') ?? '';
  return parseBody(theirs.id, { postData, requestHeaders: { 'content-type': contentType }, resourceType: theirs.head.resourceType }, contentType, theirs.charset);
}

const withPath = (method: string, url: URL): string => `${method} ${url.pathname}`;

/** The first thing about a request that is not as the browser sent it. */
function difference(sent: Sent, theirs: Exchange, same: StandIns['same']): string | undefined {
  const what = withPath(theirs.head.method.toUpperCase(), theirs.url);
  if (!same(sent.url.origin + sent.url.pathname, theirs.url.origin + theirs.url.pathname)) return `${withPath(sent.method, sent.url)} where the browser sent ${what}`;
  const compare = (mine: [string, string][], other: [string, string][], kind: string): string | undefined => {
    const names = [...new Set([...mine, ...other].map(([name]) => name))];
    for (const name of names) {
      const a = mine.filter(([n]) => n === name || same(n, name)).map(([, v]) => v);
      const b = other.filter(([n]) => n === name).map(([, v]) => v);
      if (a.length === b.length && a.every((v, i) => same(v, b[i]!))) continue;
      if (b.length === 0 && other.some(([n]) => same(name, n))) continue;
      return `${what}: ${kind} ${name} ${a.length === 0 ? 'is not sent' : b.length === 0 ? 'was not sent by the browser' : 'has another value'}`;
    }
    return undefined;
  };
  const query = compare([...sent.url.searchParams], [...theirs.url.searchParams], 'query field');
  if (query) return query;
  const headers = (list: [string, string][]): [string, string][] => list.map(([n, v]): [string, string] => [n.toLowerCase(), v]).filter(([n]) => !LOOSE_HEADERS.test(n));
  const header = compare(headers([...sent.headers]), headers(Object.entries(theirs.head.requestHeaders)), 'header');
  if (header) return header;
  return compare(flatten(bodyOf(sent, theirs)), flatten(theirs.body), 'field');
}

function responseOf(exchange: Exchange, hop: number): Response {
  const record = exchange.hops[hop]!;
  const last = hop === exchange.hops.length - 1;
  const headers = new Headers();
  for (const [name, value] of Object.entries(record.responseHeaders ?? {})) {
    if (/^(set-cookie|content-(length|encoding|type)|transfer-encoding)$/i.test(name)) continue;
    // Several values of one header come joined by line breaks.
    for (const v of value.split('\n')) headers.append(name, v);
  }
  // The trace keeps texts as UTF-8, whatever the page was in.
  headers.set('content-type', `${record.mimeType ?? 'text/plain'}; charset=utf-8`);
  const status = record.status ?? 200;
  const body = last && ![204, 205, 304].includes(status) ? (exchange.response.text ?? '') : null;
  return new Response(body, { status, headers });
}

/** Every value a cookie had during the run. */
function cookieValues(traffic: Traffic): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (pair: string): void => {
    const eq = pair.indexOf('=');
    if (eq < 1) return;
    const name = pair.slice(0, eq).trim();
    out.set(name, (out.get(name) ?? new Set()).add(pair.slice(eq + 1).trim()));
  };
  for (const { hops } of traffic.exchanges) {
    for (const hop of hops) {
      headerOf(hop.requestHeaders, 'cookie')?.split(';').forEach(add);
      headerOf(hop.responseHeaders, 'set-cookie')?.split('\n').forEach((line) => add(line.split(';')[0]!));
    }
  }
  return out;
}

/** Why the recipe would not have sent what the browser sent in this run, or
 * undefined when it would. `cookies` are the session's, for the ones the run
 * itself does not show. */
export async function recipeDifference(recipe: Recipe, run: BrowserRun, cookies: { name: string; value: string }[]): Promise<string | undefined> {
  const { exchanges, unsupported } = run.traffic;
  const standIns = new StandIns();
  const same = standIns.same.bind(standIns);
  const known = cookieValues(run.traffic);
  for (const { name, value } of cookies) known.set(name, (known.get(name) ?? new Set()).add(value));

  const used = new Set<Exchange>();
  let current: { exchange: Exchange; hop: number } | undefined;
  let found: string | undefined;

  const pick = (method: string, url: URL): Exchange | undefined => {
    const open = exchanges.filter((e) => !used.has(e) && e.head.method.toUpperCase() === method);
    const at = (e: Exchange): string => e.url.origin + e.url.pathname;
    const here = url.origin + url.pathname;
    return open.find((e) => same(url.href, e.url.href)) ?? open.find((e) => same(here, at(e))) ?? open.find((e) => pathPattern(at(e)) === pathPattern(here)) ?? open.find((e) => e.write);
  };

  const fakeFetch = (input: Parameters<typeof fetch>[0], init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input as string);
    const next = current?.exchange.hops[current.hop + 1];
    if (current && next && next.url.replace(/#.*$/, '') === url.href.replace(/#.*$/, '')) {
      current = { exchange: current.exchange, hop: current.hop + 1 };
      return Promise.resolve(responseOf(current.exchange, current.hop));
    }
    const sent: Sent = { method: init.method!, url, headers: init.headers as Headers, body: init.body };
    const exchange = pick(sent.method, url);
    if (!exchange) {
      // Asking once more is what a poll does.
      if (sent.method === 'GET' && current && current.exchange.url.href === url.href) return Promise.resolve(responseOf(current.exchange, 0));
      found ??= `${withPath(sent.method, url)}, which the browser did not send`;
      return Promise.reject(new Error('no such request in the run'));
    }
    used.add(exchange);
    current = { exchange, hop: 0 };
    found ??= difference(sent, exchange, same);
    return Promise.resolve(responseOf(exchange, 0));
  };

  let clock = 0;
  const tokens = new Map<string, string>();
  const done = await replay(recipe, {
    params: run.params,
    jar: {
      header: () => '',
      store: () => undefined,
      get: (name) => {
        const values = known.get(name);
        if (!values) return undefined;
        if (!tokens.has(name)) tokens.set(name, standIns.cookie(values));
        return tokens.get(name);
      },
    },
    allowHost: () => true,
    readFile: (path) => {
      try {
        return { name: basename(path), bytes: readFileSync(path) };
      } catch {
        return { name: basename(path), bytes: new Uint8Array() };
      }
    },
    fetch: fakeFetch,
    makeValue: (kind) => standIns.generated(kind),
    sleep: () => Promise.resolve(),
    now: () => (clock += 1000),
    firstPageOnly: true,
  });
  if (found) return sanitize(found);
  if (!done.ok) return sanitize(done.reason ?? 'the recipe stops');

  const ignored = new Set(recipe.ignored ?? []);
  const others = [...exchanges.filter((e) => e.write && !used.has(e)).map((e) => ({ method: e.head.method.toUpperCase(), url: e.url.href })), ...unsupported];
  for (const { method, url } of others) {
    const pathname = pathPattern(new URL(url).pathname);
    if (!ignored.has(`${method} ${pathname}`)) return sanitize(`the browser also sent ${method} ${pathname}, which the recipe does not`);
  }
  return undefined;
}
