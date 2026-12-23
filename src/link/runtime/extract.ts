// Reads the values of a run out of a response, by the rules the compiler wrote.

import { selectJson } from '../../flow/json-path.ts';
import { inputValues, optionValue } from './forms.ts';
import { fill, type Resolve } from './template.ts';
import { decodeText, visibleText } from './text.ts';
import type { ExtractRule } from './types.ts';

export interface RuleSource {
  body: string;
  url: string;
  /** Absolute target of the first hop's redirect. */
  location?: string;
  header(name: string): string | undefined;
}

function scalar(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

function parsed(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** Rows of a list whose fields equal every condition. */
export function matchingRows(list: unknown, where: Record<string, string>): unknown[] {
  if (!Array.isArray(list)) return [];
  return list.filter((row) => Object.entries(where).every(([path, want]) => scalar(selectJson(row, path)) === want));
}

/** HTML of the table rows, list items and articles whose text holds `text`. */
export function rowsSaying(html: string, text: string): string[] {
  const wanted = text.replace(/\s+/g, ' ').trim().toLowerCase();
  const rows = html.match(/<(tr|li|article)\b[^]*?<\/\1\s*>/gi) ?? [];
  return rows.filter((row) => visibleText(row).toLowerCase().includes(wanted));
}

export function applyRule(rule: ExtractRule, from: RuleSource, resolve: Resolve): string | undefined {
  if ('list' in rule) {
    const where = Object.fromEntries(Object.entries(rule.where).map(([path, template]) => [path, fill(template, resolve)]));
    const rows = matchingRows(selectJson(parsed(from.body), rule.list), where);
    return rows.length === 1 ? scalar(selectJson(rows[0], rule.json)) : undefined;
  }
  if ('json' in rule) return scalar(selectJson(parsed(from.body), rule.json));
  if ('input' in rule) return inputValues(from.body, rule.input)[0];
  if ('select' in rule) return optionValue(from.body, rule.select, fill(rule.option, resolve));
  if ('query' in rule) return new URL(from.url).searchParams.get(rule.query) ?? undefined;
  if ('header' in rule) return from.header(rule.header);
  const text = rule.from === 'body' ? from.body : rule.from === 'url' ? from.url : (from.location ?? '');
  const pattern = new RegExp(rule.regex);
  const scopes = rule.near === undefined ? [text] : rowsSaying(text, fill(rule.near, resolve)).filter((row) => pattern.test(row));
  const raw = scopes.length === 1 ? pattern.exec(scopes[0]!)?.[1] : undefined;
  return raw === undefined ? undefined : decodeText(raw, rule.decode);
}
