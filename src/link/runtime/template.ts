// `{{...}}` templates: one pass, so a value that itself looks like a template
// is sent as it is, never filled.

import { randomUUID } from 'node:crypto';
import type { GeneratedKind } from './types.ts';

// {{name}}, {{cookie:NAME}}, and either with filters: {{total|cents|number}}.
const TEMPLATE = /\{\{\s*(cookie:[^}|\s]+|[A-Za-z_][A-Za-z0-9_]*)((?:\|[a-z]+(?::[^}|]+)?)*)\s*\}\}/g;

export type Resolve = (name: string) => string | undefined;

/** Names a text refers to, cookies as `cookie:NAME`. */
export function templateNames(text: string): string[] {
  return [...text.matchAll(TEMPLATE)].map((m) => m[1]!);
}

/** How a site writes a value the caller gives in a neutral form. */
function applyFilter(value: string, filter: string, name: string): string {
  if (filter === 'number') return value;
  if (filter === 'decode') {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  if (filter === 'json') return JSON.stringify(value).slice(1, -1);
  if (filter === 'basename') return value.split('/').at(-1)!;
  if (filter === 'uri') return encodeURIComponent(value);
  if (filter === 'comma') return value.replace('.', ',');
  if (filter === 'cents') {
    const m = /^([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(value);
    if (!m) throw new Error(`${name} must be an amount with at most two decimals, got ${JSON.stringify(value)}`);
    return String(Number(m[1]! + (m[2] ?? '').padEnd(2, '0')));
  }
  if (filter.startsWith('date:')) {
    const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(value);
    if (!m) throw new Error(`${name} must be a date like 2026-01-31, got ${JSON.stringify(value)}`);
    const parts: Record<string, string> = { YYYY: m[1]!, MM: m[2]!, DD: m[3]!, M: String(Number(m[2])), D: String(Number(m[3])) };
    return filter.slice(5).replace(/YYYY|MM|DD|M|D/g, (p) => parts[p]!);
  }
  throw new Error(`unknown filter ${filter}`);
}

/** Fills every `{{...}}`; an unknown name is an error, never an empty string.
 * `encode` applies to each inserted value (a URL path needs it). */
export function fill(template: string, resolve: Resolve, encode: (v: string) => string = (v) => v): string {
  return template.replace(TEMPLATE, (_all, name: string, filters: string) => {
    let value = resolve(name);
    if (value === undefined) throw new Error(`no value for {{${name}}}`);
    for (const filter of filters.split('|').filter(Boolean)) value = applyFilter(value, filter, name);
    return encode(value);
  });
}

/** Like `fill` over a JSON value; a string that is exactly one template ending
 * in `|number` becomes a number, so a bound numeric field keeps its type. */
export function fillDeep(value: unknown, resolve: Resolve): unknown {
  if (typeof value === 'string') {
    if (!/^\{\{[^{}]*\|number\s*\}\}$/.test(value)) return fill(value, resolve);
    const text = fill(value, resolve);
    const number = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(text) ? Number(text) : NaN;
    if (!Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number))) {
      throw new Error(`${templateNames(value)[0] ?? value} must be a number, got ${JSON.stringify(text)}`);
    }
    return number;
  }
  if (Array.isArray(value)) return value.map((v) => fillDeep(v, resolve));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [fill(k, resolve), fillDeep(v, resolve)]));
  }
  return value;
}

/** A path segment a URL parser would swallow turns `DELETE /files/x` into `DELETE /`. */
export function pathSegment(value: string): string {
  if (value === '' || value === '.' || value === '..') throw new Error(`${JSON.stringify(value)} cannot be part of a path`);
  return encodeURIComponent(value);
}

export function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** A value the page makes up on every load, made up again. */
export function makeValue(kind: GeneratedKind, now = new Date()): string {
  if (kind === 'uuid') return randomUUID();
  if (kind === 'iso') return now.toISOString();
  if (kind === 'ms') return String(now.getTime());
  if (kind === 's') return String(Math.floor(now.getTime() / 1000));
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
}

/** Anything but GET/HEAD/OPTIONS counts as a write: conservative on purpose. */
export function isWrite(method: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
}

/** A template URL with its holes filled by a letter, to read its host; none when the site hands out the whole address. */
export function staticUrl(url: string): URL | undefined {
  const text = url.replace(/\{\{[^}]*\}\}/g, 'x');
  return URL.canParse(text) ? new URL(text) : undefined;
}
