// Pure HAR 1.2 serialization. No I/O: everything needed is passed in by the
// caller (the CLI/engine resolves bodies and masking before calling this).

import type { ActionRecord, RequestRecord } from '../core/types.ts';
import { isSensitiveFieldName, MASK, maskBody, maskHeaders, maskUrlSecrets } from '../security/redact.ts';

const ACTIONS_WITH_OWN_PAGE = new Set(['open', 'goto', 'back', 'forward', 'reload']);

export interface HarInput {
  /** ISO of session start, t=0. */
  startedAt: string;
  creatorVersion: string;
  requests: RequestRecord[];
  actions: ActionRecord[];
  body?: (hash: string) => { text: string; encoding?: 'base64' } | undefined;
  mask?: (headers: Record<string, string>) => Record<string, string>;
  /**
   * When true, disables the default masking applied when `mask` is omitted.
   * Ignored when `mask` is provided — that caller has already decided.
   */
  reveal?: boolean;
}

function isoAt(startedAt: string, tMs: number): string {
  return new Date(new Date(startedAt).getTime() + tMs).toISOString();
}

function toHeaderArray(headers: Record<string, string>): { name: string; value: string }[] {
  return Object.entries(headers).map(([name, value]) => ({ name, value }));
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

/** CDP says `h2`, HAR readers expect `HTTP/2`. */
const HTTP_VERSIONS: Record<string, string> = { 'http/1.0': 'HTTP/1.0', 'http/1.1': 'HTTP/1.1', h2: 'HTTP/2', h3: 'HTTP/3' };

function httpVersionOf(req: RequestRecord): string {
  // Unknown is said as unknown (traces recorded before it was kept, requests
  // without an answer): the format allows any text.
  return req.protocol === undefined ? 'unknown' : (HTTP_VERSIONS[req.protocol] ?? req.protocol);
}

function queryStringOf(url: string, reveal: boolean): { name: string; value: string }[] {
  if (!URL.canParse(url)) return [];
  return [...new URL(url).searchParams].map(([name, value]) => ({ name, value: !reveal && isSensitiveFieldName(name) ? MASK : value }));
}

/** `a=1; b=2` of an already masked Cookie header. */
function sentCookies(header: string | undefined): { name: string; value: string }[] {
  return (header ?? '').split(';').filter((c) => c.trim() !== '').map((c) => {
    const [name = '', ...value] = c.trim().split('=');
    return { name, value: value.join('=') };
  });
}

/** CDP joins several Set-Cookie headers with a newline. */
function setCookies(header: string | undefined): Record<string, unknown>[] {
  return (header ?? '').split('\n').filter((c) => c.trim() !== '').map((line) => {
    const [first = '', ...attributes] = line.split(';').map((part) => part.trim());
    const [name = '', ...value] = first.split('=');
    const cookie: Record<string, unknown> = { name, value: value.join('=') };
    for (const attribute of attributes) {
      const [key = '', ...rest] = attribute.split('=');
      const text = rest.join('=');
      switch (key.toLowerCase()) {
        case 'path': cookie['path'] = text; break;
        case 'domain': cookie['domain'] = text; break;
        case 'expires': if (!Number.isNaN(Date.parse(text))) cookie['expires'] = new Date(text).toISOString(); break;
        case 'httponly': cookie['httpOnly'] = true; break;
        case 'secure': cookie['secure'] = true; break;
        case 'samesite': cookie['sameSite'] = text; break;
        default: break;
      }
    }
    return cookie;
  });
}

function pageFor(action: ActionRecord): boolean {
  return ACTIONS_WITH_OWN_PAGE.has(action.kind) || (action.urlAfter !== undefined && action.urlAfter !== action.urlBefore);
}

function buildPages(input: HarInput): Record<string, unknown>[] {
  // A page for every action some entry points at, whether it navigated or not.
  const cited = new Set(input.requests.map((r) => r.actionId));
  return input.actions.filter((a) => pageFor(a) || cited.has(a.id)).map((action) => ({
    id: `action_${action.id}`,
    startedDateTime: isoAt(input.startedAt, action.t0),
    title: maskUrl(action.urlAfter ?? action.urlBefore, input),
    pageTimings: {},
  }));
}

function maskUrl(url: string, input: HarInput): string {
  return input.reveal === true ? url : maskUrlSecrets(url);
}

/** HAR wants these never negative; the clock of a cached answer can be. */
function span(from: number | undefined, to: number | undefined): number {
  return from === undefined || to === undefined ? 0 : Math.max(0, to - from);
}

function timingsFor(req: RequestRecord): { send: number; wait: number; receive: number } {
  const { startMs, responseMs, endMs } = req.timing;
  return { send: 0, wait: span(startMs, responseMs), receive: span(responseMs, endMs) };
}

function totalTimeFor(req: RequestRecord): number {
  const { wait, receive } = timingsFor(req);
  return wait + receive;
}

/**
 * Header masking to apply for this export. `input.mask` wins when given
 * (the caller decided, and it separately masks `.data` for the body); with
 * no `mask` and no explicit `reveal: true`, HAR output masks by default —
 * an unmasked HAR is a plaintext Authorization/Cookie dump.
 */
function resolveHeaderMask(input: HarInput): (headers: Record<string, string>) => Record<string, string> {
  if (input.mask) return input.mask;
  return (headers) => maskHeaders(headers, input.reveal === true);
}

function buildEntry(req: RequestRecord, input: HarInput): Record<string, unknown> {
  const maskHeadersFn = resolveHeaderMask(input);
  const requestHeaders = maskHeadersFn(req.requestHeaders);
  const responseHeaders = req.responseHeaders ? maskHeadersFn(req.responseHeaders) : {};

  const request: Record<string, unknown> = {
    method: req.method,
    url: maskUrl(req.url, input),
    httpVersion: httpVersionOf(req),
    headers: toHeaderArray(requestHeaders),
    queryString: queryStringOf(req.url, input.reveal === true),
    cookies: sentCookies(headerValue(requestHeaders, 'cookie')),
    headersSize: -1,
    bodySize: req.postData !== undefined ? Buffer.byteLength(req.postData) : 0,
  };
  if (req.postData !== undefined) {
    const mimeType = headerValue(requestHeaders, 'content-type') ?? 'application/octet-stream';
    const text = maskBody(req.postData, mimeType, input.reveal === true);
    request['postData'] = { mimeType, text };
  }

  const resolvedBody = req.bodyHash !== undefined ? input.body?.(req.bodyHash) : undefined;
  const content: Record<string, unknown> = {
    size: req.bodySize ?? 0,
    mimeType: req.mimeType ?? '',
  };
  if (resolvedBody) {
    if (resolvedBody.encoding) {
      content['text'] = resolvedBody.text;
      content['encoding'] = resolvedBody.encoding;
    } else {
      content['text'] = maskBody(resolvedBody.text, req.mimeType, input.reveal === true);
    }
  }

  const response: Record<string, unknown> = {
    status: req.failed !== undefined ? 0 : (req.status ?? 0),
    statusText: req.statusText ?? '',
    httpVersion: httpVersionOf(req),
    headers: toHeaderArray(responseHeaders),
    cookies: setCookies(headerValue(responseHeaders, 'set-cookie')),
    content,
    redirectURL: maskUrl(headerValue(responseHeaders, 'location') ?? '', input),
    headersSize: -1,
    bodySize: req.bodySize ?? -1,
  };

  const entry: Record<string, unknown> = {
    startedDateTime: isoAt(input.startedAt, req.t),
    time: totalTimeFor(req),
    request,
    response,
    cache: {},
    timings: timingsFor(req),
    _rastroId: req.id,
    _bucket: req.bucket,
    _initiator: req.initiator,
  };

  if (req.bodyMissing !== undefined) (content as { comment?: string }).comment = `body not stored: ${req.bodyMissing}`;
  if (req.actionId !== null && input.actions.some((a) => a.id === req.actionId)) {
    entry['pageref'] = `action_${req.actionId}`;
  }

  return entry;
}

export function toHar(input: HarInput): { log: Record<string, unknown> } {
  return {
    log: {
      version: '1.2',
      creator: { name: 'rastro', version: input.creatorVersion },
      pages: buildPages(input),
      entries: input.requests.map((req) => buildEntry(req, input)),
    },
  };
}
