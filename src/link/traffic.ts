// The recorded run as the compiler reads it: one exchange per request the page
// made (its redirects folded in), with the body parsed into fields.

import type { RequestRecord } from '../core/types.ts';
import { charsetOf } from './runtime/text.ts';
import { isWrite } from './runtime/template.ts';
import type { Field } from './runtime/types.ts';

/** The run cannot be repeated faithfully over HTTP; the message says why. */
export class NotLinkable extends Error {}

export interface MultipartPart {
  name: string;
  filename?: string;
  contentType?: string;
  value: string;
}

export type SentBody =
  | { kind: 'none' }
  | { kind: 'form'; fields: Field[] }
  | { kind: 'multipart'; parts: MultipartPart[] }
  | { kind: 'json'; value: unknown }
  | { kind: 'text'; text: string }
  | { kind: 'binary' };

export interface Exchange {
  /** Recipe request id: `q1`, `q2`... in the order the page sent them. */
  id: string;
  head: RequestRecord;
  /** The final hop. */
  last: RequestRecord;
  hops: RequestRecord[];
  write: boolean;
  /** A navigation or a form, not a script call. */
  document: boolean;
  url: URL;
  contentType: string;
  body: SentBody;
  /** Encoding of the page a form was on. */
  charset: string;
  response: {
    url: string;
    /** Absolute, the way the runner sees it, so a rule built here matches there. */
    location?: string;
    text: string | null;
    json: unknown;
    headers: Record<string, string>;
    html: boolean;
    charset: string;
  };
}

const KEPT_TYPES = new Set(['document', 'xhr', 'fetch']);
const TEXT_MIME = /html|json|text|javascript|xml/i;

export function headerOf(headers: Record<string, string> | undefined, name: string): string | undefined {
  const key = Object.keys(headers ?? {}).find((k) => k.toLowerCase() === name);
  return key === undefined ? undefined : headers![key];
}

export function parseMultipart(body: string, boundary: string): MultipartPart[] {
  const parts: MultipartPart[] = [];
  const unquote = (s: string): string => s.replace(/%22/g, '"').replace(/%0D/g, '\r').replace(/%0A/g, '\n');
  for (const segment of body.split(`--${boundary}`).slice(1)) {
    if (segment.startsWith('--')) break;
    const text = segment.replace(/^\r?\n/, '');
    const split = text.search(/\r?\n\r?\n/);
    if (split < 0) continue;
    const head = text.slice(0, split);
    const content = text.slice(split).replace(/^\r?\n\r?\n/, '').replace(/\r?\n$/, '');
    const disposition = /content-disposition:([^\r\n]*)/i.exec(head)?.[1] ?? '';
    const name = /\bname="([^"]*)"/i.exec(disposition)?.[1];
    if (name === undefined) continue;
    const part: MultipartPart = { name: unquote(name), value: content };
    const filename = /\bfilename="([^"]*)"/i.exec(disposition)?.[1];
    if (filename !== undefined) part.filename = unquote(filename);
    const type = /content-type:\s*([^\r\n]*)/i.exec(head)?.[1];
    if (type) part.contentType = type.trim();
    parts.push(part);
  }
  return parts;
}

/** Form fields of a body or query sent by a page in `charset`. */
export function parsePairs(text: string, charset: string): Field[] {
  if (charset === 'utf-8') return [...new URLSearchParams(text)].map(([name, value]) => ({ name, value }));
  const decoder = new TextDecoder(charset);
  const decode = (s: string): string => {
    const bytes: number[] = [];
    for (const m of s.replace(/\+/g, ' ').matchAll(/%([0-9A-Fa-f]{2})|([^])/g)) bytes.push(m[1] !== undefined ? parseInt(m[1], 16) : m[2]!.charCodeAt(0) & 0xff);
    return decoder.decode(Uint8Array.from(bytes));
  };
  return text.split('&').filter(Boolean).map((pair) => {
    const eq = pair.indexOf('=');
    return { name: decode(eq < 0 ? pair : pair.slice(0, eq)), value: eq < 0 ? '' : decode(pair.slice(eq + 1)) };
  });
}

export function parseBody(id: string, head: Pick<RequestRecord, 'postData' | 'requestHeaders' | 'resourceType'>, contentType: string, charset: string): SentBody {
  const data = head.postData;
  const multipart = /multipart\/form-data/i.test(contentType);
  if (data === undefined || data === '') {
    if (multipart) throw new NotLinkable(`${id}: the browser did not expose the upload body, so it cannot be replayed`);
    // Content that has a length but that the trace could not hold: a file or a stream.
    return Number(headerOf(head.requestHeaders, 'content-length') ?? 0) > 0 ? { kind: 'binary' } : { kind: 'none' };
  }
  if (/application\/x-www-form-urlencoded/i.test(contentType)) {
    if (head.resourceType !== 'document') return { kind: 'form', fields: parsePairs(data, 'utf-8') };
    // Line breaks as a person typed them: the replay writes them as a form does.
    return { kind: 'form', fields: parsePairs(data, charset).map(({ name, value }) => ({ name, value: value.replace(/\r\n/g, '\n') })) };
  }
  if (multipart) {
    const boundary = /boundary=("?)([^";]+)\1/i.exec(contentType)?.[2];
    if (!boundary) throw new NotLinkable(`${id}: multipart body without a boundary`);
    const parts = parseMultipart(data, boundary);
    if (head.resourceType === 'document') for (const p of parts) if (p.filename === undefined) p.value = p.value.replace(/\r\n/g, '\n');
    return { kind: 'multipart', parts };
  }
  // Length bytes and checksums do not follow a parameter, and the trace holds the body as text.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000e-\u001f\ufffd]/.test(data)) return { kind: 'binary' };
  // JSON sent as text/plain is still JSON: filled in as raw text, a quote in a
  // parameter would break it or add keys.
  try {
    const value: unknown = JSON.parse(data);
    if (/json/i.test(contentType) || (value !== null && typeof value === 'object')) return { kind: 'json', value };
  } catch {
    // not JSON, whatever it says it is.
  }
  return { kind: 'text', text: data };
}

const seqOf = (id: string): number => Number(id.replace(/^\D+/, '')) || 0;

export interface Traffic {
  exchanges: Exchange[];
  /** Writes that left the page by a way a recipe has no words for: `POST /beacon (ping)`. */
  unsupported: { method: string; url: string; how: string }[];
}

export function readTraffic(requests: RequestRecord[], bodyOf: (r: RequestRecord) => string | null): Traffic {
  const sorted = [...requests].sort((a, b) => seqOf(a.id) - seqOf(b.id));
  const byId = new Map(sorted.map((r) => [r.id, r]));
  const chains = new Map<string, RequestRecord[]>();
  for (const r of sorted) {
    let root = r;
    while (root.redirectedFrom !== undefined && byId.has(root.redirectedFrom)) root = byId.get(root.redirectedFrom)!;
    chains.set(root.id, [...(chains.get(root.id) ?? []), r]);
  }

  const traffic: Traffic = { exchanges: [], unsupported: [] };
  let pageCharset = 'utf-8';
  for (const hops of chains.values()) {
    const head = hops[0]!;
    const last = hops.at(-1)!;
    const write = isWrite(head.method);
    if (head.bucket === 'background' && !write) continue;
    // The guard stopped it: it never left.
    if (/BLOCKED_BY_CLIENT/i.test(head.failed ?? '') && head.status === undefined) continue;
    const failed = head.failed !== undefined || last.failed !== undefined;
    // A form that answers with a file "fails" as a navigation, and still was answered.
    const answered = !failed || (write && head.status !== undefined);
    if (!KEPT_TYPES.has(head.resourceType) || !answered) {
      if (write) traffic.unsupported.push({ method: head.method.toUpperCase(), url: head.url, how: failed ? 'no answer' : head.resourceType });
      continue;
    }

    const id = `q${traffic.exchanges.length + 1}`;
    const contentType = headerOf(head.requestHeaders, 'content-type') ?? '';
    const body = parseBody(id, head, contentType, pageCharset);
    const mime = headerOf(last.responseHeaders, 'content-type') ?? last.mimeType ?? '';
    const stored = bodyOf(last);
    const text = stored !== null && TEXT_MIME.test(last.mimeType ?? '') ? stored : null;
    let json: unknown;
    if (text !== null && /json/i.test(last.mimeType ?? '')) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    const location = headerOf(head.responseHeaders, 'location');
    const html = text !== null && /html/i.test(last.mimeType ?? '');
    const exchange: Exchange = {
      id,
      head,
      last,
      hops,
      write,
      document: head.resourceType === 'document',
      url: new URL(head.url),
      contentType,
      body,
      charset: pageCharset,
      response: {
        url: last.url,
        ...(location === undefined ? {} : { location: new URL(location, head.url).href }),
        text,
        json,
        headers: last.responseHeaders ?? {},
        html,
        charset: html ? charsetOf(/html/i.test(mime) ? mime : 'text/html', text.slice(0, 1024)) : 'utf-8',
      },
    };
    traffic.exchanges.push(exchange);
    if (exchange.document && html) pageCharset = exchange.response.charset;
  }
  return traffic;
}
