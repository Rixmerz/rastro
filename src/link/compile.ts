// Compiles the requests a flow's run caused into an HTTP recipe. Pure: the
// caller hands in the run's requests, a way to read their response bodies,
// the parameter values the run used and the session's cookies, and gets a
// recipe back or a `NotLinkable` saying why not.
//
// The steps, each in its own module:
//   traffic.ts      the recorded requests as exchanges, bodies parsed
//   submission.ts   a form submission as "this form, these fields, this button"
//   bind.ts         every other value: parameter, traced, cookie, generated or constant
//   trace.ts        where a value came from
//   prune.ts        which requests the replay needs
//   credentials.ts  nothing secret in the result
// What none of them can prove is settled by verify.ts, which compares the
// recipe with what the browser sends in other runs.

import { basename } from 'node:path';
import type { RequestRecord } from '../core/types.ts';
import { answerOf, landsPattern } from './answer.ts';
import { Binder } from './bind.ts';
import { assertNoCredentials } from './credentials.ts';
import { describePagination, detectPagination } from './paginate.ts';
import { matchesExchange, namesIn, pruneRequests } from './prune.ts';
import type { Recipe, RecipeOutput, RecipePart, RecipeRequest } from './recipe.ts';
import { isSingleByte, mentions } from './runtime/text.ts';
import { describeSubmission, pathPattern, type SubmissionInput } from './submission.ts';
import type { Anchor } from './trace.ts';
import { NotLinkable, readTraffic, type Exchange, type Traffic } from './traffic.ts';

export { NotLinkable, parseMultipart } from './traffic.ts';
export { assertNoCredentials } from './credentials.ts';

export interface CompileInput {
  flow: string;
  flowHash: string;
  /** Every request attributed to the run's actions, any order. */
  requests: RequestRecord[];
  /** Response body as text, or null when not captured or not text. */
  body(request: RequestRecord): string | null;
  /** Every parameter value the run used, keyring ones included. */
  params: Record<string, string>;
  /** Parameters a caller supplies: the recipe's `params`. */
  callerParams: string[];
  /** Names of parameters whose value is a secret. */
  secretParams: string[];
  /** Upload parameter by the base name of the file the run attached. */
  uploads: Record<string, string>;
  /** Content of an attached file, to recognise a request that is just the file. */
  uploadContent?(param: string): Buffer | undefined;
  /** Session cookies when the run ended. */
  cookies: { name: string; value: string }[];
  /** True when `text` contains a value the daemon knows to be secret. */
  containsSecret(text: string): boolean;
  /** Texts the author wrote in the flow without a parameter: values, addresses, names of targets. */
  literals?: string[];
  /** Addresses the flow opens, parameters filled in. */
  visited?: string[];
  /** The flow's `expect.requests` patterns: the writes its author said matter. */
  expected?: string[];
  /** The flow's `capture` steps: the responses the recipe must keep and read. */
  captures?: (RecipeOutput & { pages?: number })[];
  /** Texts the flow asserts or waits for. */
  says?: string[];
  /** Fixed waits of the flow: session time each began and how long it was. */
  waits?: { t: number; ms: number }[];
  /** Writes the trace knows of that are not requests of the table (a websocket, one only the guard saw). */
  otherWrites?: Traffic['unsupported'];
  /** The flow reads page text, which has no HTTP equivalent. */
  readsPage?: boolean;
}

/** The connection's and the browser's own business, or written by the engine itself. */
const SKIPPED_HEADERS = new Set([
  'accept-encoding', 'accept-language', 'cache-control', 'pragma', 'dnt', 'connection', 'upgrade-insecure-requests', 'priority', 'te', 'if-none-match', 'if-modified-since', 'purpose', 'range',
  'cookie', 'content-length', 'host',
]);
const TEXT_HEADERS = new Set(['accept', 'content-type', 'origin', 'user-agent']);
const SCHEME = /^(Bearer|Token|Basic|JWT|Digest|ApiKey|SSWS)\s+(.+)$/i;

function leavesOf(node: unknown, key = 'json'): { name: string; value: string }[] {
  if (typeof node === 'string' || typeof node === 'number') return [{ name: key, value: String(node) }];
  if (Array.isArray(node)) return node.flatMap((v) => leavesOf(v, key));
  return node !== null && typeof node === 'object' ? Object.entries(node).flatMap(([k, v]) => leavesOf(v, k)) : [];
}

function fieldsOf({ url, body }: Exchange): { name: string; value: string }[] {
  const segments = url.pathname.split('/');
  const fields = [...url.searchParams].map(([name, value]) => ({ name, value }));
  segments.forEach((value, i) => value !== '' && fields.push({ name: segments[i - 1] || 'path', value }));
  if (body.kind === 'form') fields.push(...body.fields);
  if (body.kind === 'json') fields.push(...leavesOf(body.value));
  if (body.kind === 'multipart') fields.push(...body.parts.filter((p) => p.filename === undefined));
  return fields;
}

function bindHeaders(exchange: Exchange, binder: Binder): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawName, value] of Object.entries(exchange.head.requestHeaders)) {
    const name = rawName.toLowerCase();
    if (name.startsWith(':') || name.startsWith('sec-') || SKIPPED_HEADERS.has(name)) continue;
    // The engine writes these from the body it builds.
    if (name === 'content-type' && (exchange.body.kind === 'multipart' || exchange.body.kind === 'none')) continue;
    if (name === 'referer') {
      out[name] = binder.substrings(value.replace(/[?#].*$/, ''), { encode: encodeURIComponent, filter: 'uri' });
    } else if (TEXT_HEADERS.has(name)) {
      out[name] = binder.substrings(value);
    } else {
      const [, scheme, token = value] = SCHEME.exec(value) ?? [];
      const bound = binder.value(token, scheme ? 'token' : name);
      if ((name === 'authorization' || scheme) && !/^\{\{[^{}]+\}\}$/.test(bound)) throw new NotLinkable(`${exchange.id}: sends an ${name === 'authorization' ? 'Authorization' : name} header that no earlier response produced`);
      out[name] = scheme ? `${scheme} ${bound}` : bound;
    }
  }
  return out;
}

function bindMultipart(exchange: Exchange, binder: Binder, uploads: Record<string, string>): RecipePart[] {
  if (exchange.body.kind !== 'multipart') return [];
  return exchange.body.parts.map((p): RecipePart => {
    if (p.filename === undefined) return { name: binder.name(p.name), value: binder.value(p.value, p.name) };
    if (p.filename === '' && p.value === '') return { name: p.name, filename: '', value: '' };
    const param = uploads[p.filename];
    if (!param) throw new NotLinkable(`${exchange.id}: uploads a file (${p.name}) that is not one of the flow's upload params`);
    return { name: p.name, file: `{{${param}}}`, ...(p.contentType ? { contentType: p.contentType } : {}) };
  });
}

/** The upload param whose file is the whole body of a request. */
function wholeFile(exchange: Exchange, input: CompileInput): string | undefined {
  const { body, head } = exchange;
  if (body.kind !== 'text' && body.kind !== 'binary' && body.kind !== 'json') return undefined;
  for (const param of new Set(Object.values(input.uploads))) {
    const content = input.uploadContent?.(param);
    if (!content || content.length === 0) continue;
    if (sameContent(head, content)) return param;
  }
  return undefined;
}

/** Whether a request's body is this file. The trace holds bodies as text, and
 * Chromium turns bytes that are not text into their Latin-1 characters or
 * leaves them out, depending on how the page sent them. */
function sameContent(head: RequestRecord, content: Buffer): boolean {
  const length = headerLength(head);
  if (length !== undefined && Number(length) !== content.length) return false;
  if (head.postData === undefined) return length !== undefined;
  const text = content.toString('utf8');
  return [text, text.replaceAll('\ufffd', ''), content.toString('latin1')].includes(head.postData);
}

function headerLength(head: RequestRecord): string | undefined {
  return Object.entries(head.requestHeaders).find(([k]) => k.toLowerCase() === 'content-length')?.[1];
}

function compileRequest(exchange: Exchange, index: number, exchanges: Exchange[], binder: Binder, input: CompileInput, forms: SubmissionInput): RecipeRequest {
  const { id, head, url, body } = exchange;
  binder.start(index, fieldsOf(exchange));
  const request: RecipeRequest = { id, method: head.method.toUpperCase(), url: '' };

  const submit = describeSubmission(exchanges, index, binder, forms);
  const file = submit ? undefined : wholeFile(exchange, input);
  const whole = submit ? undefined : binder.wholeUrl(url.href);
  if (submit) {
    request.url = url.origin + pathPattern(url.pathname, forms.literals);
    request.submit = submit;
  } else if (whole !== undefined) {
    request.url = whole;
  } else {
    request.url = url.origin + binder.path(url.pathname);
    const query = [...url.searchParams].map(([name, value]) => ({ name: binder.name(name), value: binder.value(value, name) }));
    if (query.length > 0) request.query = query;
  }

  const headers = bindHeaders(exchange, binder);
  if (submit) delete headers['content-type'];
  if (Object.keys(headers).length > 0) request.headers = headers;

  if (file !== undefined) {
    request.file = `{{${file}}}`;
  } else if (!submit) {
    if (body.kind === 'form') request.form = body.fields.map(({ name, value }) => ({ name: binder.name(name), value: binder.value(value, name) }));
    else if (body.kind === 'json') request.json = binder.json(body.value, 'json');
    else if (body.kind === 'multipart') request.multipart = bindMultipart(exchange, binder, input.uploads);
    else if (body.kind === 'binary') binder.refuse(`sends a binary body (${exchange.contentType || 'no content type'}), which a recipe cannot fill in`);
    else if (body.kind === 'text') {
      const xml = /xml/i.test(exchange.contentType);
      request.raw = binder.raw(body.text, xml);
      if (xml) request.escape = 'xml';
    }
  }
  if (exchange.document && exchange.write && exchange.charset !== 'utf-8') {
    if (isSingleByte(exchange.charset)) request.charset = exchange.charset;
    else binder.refuse(`comes from a page in ${exchange.charset}, which a recipe cannot write`);
  }

  if (head.status !== undefined) request.expect = `${Math.floor(head.status / 100)}xx`;
  if (!exchange.document) request.xhr = true;
  const lands = landsPattern(exchange, input.params);
  if (lands !== undefined) request.lands = lands;
  const answer = answerOf(exchange);
  if (answer) request.answer = answer;
  return request;
}

/** A read the page repeated until the job was done: the replay asks again too. */
function pollOf(index: number, exchanges: Exchange[]): RecipeRequest['poll'] {
  const last = exchanges[index]!;
  if (last.write || last.document) return undefined;
  const same = exchanges.slice(0, index + 1).filter((e) => e.head.method === last.head.method && e.url.href === last.url.href && !e.document);
  if (same.length < 2) return undefined;
  const took = last.head.t - same[0]!.head.t;
  const every = Math.round(took / (same.length - 1));
  return { everyMs: Math.min(5000, Math.max(500, every)), forMs: Math.min(600_000, Math.max(30_000, took * 5)) };
}

/** Texts the flow checks: the last response that says each one must say it again. */
function addTexts(says: string[], kept: number[], exchanges: Exchange[], requests: RecipeRequest[], binder: Binder, warnings: string[]): void {
  for (const text of new Set(says)) {
    const index = kept.findLast((i) => exchanges[i]!.response.text !== null && mentions(exchanges[i]!.response.text!, text));
    if (index === undefined) {
      warnings.push('the flow checks a text that no response holds: the page writes it, so a replay cannot check it');
      continue;
    }
    binder.start(index, []);
    (requests[index]!.says ??= []).push(binder.substrings(text));
  }
}

export function compileRecipe(input: CompileInput): Recipe {
  if (input.readsPage) throw new NotLinkable('the flow reads page text (a read step), which needs a page; keep it in the browser or capture the response instead');
  const traffic = readTraffic(input.requests, input.body);
  traffic.unsupported.push(...(input.otherWrites ?? []));
  const { exchanges } = traffic;
  if (exchanges.length === 0) throw new NotLinkable('the run caused no document, xhr or fetch request');

  const authored = input.literals ?? [];
  const addresses = (texts: string[]): Set<string> => new Set(texts.flatMap((l) => (/^https?:/i.test(l) && URL.canParse(l) ? [new URL(l).href] : [])));
  const written = addresses(authored);
  const visited = new Set([...written, ...addresses(input.visited ?? [])]);
  const literals = new Set([...authored, ...[...written].flatMap((href) => [...new URL(href).pathname.split('/').filter(Boolean), ...new URL(href).searchParams.values()])]);
  for (const value of Object.values(input.params)) literals.delete(value);
  const params: Anchor[] = Object.entries(input.params).filter(([, v]) => v.length > 1).map(([name, text]) => ({ text, template: `{{${name}}}` }));
  const anchors = [...params, ...authored.filter((text) => text.length > 1 && !text.includes('{{') && !/^https?:/i.test(text)).map((text) => ({ text, template: text }))];

  const forms: SubmissionInput = { params: input.params, uploads: input.uploads, literals, anchors };
  const binder = new Binder({ params: input.params, uploads: input.uploads, cookies: input.cookies, literals, anchors }, exchanges);
  const requests = exchanges.map((e, i) => compileRequest(e, i, exchanges, binder, input, forms));

  // A capture names a response the replay must fetch again, read or write.
  const captures = input.captures ?? [];
  const captured = captures.map((c) => c.request.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (m, n: string) => input.params[n] ?? m));
  captured.forEach((pattern, k) => {
    if (!exchanges.some((e) => matchesExchange(pattern, e))) throw new NotLinkable(`capture ${captures[k]!.as}: no request of the run matched ${pattern}`);
  });

  const { kept, ignored, warnings } = pruneRequests({ requests, extracts: binder.extracts, traffic, expected: input.expected ?? [], captured, visited });
  const order = [...kept].sort((a, b) => a - b);
  addTexts(input.says ?? [], order, exchanges, requests, binder, warnings);

  const used = new Set(order.flatMap((i) => namesIn({ ...requests[i]!, extract: undefined })));
  // From the last request back: a rule can need a value that only it uses.
  for (const i of order.toReversed()) {
    const extract = [...binder.extracts[i]!].filter(([name]) => used.has(name));
    if (extract.length === 0) continue;
    requests[i]!.extract = Object.fromEntries(extract);
    for (const name of namesIn(extract)) used.add(name);
    const poll = pollOf(i, exchanges);
    if (poll) requests[i]!.poll = poll;
  }
  for (const { t, ms } of input.waits ?? []) {
    const next = order.find((i) => exchanges[i]!.head.t >= t + ms);
    if (next !== undefined) requests[next]!.waitMs = (requests[next]!.waitMs ?? 0) + ms;
  }

  captures.forEach(({ as, pages }, k) => {
    if (pages === undefined || pages < 2) return;
    const index = order.findLast((i) => matchesExchange(captured[k]!, exchanges[i]!))!;
    const paginate = requests[index]!.method === 'GET' ? detectPagination(exchanges[index]!.url.href, exchanges[index]!.response.json) : undefined;
    if (!paginate) throw new NotLinkable(`capture ${as} asks for ${pages} pages, and nothing in the response says how to ask for the next one`);
    requests[index]!.paginate = { ...paginate, maxPages: pages };
    warnings.push(`${requests[index]!.id}: ${describePagination(paginate)}, up to ${pages} pages`);
  });

  const lastWrite = order.findLast((i) => exchanges[i]!.write) ?? -1;
  const issues = binder.issues.filter((i) => kept.has(i.index));
  const refusal = issues.find((i) => i.level === 'refusal' || (i.level === 'row' && i.index <= lastWrite));
  if (refusal) throw new NotLinkable(refusal.text);

  const recipe: Recipe = { flow: input.flow, flowHash: input.flowHash, params: input.callerParams, requests: order.map((i) => requests[i]!) };
  const hosts = [...binder.hosts].filter(() => recipe.requests.some((r) => /^\{\{[^{}]+\}\}$/.test(r.url)));
  if (hosts.length > 0) recipe.hosts = hosts;
  const made = Object.entries(binder.generate).filter(([name]) => used.has(name));
  if (made.length > 0) recipe.generate = Object.fromEntries(made);
  if (captures.length > 0) recipe.outputs = captures.map(({ pages: _pages, ...output }) => output);
  if (ignored.length > 0) recipe.ignored = ignored;

  assertParamsUsed(recipe, input);
  const all = [...issues.map((i) => i.text), ...warnings];
  if (all.length > 0) recipe.warnings = all;
  assertNoCredentials(recipe, input);
  return recipe;
}

/** A parameter the replay would ignore makes every run do the recorded thing. */
function assertParamsUsed(recipe: Recipe, input: CompileInput): void {
  const used = new Set(namesIn(recipe.requests, recipe.outputs));
  const loose = input.callerParams.filter((n) => (input.params[n] ?? '') !== '' && !used.has(n));
  if (loose.length > 0) {
    const values = loose.map((n) => (input.secretParams.includes(n) ? '***' : JSON.stringify(input.params[n])));
    throw new NotLinkable(`param ${loose.join(', ')} (${values.join(', ')}) does not appear in any request: the replay would ignore it`);
  }
  for (const param of new Set(Object.values(input.uploads))) {
    const sent = recipe.requests.some((r) => [r.file, ...(r.multipart ?? []).map((p) => p.file), ...(r.submit?.set ?? []).map((p) => p.file)].includes(`{{${param}}}`));
    if (!sent) throw new NotLinkable(`the file of param ${param} (${JSON.stringify(basename(input.params[param] ?? ''))}) leaves in a way a recipe cannot repeat`);
  }
}
