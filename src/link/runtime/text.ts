// Text as the web writes it: HTML entities, script escapes, page encodings.

// The named entities a server's escaping functions produce for Western text;
// the Latin-1 names are in code point order from U+00A0.
const LATIN1_ENTITIES =
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'.split(' ');
const ENTITIES = new Map<string, string>([
  ...LATIN1_ENTITIES.map((name, i): [string, string] => [name, String.fromCharCode(160 + i)]),
  ...Object.entries({
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", euro: '€', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„',
    hellip: '…', bull: '•', trade: '™', dagger: '†', permil: '‰', lsaquo: '‹', rsaquo: '›', OElig: 'Œ', oelig: 'œ', Scaron: 'Š', scaron: 'š', Yuml: 'Ÿ', fnof: 'ƒ',
    Tab: '\t', NewLine: '\n', sol: '/', plus: '+', equals: '=', num: '#', colon: ':', lowbar: '_', excl: '!', commat: '@', period: '.', comma: ',', quest: '?', percnt: '%', lpar: '(', rpar: ')',
  }),
]);

/** `Jos&eacute; &#x2B; &amp;` as a browser reads it, in one pass: `&amp;lt;` is `&lt;`. */
export function decodeEntities(text: string): string {
  return text.replace(/&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([A-Za-z][A-Za-z0-9]*));/g, (all, hex?: string, dec?: string, name?: string) => {
    if (name !== undefined) return ENTITIES.get(name) ?? all;
    const code = hex !== undefined ? parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd';
  });
}

/** `a\/b\u002Bc` as a script reads it. */
export function decodeScript(text: string): string {
  return text.replace(/\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([^ux]))/g, (_all, u?: string, x?: string, c?: string) => {
    if (c === undefined) return String.fromCharCode(parseInt((u ?? x)!, 16));
    return c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c;
  });
}

export function decodeText(text: string, kind: 'js' | 'html' | undefined): string {
  return kind === 'js' ? decodeScript(text) : kind === 'html' ? decodeEntities(text) : text;
}

/** What a person reads in a response, for the texts a flow asserts. */
export function visibleText(body: string): string {
  const text = body.replace(/<!--[^]*?(?:-->|$)/g, ' ').replace(/<(script|style|template)\b[^]*?(?:<\/\1\s*>|$)/gi, ' ').replace(/<[^<>]*>/g, ' ');
  return decodeEntities(text).replace(/\s+/g, ' ').trim();
}

export function mentions(body: string, text: string): boolean {
  const wanted = text.replace(/\s+/g, ' ').trim().toLowerCase();
  return visibleText(body).toLowerCase().includes(wanted) || body.toLowerCase().includes(JSON.stringify(text).slice(1, -1).toLowerCase());
}

/** Encoding of a response: its header, else what an HTML page says about itself, else UTF-8. */
export function charsetOf(contentType: string, head: string): string {
  const declared = /charset\s*=\s*["']?([^\s"';]+)/i.exec(contentType)?.[1];
  const meta = /html/i.test(contentType) ? /<meta[^>]+charset\s*=\s*["']?([^\s"'/>;]+)/i.exec(head)?.[1] : undefined;
  try {
    return new TextDecoder(declared ?? meta ?? 'utf-8').encoding;
  } catch {
    return 'utf-8';
  }
}

// Some versions of Node 22 read windows-1252 as Latin-1, which leaves these 32 as control characters.
const WINDOWS_1252 = '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ';

/** `bytes` as a browser reads them in `charset`, whatever the version of Node. */
export function decodeIn(bytes: Uint8Array, charset: string): string {
  const text = new TextDecoder(charset).decode(bytes);
  return charset === 'windows-1252' ? text.replace(/[\x80-\x9f]/g, (c) => WINDOWS_1252[c.charCodeAt(0) - 0x80]!) : text;
}

export function decodeBytes(bytes: Uint8Array, contentType: string): { text: string; charset: string } {
  const charset = charsetOf(contentType, String.fromCharCode(...bytes.subarray(0, 1024)));
  return { text: decodeIn(bytes, charset), charset };
}

const encoders = new Map<string, Map<string, number>>();

/** Only the encodings where every byte is one character can be written back. */
export function isSingleByte(charset: string): boolean {
  return /^(windows-|iso-8859-|koi8-|ibm866|macintosh|x-mac-)/.test(charset);
}

/** Bytes a form of a page in `charset` sends; a character the encoding lacks goes as `&#1234;`, as browsers do. */
export function encodeBytes(text: string, charset: string | undefined): Uint8Array {
  if (charset === undefined || charset === 'utf-8') return new TextEncoder().encode(text);
  if (!isSingleByte(charset)) throw new Error(`cannot write text in ${charset}`);
  let table = encoders.get(charset);
  if (!table) {
    table = new Map(Array.from({ length: 256 }, (_v, b): [string, number] => [decodeIn(Uint8Array.of(b), charset), b]));
    encoders.set(charset, table);
  }
  const out: number[] = [];
  for (const char of text) {
    const byte = table.get(char);
    if (byte !== undefined) out.push(byte);
    else out.push(...[...`&#${char.codePointAt(0)!};`].map((c) => c.charCodeAt(0)));
  }
  return Uint8Array.from(out);
}

/** One name or value of an `application/x-www-form-urlencoded` body. */
export function formEncode(text: string, charset: string | undefined): string {
  let out = '';
  for (const byte of encodeBytes(text, charset)) {
    const char = String.fromCharCode(byte);
    out += /[A-Za-z0-9*._-]/.test(char) ? char : byte === 0x20 ? '+' : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}
