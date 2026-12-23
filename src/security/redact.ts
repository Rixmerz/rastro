// Masks secrets in headers, cookies and request bodies before they reach any
// command output or the trace, per the "Secret masking" write-safety spec.

export const MASK = '•••';

/** Exact-token matches: the whole token must equal one of these. */
const SENSITIVE_TOKENS = new Set([
  'pass',
  'pwd',
  'pin',
  'otp',
  'cvv',
  'cvc',
  'card',
  'secret',
  'token',
  'apikey',
  'passcode',
  'ssn',
  'clave',
  'codigo',
]);

/**
 * Substring matches against the whole field name. Kept separate from
 * SENSITIVE_TOKENS because these are safe as substrings (e.g. "session" in
 * "sessionId"), whereas the short tokens above ("pin", "card"...) would
 * produce false positives as substrings ("spinner", "cardigan").
 */
const SENSITIVE_SUBSTRINGS = [
  'password',
  'passwd',
  'secret',
  'token',
  'apikey',
  'api_key',
  'creditcard',
  'cardnumber',
  'authorization',
  'session',
  'contrasena',
  'senha',
];

/** Strips combining diacritical marks so `contraseña`/`código` match their ASCII forms. */
function stripDiacritics(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

function tokenize(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((token) => token.toLowerCase());
}

/**
 * Sensitive when any camelCase/separator token exactly matches a short
 * credential word, or the field name (in any of its separator forms)
 * contains one of the longer substrings.
 *
 * Deliberate false positive, documented in a test: `tokenizer_version`
 * matches the "token" substring rule. The spec lists "token" as a substring
 * to catch, and over-masking a version field is a cheaper mistake than
 * under-masking a real token.
 */
export function isSensitiveFieldName(name: string): boolean {
  const plain = stripDiacritics(name);
  const tokens = tokenize(plain);
  if (tokens.some((token) => SENSITIVE_TOKENS.has(token))) {
    return true;
  }
  const haystacks = [plain.toLowerCase(), tokens.join(''), tokens.join('_')];
  return SENSITIVE_SUBSTRINGS.some((needle) => haystacks.some((h) => h.includes(needle)));
}

function maskAuthorizationValue(value: string): string {
  const match = /^(\S+)\s+(.+)$/.exec(value);
  return match ? `${match[1]} ${MASK}` : MASK;
}

export function maskCookieHeader(value: string, reveal: boolean): string {
  if (reveal) return value;
  return value
    .split(';')
    .map((part) => {
      const idx = part.indexOf('=');
      if (idx === -1) return part.trim();
      return `${part.slice(0, idx).trim()}=${MASK}`;
    })
    .join('; ');
}

export function maskSetCookie(value: string, reveal: boolean): string {
  if (reveal) return value;
  // CDP joins several Set-Cookie headers with a newline: one mask per line.
  if (value.includes('\n')) return value.split('\n').map((line) => maskSetCookie(line, false)).join('\n');
  const [first = '', ...rest] = value.split(';');
  const idx = first.indexOf('=');
  const maskedFirst = idx === -1 ? first : `${first.slice(0, idx).trim()}=${MASK}`;
  return [maskedFirst, ...rest].join(';');
}

export function maskHeaders(
  headers: Record<string, string>,
  reveal: boolean,
): Record<string, string> {
  if (reveal) return { ...headers };
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === 'cookie') {
      out[name] = maskCookieHeader(value, false);
    } else if (lower === 'set-cookie') {
      out[name] = maskSetCookie(value, false);
    } else if (lower === 'authorization' || lower === 'proxy-authorization') {
      out[name] = maskAuthorizationValue(value);
    } else if (isSensitiveFieldName(name)) {
      out[name] = MASK;
    } else {
      out[name] = value;
    }
  }
  return out;
}

/** Every leaf under a sensitive key: `tokens: ["…"]`, `token: { raw: "…" }`. */
function maskLeaves(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(maskLeaves);
  if (node !== null && typeof node === 'object') {
    return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, maskLeaves(v)]));
  }
  return typeof node === 'string' || typeof node === 'number' ? MASK : node;
}

function maskJsonNode(node: unknown): unknown {
  if (typeof node === 'string') return looksLikeJsonObjectOrArray(node) ? maskJsonBody(node) : maskText(node);
  if (Array.isArray(node)) return node.map(maskJsonNode);
  if (node !== null && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (isSensitiveFieldName(key)) {
        out[key] = maskLeaves(value);
      } else {
        out[key] = maskJsonNode(value);
      }
    }
    return out;
  }
  return node;
}

function maskJsonBody(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === 'object') {
      return JSON.stringify(maskJsonNode(parsed));
    }
    return body;
  } catch {
    return body;
  }
}

function looksLikeJsonObjectOrArray(body: string): boolean {
  const trimmed = body.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === 'object';
  } catch {
    return false;
  }
}

function looksLikeFormUrlEncoded(body: string): boolean {
  return /^[^\s=&]+=[^\s&]*(&[^\s=&]+=[^\s&]*)*$/.test(body);
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function maskFormUrlEncoded(body: string): string {
  return body
    .split('&')
    .map((pair) => {
      const idx = pair.indexOf('=');
      if (idx === -1) return pair;
      const key = safeDecodeURIComponent(pair.slice(0, idx));
      return isSensitiveFieldName(key) ? `${pair.slice(0, idx)}=${MASK}` : pair;
    })
    .join('&');
}

function maskMultipart(body: string, contentType: string): string {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary) return body;
  const delimiter = `--${boundary}`;
  const segments = body.split(delimiter);
  const masked = segments.map((segment) => {
    const nameMatch = /name="([^"]*)"/i.exec(segment);
    const partName = nameMatch?.[1];
    if (partName === undefined || !isSensitiveFieldName(partName)) return segment;
    const blank = /\r?\n\r?\n/.exec(segment);
    if (!blank) return segment;
    const headerEnd = blank.index + blank[0].length;
    const headers = segment.slice(0, headerEnd);
    const rest = segment.slice(headerEnd);
    const trailing = /\r?\n$/.exec(rest)?.[0] ?? '';
    return `${headers}${MASK}${trailing}`;
  });
  return masked.join(delimiter);
}

export function maskBody(
  body: string,
  contentType: string | undefined,
  reveal: boolean,
): string {
  if (reveal) return body;
  const ct = (contentType ?? '').toLowerCase();

  if (ct.includes('multipart/form-data')) return maskMultipart(body, contentType ?? '');
  if (ct.includes('x-www-form-urlencoded')) return maskFormUrlEncoded(body);

  // `fetch` labels a string body text/plain, JSON or not: look at the body.
  if (looksLikeJsonObjectOrArray(body)) return maskJsonBody(body);
  if (looksLikeFormUrlEncoded(body)) return maskFormUrlEncoded(body);
  const lines = body.split('\n');
  if (lines.length > 1 && lines.every((l) => l.trim() === '' || looksLikeJsonObjectOrArray(l))) {
    return lines.map((l) => (l.trim() === '' ? l : maskJsonBody(l))).join('\n');
  }
  return maskText(body);
}

const URL_SECRET_KEY = /^(?:code|state|sig|signature|jwt|auth|key|x-amz-(?:signature|credential|security-token))$/i;

const URL_PAIR = /([?&#])([^=&#\s"'<>]{1,64})=([^&#\s"'<>)\]»]+)/g;

function isUrlSecretKey(key: string): boolean {
  const name = safeDecodeURIComponent(key);
  return isSensitiveFieldName(name) || URL_SECRET_KEY.test(name);
}

/** Masks credential-looking query and fragment values in any URL inside `text`. */
export function maskUrlSecrets(text: string): string {
  // http://user:password@host
  const bare = text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"'<>]*):[^\s/@"'<>]+@/gi, `$1:${MASK}@`);
  return bare.replace(URL_PAIR, (all, sep: string, key: string) => (isUrlSecretKey(key) ? `${sep}${key}=${MASK}` : all));
}

/** A JWT is a credential wherever it shows up. */
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;
const SCHEME = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/-]{8,}=*)/g;
/** `password: "…"`, `"token":"…"`, `\"token\":\"…\"`: JSON, GraphQL arguments, logged objects. */
const QUOTE_OPENS = /(?<![\w-])([A-Za-z_][\w-]{0,63})(?:\\*["'])?\s*[:=]\s*(\\*["'])/g;

function maskQuoted(text: string): string {
  let out = '';
  let done = 0;
  for (const m of text.matchAll(QUOTE_OPENS)) {
    const start = m.index + m[0].length;
    if (m.index < done || !isSensitiveFieldName(m[1]!)) continue;
    // The same quote closes it, one behind more backslashes is part of the value.
    let end = text.indexOf(m[2]!, start);
    while (end > start && text[end - 1] === '\\') end = text.indexOf(m[2]!, end + 1);
    const value = end === -1 ? '' : text.slice(start, end);
    if (value === '' || value.includes('\n') || value.includes(MASK) || /^(?:\{\{|secret:)/.test(value)) continue;
    out += text.slice(done, start) + MASK;
    done = end;
  }
  return out + text.slice(done);
}

/** `token=abc123`, `tok abc123`: a value counts only when it has the look of one. */
const LOOSE = /\b(tok|token|secret|jwt|api[-_ ]?key|password|passwd|passcode|contrase[nñ]a)(\s*[:=]\s*|\s+)([A-Za-z0-9._~+/-]{8,}=*)/gi;

function looksGenerated(value: string): boolean {
  return /\d/.test(value) && /[A-Za-z]/.test(value);
}

/**
 * Credentials in text with no structure to go by: a console line, an error, a
 * GraphQL query. References (`secret:name`, `{{param}}`) and what is already
 * masked stay readable.
 */
export function maskText(text: string): string {
  const known = maskUrlSecrets(text)
    .replace(JWT, MASK)
    .replace(SCHEME, (all, scheme: string, value: string) => (looksGenerated(value) ? `${scheme} ${MASK}` : all));
  return maskQuoted(known).replace(LOOSE, (all, name: string, sep: string, value: string) => (looksGenerated(value) ? `${name}${sep}${MASK}` : all));
}

/**
 * Masks every string of a value, whatever its shape: the one way data leaves
 * the daemon, a flow or a recipe. String by string, because masking the JSON
 * text breaks it when a secret is a number. A number is masked only when it is
 * the secret, not when it contains it. `keys` masks property names as well,
 * for data a page made up; Rastro's own field names never hold a secret.
 * `object` gets each object first, to mask by field; `numbers: false` leaves
 * them alone, for records whose times and sizes would read as a short PIN.
 */
export function maskDeep<T>(value: T, mask: (text: string) => string, opts: { keys?: boolean; numbers?: boolean; object?: (node: Record<string, unknown>) => Record<string, unknown> } = {}): T {
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return mask(node);
    if (typeof node === 'number' && opts.numbers !== false) return mask(String(node)) === MASK ? MASK : node;
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === 'object') {
      return Object.fromEntries(Object.entries(opts.object?.(node as Record<string, unknown>) ?? node).map(([k, v]) => [opts.keys ? mask(k) : k, walk(v)]));
    }
    return node;
  };
  return walk(value) as T;
}

/** Long enough, and random enough, to look for it everywhere: masking every
 * `dark` of a page because a cookie says `theme=dark` would ruin the trace. */
function standsAlone(value: string): boolean {
  return value.length >= 20 || (value.length >= 8 && looksGenerated(value));
}

function sensitiveLeaves(node: unknown, sensitive: boolean, found: (value: string) => void): void {
  if (typeof node === 'string') {
    if (sensitive) found(node);
    else if (looksLikeJsonObjectOrArray(node)) sensitiveLeaves(JSON.parse(node), false, found);
  } else if (Array.isArray(node)) for (const v of node) sensitiveLeaves(v, sensitive, found);
  else if (node !== null && typeof node === 'object') for (const [k, v] of Object.entries(node)) sensitiveLeaves(v, sensitive || isSensitiveFieldName(k), found);
}

/** The cookies, tokens and keys some traffic carries, to be masked wherever else they turn up. */
export function credentialsIn(traffic: { headers: Record<string, string>[]; texts: string[]; urls?: string[] }): Set<string> {
  const out = new Set<string>();
  const found = (value: string): void => {
    for (const v of [value.trim(), safeDecodeURIComponent(value.trim())]) if (standsAlone(v)) out.add(v);
  };
  const pair = (text: string): void => {
    const idx = text.indexOf('=');
    if (idx !== -1) found(text.slice(idx + 1).replace(/^\s*"|"\s*$/g, ''));
  };
  for (const headers of traffic.headers) {
    for (const [name, value] of Object.entries(headers)) {
      const lower = name.toLowerCase();
      if (lower === 'cookie') value.split(';').forEach(pair);
      else if (lower === 'set-cookie') value.split('\n').forEach((line) => pair(line.split(';')[0]!));
      else if (lower === 'authorization' || lower === 'proxy-authorization') found(value.replace(/^\S+\s+/, ''));
      else if (isSensitiveFieldName(name)) found(value);
    }
  }
  for (const url of [...(traffic.urls ?? []), ...traffic.headers.flatMap((h) => Object.values(h))]) {
    for (const [, , key, value] of url.matchAll(URL_PAIR)) if (isUrlSecretKey(key!)) found(value!);
  }
  for (const text of traffic.texts) {
    if (looksLikeJsonObjectOrArray(text)) sensitiveLeaves(JSON.parse(text), false, found);
    else if (looksLikeFormUrlEncoded(text)) for (const part of text.split('&')) if (isSensitiveFieldName(safeDecodeURIComponent(part.split('=')[0]!))) pair(part);
  }
  return out;
}

/**
 * Values seen in password fields or passed via --secret, kept in memory only
 * so they can be scrubbed from any output that happens to echo them back
 * outside the structured masking above (e.g. a page title that leaked one).
 */
export class SecretRegistry {
  readonly #values = new Set<string>();
  /** Longest first, so a secret inside another does not leave its rest behind. Rebuilt after an `add`. */
  #forms: (string | RegExp)[] | undefined;

  // ponytail: values under 3 chars are ignored so common short page text
  // ("ok", "no") doesn't get mass-redacted; short secrets aren't realistic.
  add(value: string): void {
    if (value.length < 3) return;
    this.#values.add(value);
    this.#forms = undefined;
  }

  has(value: string): boolean {
    return this.#values.has(value);
  }

  get size(): number {
    return this.#values.size;
  }

  mask(text: string): string {
    if (!text || this.#values.size === 0) return text;
    this.#forms ??= [...this.#values].sort((a, b) => b.length - a.length).flatMap((v) => [...encodedForms(v), ...respaced(v)]);
    return this.#forms.reduce<string>((acc, form) => acc.replaceAll(form, MASK), text);
  }
}

/** A secret of several lines (a private key) comes back from a page with its
 * whitespace changed: match it whatever the spacing. */
function respaced(value: string): RegExp[] {
  const words = value.trim().split(/\s+/);
  if (words.length < 2 || value.length < 8) return [];
  return [new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(?:\\s|\\\\[nrt])+'), 'g')];
}

/** The shapes a value takes on its way through a request, a log or a file. */
function encodedForms(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1);
  const form = new URLSearchParams({ v: value }).toString().slice(2);
  const forms = [
    value,
    encodeURIComponent(value),
    encodeURIComponent(value).replaceAll('%20', '+'),
    form,
    JSON.stringify(json).slice(1, -1),
    json,
    value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  ];
  if (value.length >= 6) forms.push(Buffer.from(value).toString('base64').replace(/=+$/, ''));
  return [...new Set(forms)].sort((a, b) => b.length - a.length);
}
