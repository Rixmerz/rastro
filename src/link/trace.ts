// Finds where a value the browser sent came from: a rule that reads it out of
// an earlier response of the run. A rule built here is always checked against
// the recorded response first, and never means "whatever was third": a row of
// a list is found by something the flow's author named, or not at all.

import { matchingRows, rowsSaying } from './runtime/extract.ts';
import { inputValues } from './runtime/forms.ts';
import { decodeEntities, decodeScript, visibleText } from './runtime/text.ts';
import type { ExtractRule } from './runtime/types.ts';
import { selectJson } from '../flow/json-path.ts';
import { isIdName, looksDynamic, plainName, similarNames } from './classify.ts';
import type { Exchange } from './traffic.ts';

/** Shorter values repeat by chance everywhere. */
const MIN_TRACE = 4;

/** A text the caller or the flow's author chose, and how a recipe writes it. */
export interface Anchor {
  text: string;
  template: string;
}

export interface Traced {
  /** Index of the exchange whose response holds the value. */
  source: number;
  rule: ExtractRule;
  /** Something to tell the author about the choice. */
  note?: string;
}

/** The value is there, but only as "one of several alike". */
export interface Positional {
  source: number;
  where: string;
  rule?: ExtractRule;
}

export function isPositional(t: Traced | Positional): t is Positional {
  return 'where' in t;
}

export function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

const scalarText = (v: unknown): string | undefined => (typeof v === 'string' || typeof v === 'number' ? String(v) : undefined);

/** Every path where `test` holds, not only the first. */
export function jsonPaths(root: unknown, test: (value: string) => boolean, path = ''): string[] {
  const leaf = scalarText(root);
  if (leaf !== undefined) return path && test(leaf) ? [path] : [];
  if (Array.isArray(root)) return root.flatMap((v, i) => jsonPaths(v, test, `${path}[${i}]`));
  if (root === null || typeof root !== 'object') return [];
  return Object.entries(root).flatMap(([k, v]) => (/^[A-Za-z_$][\w$-]*$/.test(k) ? jsonPaths(v, test, path ? `${path}.${k}` : k) : []));
}

/** The row's own fields that hold a text the author named: `{ title: '{{title}}' }`. */
function rowCondition(list: unknown[], row: unknown, anchors: Anchor[]): Record<string, string> | undefined {
  for (const anchor of anchors) {
    for (const path of jsonPaths(row, (v) => v === anchor.text)) {
      if (!path.includes('[') && matchingRows(list, { [path]: anchor.text }).length === 1) return { [path]: anchor.template };
    }
  }
  return undefined;
}

/** A path with an index becomes "the row where…", or stays positional. */
function rowRule(json: unknown, path: string, anchors: Anchor[]): ExtractRule | undefined {
  const m = /^(.*)\[(\d+)\](?:\.(.+))?$/.exec(path);
  if (!m) return { json: path };
  const [, listPath = '', index = '0', leaf = ''] = m;
  // A list inside a list would still depend on the outer position.
  if (listPath.includes('[')) return undefined;
  const list = (listPath === '' ? json : selectJson(json, listPath)) as unknown[];
  if (list.length === 1) return { list: listPath, where: {}, json: leaf };
  const where = rowCondition(list, list[Number(index)], anchors);
  return where && { list: listPath, where, json: leaf };
}

function traceJson(json: unknown, value: string, key: string, anchors: Anchor[]): { rule: ExtractRule; note?: string } | { where: string; rule: ExtractRule } | undefined {
  const paths = jsonPaths(json, (v) => v === value);
  if (paths.length === 0) return undefined;
  const leafOf = (p: string): string => p.split('.').at(-1)!.replace(/\[\d+\]$/, '');
  const candidates = paths.map((path) => {
    const rule = rowRule(json, path, anchors);
    const full = plainName(path.replace(/\[\d+\]/g, '')).endsWith(plainName(key));
    return { path, rule, named: full || similarNames(leafOf(path), key), score: (full ? 0 : similarNames(leafOf(path), key) ? 1 : 2) + (rule === undefined ? 6 : path.includes('[') ? 3 : 0) };
  }).sort((a, b) => a.score - b.score);
  const best = candidates[0]!;
  if (!best.rule) return { where: best.path, rule: { json: best.path } };
  if (!best.named && candidates.length > 1) return { rule: best.rule, note: `the value appears at ${paths.slice(0, 4).join(', ')} of an earlier response; reading ${best.path}` };
  return { rule: best.rule };
}

/** Values the first group of `pattern` takes over the whole text. */
function captures(text: string, pattern: string): Set<string> {
  return new Set([...text.matchAll(new RegExp(pattern, 'g'))].map((m) => m[1]!));
}

/**
 * A regex whose first group captures `value` and nothing else in `text`, with
 * as little left context as tells it apart. Patterns must mean the same to
 * JavaScript and Python: `[0-9]`, no lone halves of an emoji.
 */
export function buildRegex(text: string, value: string, avoid: string[] = []): { pattern: string } | { several: true } | undefined {
  let several = false;
  for (let at = text.indexOf(value), tries = 0; at >= 0 && tries < 20; at = text.indexOf(value, at + 1), tries++) {
    // Up to whatever closed the value in the page, not a class guessed from one
    // sample: the next token can carry a character this one did not.
    const end = text[at + value.length];
    const numeric = /^[0-9]+$/.test(value);
    // A number inside a longer one, or in the middle of a sentence, is another number.
    if (numeric && (/[0-9]/.test(end ?? '') || /[0-9]/.test(text[at - 1] ?? ''))) continue;
    if (numeric && value.length < 8 && /[\s>]/.test(text[at - 1] ?? ' ')) continue;
    const cls = numeric ? '[0-9]+' : end !== undefined && !value.includes(end) && !/[A-Za-z0-9\ud800-\udfff]/.test(end) ? `[^${end === '\n' ? '' : escapeRe(end)}\\n]+` : '[^"\'&<>\\s]+';
    if (!new RegExp(`^${cls}$`).test(value)) continue;
    for (const size of [12, 24, 48, 96]) {
      const left = text.slice(Math.max(0, at - size), at).replace(/^[\udc00-\udfff]/, '');
      // Text of this run, or of the row before, would tie the rule to this very page.
      const crosses = /<\/(tr|li|article|option|form)\b/gi;
      const usable = left.slice([...left.matchAll(crosses)].at(-1)?.index ?? 0);
      if (avoid.some((a) => a.length >= 3 && usable.includes(a))) break;
      const pattern = `${usable ? escapeRe(usable) : '^'}(${cls})`;
      const found = captures(text, pattern);
      if (found.size === 1 && found.has(value)) return { pattern };
      if (found.size > 1) several = true;
      if (usable.length < left.length) break;
    }
  }
  return several ? { several: true } : undefined;
}

/** The value as an inline script or an attribute wrote it: `a\/b`, `a\u002Fb`, `a&#x2F;b`. */
function escapedForm(text: string, value: string): { written: string; decode: 'js' | 'html' } | undefined {
  if (/^[\w.-]*$/.test(value) || !text.includes(/^[\w.-]*/.exec(value)![0])) return undefined;
  const pattern = [...value].map((c) => {
    if (/[\w.-]/.test(c)) return escapeRe(c);
    const hex = c.codePointAt(0)!.toString(16);
    const anyCase = [...hex].map((h) => (/[a-f]/.test(h) ? `[${h}${h.toUpperCase()}]` : h)).join('');
    const named = { '&': '&amp;', '"': '&quot;', "'": '&apos;', '<': '&lt;', '>': '&gt;' }[c];
    return `(?:${escapeRe(c)}|\\\\${escapeRe(c)}|\\\\u0*${anyCase}|\\\\x0*${anyCase}|&#[xX]0*${anyCase};|&#0*${c.codePointAt(0)};${named ? `|${named}` : ''})`;
  }).join('');
  const written = new RegExp(pattern).exec(text)?.[0];
  if (written === undefined || written === value) return undefined;
  if (decodeScript(written) === value) return { written, decode: 'js' };
  return decodeEntities(written) === value ? { written, decode: 'html' } : undefined;
}

/** Reads `value` from the one row of a page that says what an anchor says. */
function rowRegex(html: string, value: string, anchors: Anchor[]): ExtractRule | undefined {
  for (const anchor of anchors) {
    if (anchor.text.length < 2) continue;
    const rows = rowsSaying(html, anchor.text);
    const row = rows.length === 1 && rows[0]!.includes(value) ? rows[0]! : undefined;
    const built = row === undefined ? undefined : buildRegex(row, value, anchors.map((a) => a.text));
    if (built && 'pattern' in built) return { regex: built.pattern, from: 'body', near: anchor.template };
  }
  return undefined;
}

function traceText(text: string, value: string, anchors: Anchor[], decode?: 'js' | 'html'): { rule: ExtractRule } | { several: true } | undefined {
  const built = buildRegex(text, value, anchors.map((a) => a.text));
  if (!built) return undefined;
  if ('pattern' in built) return { rule: { regex: built.pattern, from: 'body', ...(decode ? { decode } : {}) } };
  const rule = rowRegex(text, value, anchors);
  return rule ? { rule: decode && 'regex' in rule ? { ...rule, decode } : rule } : { several: true };
}

const URL_NAME = /^(location|content-type|date|content-length|set-cookie|expires|last-modified|cache-control)$/i;

/**
 * Where `value` came from, looking at the most recent response first.
 * A plain word ("XMLHttpRequest", "template_1") shows up in some earlier
 * script or page too, but it is a constant, not something the server handed
 * out: only dynamic-looking values are traced, plus a value sitting in an
 * `<input>` named like the field (Moodle's sesskey has no digit).
 */
export function traceValue(value: string, key: string, sources: Exchange[], anchors: Anchor[]): Traced | Positional | undefined {
  let positional: Positional | undefined;
  for (let source = sources.length - 1; source >= 0; source--) {
    const { response } = sources[source]!;
    if (value.length < MIN_TRACE) {
      // `noteId: 42` next to `{ "id": 42 }` is no coincidence; `3` in a page is.
      if (!isIdName(key) || response.json === undefined || !/^[0-9]+$/.test(value)) continue;
      const hit = traceJson(response.json, value, key, anchors);
      if (hit && 'where' in hit) positional ??= { source, ...hit };
      else if (hit && jsonPaths(response.json, (v) => v === value).some((p) => similarNames(p.split('.').at(-1)!, key))) return { source, ...hit };
      continue;
    }
    if (!looksDynamic(value)) {
      if (response.html && inputValues(response.text!, key)[0] === value) return { source, rule: { input: key } };
      continue;
    }
    if (response.json !== undefined) {
      const hit = traceJson(response.json, value, key, anchors);
      if (hit && !('where' in hit)) return { source, ...hit };
      if (hit) positional ??= { source, ...hit };
    }
    if (response.html) {
      const named = [key, ...inputNames(response.text!, value)].find((name) => {
        const all = new Set(inputValues(response.text!, name));
        return all.size === 1 && all.has(value);
      });
      if (named !== undefined) return { source, rule: { input: named } };
    }
    if (response.location?.includes(value)) {
      const built = buildRegex(response.location, value);
      if (built && 'pattern' in built) return { source, rule: { regex: built.pattern, from: 'location' } };
    }
    const url = new URL(response.url);
    for (const [name, v] of url.searchParams) if (v === value && url.searchParams.getAll(name).length === 1) return { source, rule: { query: name } };
    if (response.url.includes(value)) {
      const built = buildRegex(response.url, value);
      if (built && 'pattern' in built) return { source, rule: { regex: built.pattern, from: 'url' } };
    }
    const header = Object.entries(response.headers).find(([name, v]) => v === value && !URL_NAME.test(name));
    if (header) return { source, rule: { header: header[0].toLowerCase() } };
    if (response.text !== null && response.json === undefined) {
      const hit = traceText(response.text, value, anchors) ?? traceEscaped(response.text, value, anchors);
      if (hit && 'rule' in hit) return { source, rule: hit.rule };
      if (hit) positional ??= { source, where: 'one of several alike in the page' };
    }
  }
  return positional;
}

function traceEscaped(text: string, value: string, anchors: Anchor[]): ReturnType<typeof traceText> {
  const escaped = escapedForm(text, value);
  return escaped && traceText(text, escaped.written, anchors, escaped.decode);
}

function inputNames(html: string, value: string): string[] {
  const names = html.match(/<input\b[^>]*>/gi) ?? [];
  return names.flatMap((tag) => (tag.includes(value.slice(0, 4)) ? (/\bname\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1] ?? []) : []));
}

/** Whether a page or an answer shows the value as text: a number a person reads, not one the site hands to the next request. */
export function shownAsText(value: string, sources: Exchange[]): boolean {
  return sources.some((s) => s.response.html && new RegExp(`(^|[^0-9.,])${escapeRe(value)}([^0-9]|$)`).test(visibleText(s.response.text!)));
}
