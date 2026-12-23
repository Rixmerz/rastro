// Turns the literal values of one recorded run into templates. For each value
// a request sent, in order: a parameter, something the flow's author wrote, a
// value an earlier response handed out, a cookie, a value the page makes up on
// every load, or a constant. A constant that looks like it belonged to that
// run is reported, and refused where a wrong one would hit the wrong thing.

import { quote, sanitize } from '../format/text.ts';
import { constantProblem, generatedKind, isIdName, looksLikeToken, similarNames } from './classify.ts';
import { findConversion } from './conversions.ts';
import { escapeXml } from './runtime/template.ts';
import type { ExtractRule, GeneratedKind } from './runtime/types.ts';
import { escapeRe, isPositional, jsonPaths, shownAsText, traceValue, type Anchor } from './trace.ts';
import { headerOf, type Exchange } from './traffic.ts';

/** Shorter values are only bound whole, and by the name of their field. */
const MIN_SUBSTRING = 3;
const TEMPLATE_LIKE = /\{\{\s*(?:cookie:[^}|\s]+|[A-Za-z_][A-Za-z0-9_]*)(?:\|[^}]*)?\s*\}\}/;
const WHOLE = /^\{\{[^{}]+\}\}$/;

/** Something about request `index`; only counts if that request is kept. */
export interface Issue {
  index: number;
  text: string;
  /** `row`: refused when a write depends on it, a warning for a read. */
  level: 'warning' | 'refusal' | 'row';
}

export interface BindInput {
  params: Record<string, string>;
  /** Upload parameter by the base name of the file the run attached. */
  uploads: Record<string, string>;
  cookies: { name: string; value: string }[];
  /** Values the author wrote in the flow. */
  literals: Set<string>;
  /** Texts the author named, which can tell one row from another. */
  anchors: Anchor[];
}

function identifier(key: string): string {
  const cleaned = key.replace(/[^A-Za-z0-9_]/g, '_').replace(/^([0-9])/, '_$1').replace(/^_+$/, '');
  return cleaned || 'v';
}

function decodedCookie(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

const wordy = (text: string): boolean => /^\p{L}+$/u.test(text);

export class Binder {
  readonly issues: Issue[] = [];
  readonly generate: Record<string, GeneratedKind> = {};
  /** Rules by the exchange whose response they read. */
  readonly extracts: Map<string, ExtractRule>[] = [];
  /** Hosts of addresses the site handed out whole. */
  readonly hosts = new Set<string>();

  private readonly input: BindInput;
  private readonly exchanges: Exchange[];
  private readonly params: [string, string][];
  private readonly variables = new Map<string, string>();
  private readonly usedNames: Set<string>;
  /** Values already sent as recorded: finding one in the answer to that request proves nothing. */
  private readonly constants = new Set<string>();
  private index = 0;
  /** Every value of the current request, to tell a parameter from a coincidence. */
  private fields: { name: string; value: string }[] = [];

  constructor(input: BindInput, exchanges: Exchange[]) {
    this.input = input;
    this.exchanges = exchanges;
    this.params = Object.entries(input.params).filter(([, v]) => v.length > 0);
    this.usedNames = new Set(Object.keys(input.params));
    for (let i = 0; i < exchanges.length; i++) this.extracts.push(new Map());
  }

  start(index: number, fields: { name: string; value: string }[]): void {
    this.index = index;
    this.fields = fields;
  }

  warn(text: string): void {
    this.report('warning', text);
  }

  refuse(text: string): void {
    this.report('refusal', text);
  }

  private get exchange(): Exchange {
    return this.exchanges[this.index]!;
  }

  private report(level: Issue['level'], text: string): void {
    const issue = { index: this.index, level, text: `${this.exchange.id} ${sanitize(text)}` };
    if (!this.issues.some((i) => i.text === issue.text)) this.issues.push(issue);
  }

  /** Text the site sent that reads like one of our templates would be filled
   * on replay: with a secret, or with another site's cookie. */
  private guardTemplate(value: string): void {
    const rest = this.params.reduce((t, [, v]) => t.split(v).join(''), value);
    const hit = TEMPLATE_LIKE.exec(rest);
    if (hit) this.refuse(`the site itself sends ${hit[0]}, which a replay would take for a template`);
  }

  /** Adds a rule to the response of an earlier exchange and returns the name of its value. */
  addRule(source: number, key: string, rule: ExtractRule): string {
    for (const [name, known] of this.extracts[source]!) if (JSON.stringify(known) === JSON.stringify(rule)) return name;
    const name = this.newName(key);
    this.extracts[source]!.set(name, rule);
    return name;
  }

  private newName(key: string): string {
    const base = identifier(key);
    let name = base;
    for (let n = 2; this.usedNames.has(name); n++) name = `${base}_${n}`;
    this.usedNames.add(name);
    return name;
  }

  /** The parameter this field carries, or undefined with a warning when it cannot be told. */
  private paramFor(value: string, key: string): string | undefined {
    const matching = this.params.filter(([, v]) => v === value).map(([name]) => name);
    if (matching.length === 0) return undefined;
    const byName = matching.find((name) => similarNames(name, key));
    if (byName !== undefined) return byName;
    const alike = this.fields.filter((f) => f.value === value);
    // `section=7, visible=7` with a param called section: the other one is the page's own.
    if (alike.some((f) => matching.some((name) => similarNames(name, f.name)))) return undefined;
    if (value.length < MIN_SUBSTRING && alike.length > 1) {
      this.warn(`${key}: too short to tell apart from other fields with the same value; left as recorded, bind it to {{${matching[0]!}}} by hand if it is the param`);
      return undefined;
    }
    if (matching.length > 1) this.warn(`${key}: value matches params ${matching.join(', ')}; bound to ${matching[0]!}, check it`);
    return matching[0]!;
  }

  /** Parameters inside a longer text. */
  substrings(value: string, how: { encode?: (v: string) => string; filter?: string } = {}): string {
    this.guardTemplate(value);
    let out = value;
    for (const [name, v] of [...this.params].sort((a, b) => b[1].length - a[1].length)) {
      if (v.length < MIN_SUBSTRING) continue;
      // A plain word that already travels in a field of its own is also a word of the site.
      if (wordy(v) && this.fields.some((f) => f.value === v)) continue;
      const whole = (t: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}{])${escapeRe(t)}(?![\\p{L}\\p{N}}])`, 'gu');
      const written = how.encode?.(v);
      if (written !== undefined && written !== v) out = out.replace(whole(written), () => `{{${name}${how.filter ? `|${how.filter}` : ''}}}`);
      out = out.replace(whole(v), () => (how.filter && written !== v ? `{{${name}}}` : how.filter ? `{{${name}|${how.filter}}}` : `{{${name}}}`));
    }
    return out;
  }

  /** One value of a request, `key` being the name of its field. */
  value(value: string, key: string): string {
    if (value.length === 0) return value;
    const param = this.paramFor(value, key);
    if (param !== undefined) return `{{${param}}}`;
    this.guardTemplate(value);
    const upload = this.input.uploads[value];
    if (upload !== undefined) return `{{${upload}|basename}}`;
    const literal = this.input.literals.has(value);
    const problem = constantProblem(value, key);
    if (literal) {
      if (problem) this.refuse(`${key}: ${problem}`);
      return value;
    }
    for (const [name, v] of this.params) {
      const conversion = findConversion(v, value);
      if (!conversion) continue;
      if ('filter' in conversion) return `{{${name}|${conversion.filter}}}`;
      this.refuse(`${key}: ${conversion.ambiguous}`);
      return value;
    }
    const known = this.variables.get(value);
    if (known !== undefined) return `{{${known}}}`;
    return this.traced(value, key) ?? this.structured(value) ?? this.constant(value, key, problem);
  }

  private traced(value: string, key: string): string | undefined {
    const found = this.constants.has(value) ? undefined : traceValue(value, key, this.exchanges.slice(0, this.index), this.input.anchors);
    if (found && isPositional(found)) {
      this.report('row', `${key}: read by position (${found.where}); a new or reordered row makes it another item. Name the row in the flow by a text the site shows for it`);
      if (!found.rule) return undefined;
    } else if (found?.note) {
      this.warn(`${key}: ${found.note}`);
    }
    if (found?.rule) {
      const name = this.addRule(found.source, key, found.rule);
      this.variables.set(value, name);
      return `{{${name}}}`;
    }
    if (value.length < 4) return undefined;
    const cookie = this.input.cookies.find((c) => c.value === value);
    if (cookie) return `{{cookie:${cookie.name}}}`;
    const encoded = this.input.cookies.find((c) => decodedCookie(c.value) === value);
    if (encoded) return `{{cookie:${encoded.name}|decode}}`;
    const kind = generatedKind(value, key, headerOf(this.exchange.head.responseHeaders, 'date'));
    if (!kind) return undefined;
    const name = this.newName(key);
    this.generate[name] = kind;
    this.variables.set(value, name);
    return `{{${name}}}`;
  }

  /** JSON inside a string, as some forms and services send it: a quote in a parameter must stay a quote. */
  private structured(value: string): string | undefined {
    if (!/^\s*[[{]/.test(value)) return undefined;
    try {
      JSON.parse(value);
    } catch {
      return undefined;
    }
    return this.pieces(this.substrings(value, { encode: (v) => JSON.stringify(v).slice(1, -1), filter: 'json' }));
  }

  private constant(value: string, key: string, problem: string | undefined): string {
    const bound = this.substrings(value);
    if (bound !== value) return bound;
    this.constants.add(value);
    if (problem) this.refuse(`${key}: ${problem}`);
    else if (looksLikeToken(value)) this.warn(`${key}: sends a constant that looks like a token and was not found in any earlier response`);
    else if (isIdName(key) && /^[0-9]+$/.test(value)) this.warn(`${key}: ${value} is sent as recorded on every run; nothing says where it came from`);
    else if (/^[0-9]{3,}$/.test(value) && shownAsText(value, this.exchanges.slice(0, this.index))) this.warn(`${key}: ${value} is sent as recorded on every run, though the page showed that number`);
    return bound;
  }

  /** Tokens and long ids inside a free text (XML, a JSON string). */
  private pieces(text: string): string {
    return text.split(/([^\s<>"'=&;,{}()[\]\\|]+)/).map((piece, i) => (i % 2 === 1 && (looksLikeToken(piece) || /^[0-9]{6,}$/.test(piece)) ? this.value(piece, 'token') : piece)).join('');
  }

  raw(text: string, xml: boolean): string {
    return this.pieces(xml ? this.substrings(text, { encode: escapeXml }) : this.substrings(text));
  }

  /** An id inside the name of a field (`grade[2456]`, `q8123:1_answer`) or of a JSON key. */
  name(text: string): string {
    this.guardTemplate(text);
    return text.split(/([A-Za-z0-9_-]+)/).map((piece, i) => {
      if (i % 2 === 0 || !/[0-9]{3,}/.test(piece)) return piece;
      const bound = this.value(piece, 'id');
      if (bound !== piece) return bound;
      return piece.split(/([0-9]{3,})/).map((digits, k) => {
        const inner = k % 2 === 1 && digits !== piece ? this.value(digits, 'id') : digits;
        if (k % 2 === 1 && inner === digits && !this.input.literals.has(digits)) this.warn(`field name ${quote(text)}: ${digits} is sent as recorded on every run`);
        return inner;
      }).join('');
    }).join('');
  }

  path(pathname: string): string {
    return pathname.split('/').map((segment, i, all) => {
      if (segment === '') return segment;
      const plain = decodedCookie(segment);
      const key = all[i - 1] || 'path';
      // `/note` is the site's word even when the title happens to be "note".
      const word = wordy(plain) && this.fields.filter((f) => f.value === plain).length > 1;
      const bound = word || !(/[0-9]/.test(plain) || plain.length >= 20 || this.params.some(([, v]) => v === plain)) ? this.substrings(plain) : this.value(plain, key);
      if (WHOLE.test(bound)) return bound;
      if (bound !== plain) return bound.split(/(\{\{[^{}]+\}\})/).map((t, k) => (k % 2 === 1 ? t : encodeURIComponent(t))).join('');
      if (this.input.literals.has(plain)) return segment;
      if (this.exchange.write && (/[0-9]{6,}/.test(plain) || (looksLikeToken(plain) && !/\.[a-z]{2,5}$/i.test(plain)))) {
        this.refuse(`path: ${quote(plain)} belongs to the recorded run and no earlier response gave it, so the write would go to the old one`);
      } else if (/[0-9]{3,}/.test(plain)) {
        this.warn(`path: ${quote(plain)} is sent as recorded on every run${this.exchange.write ? '; if it identifies something of that run, the write goes to the old one' : ''}`);
      }
      return segment;
    }).join('/');
  }

  json(node: unknown, key: string): unknown {
    if (typeof node === 'string') return this.value(node, key);
    if (typeof node === 'number') {
      const bound = this.value(String(node), key);
      return WHOLE.test(bound) ? `${bound.slice(0, -2)}|number}}` : node;
    }
    if (Array.isArray(node)) return node.map((v) => this.json(v, key));
    if (node !== null && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [this.name(k), this.json(v, k)]));
    return node;
  }

  /** An address the site handed out whole, such as a signed upload URL, or one the caller gave. */
  wholeUrl(href: string): string | undefined {
    const param = this.params.find(([, v]) => URL.canParse(v) && new URL(v).href === href);
    if (param) return `{{${param[0]}}}`;
    for (let source = this.index - 1; source >= 0; source--) {
      const json = this.exchanges[source]!.response.json;
      if (json === undefined || jsonPaths(json, (v) => v === href).length === 0) continue;
      const found = traceValue(href, 'url', this.exchanges.slice(source, source + 1), this.input.anchors);
      if (!found?.rule || isPositional(found)) continue;
      this.hosts.add(new URL(href).hostname);
      return `{{${this.addRule(source, 'url', found.rule)}}}`;
    }
    return undefined;
  }
}
