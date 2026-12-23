// Questions about the recorded traffic: which request matches this address,
// method or status, and which one carried this text. Pure; bodies are read
// (already masked) through a callback, and only for requests that pass the
// cheaper filters.

import type { RequestRecord } from '../core/types.ts';
import { RastroError } from '../core/types.ts';
import { shortUrl } from '../format/output.ts';
import { plural, quote, sanitize } from '../format/text.ts';

export interface TrafficFilter {
  /** Part of the address, any letter case; `*` stands for anything. */
  url?: string;
  method?: string;
  /** `404`, `4xx`, `failed` or `pending`. */
  status?: string;
  /** Text in the address, in what was sent or in what was answered. */
  find?: string;
}

export interface TrafficMatch {
  request: RequestRecord;
  /** Where `find` was, with the text around it. */
  where?: 'url' | 'sent' | 'answer';
  snippet?: string;
}

const CONTEXT = 50;

function urlTest(pattern: string): (url: string) => boolean {
  const parts = pattern.toLowerCase().split('*');
  return (url) => {
    let at = 0;
    const text = url.toLowerCase();
    for (const part of parts) {
      const found = text.indexOf(part, at);
      if (found === -1) return false;
      at = found + part.length;
    }
    return true;
  };
}

function statusTest(status: string): (r: RequestRecord) => boolean {
  const text = status.toLowerCase();
  if (text === 'failed') return (r) => r.failed !== undefined;
  if (text === 'pending') return (r) => r.failed === undefined && r.status === undefined;
  if (/^[1-5]xx$/.test(text)) return (r) => r.failed === undefined && Math.floor((r.status ?? 0) / 100) === Number(text[0]);
  if (/^[1-5]\d\d$/.test(text)) return (r) => r.status === Number(text);
  throw new RastroError(`cannot read the status "${sanitize(status, 20)}"`, 'use a number (404), a class (5xx), failed or pending');
}

/** The ways the same text is written inside JSON. */
function spellings(text: string): string[] {
  const json = JSON.stringify(text).slice(1, -1);
  const ascii = json.replace(/[^ -~]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return [...new Set([text, json, ascii].map((s) => s.toLowerCase()))];
}

function snippetOf(text: string, wanted: string[]): string | undefined {
  const lower = text.toLowerCase();
  for (const w of wanted) {
    const at = lower.indexOf(w);
    if (at === -1) continue;
    const from = Math.max(0, at - CONTEXT);
    const to = Math.min(text.length, at + w.length + CONTEXT);
    return `${from > 0 ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`;
  }
  return undefined;
}

export interface TrafficTexts {
  /** Each masked: a secret must not be confirmed by searching for it. */
  url(r: RequestRecord): string;
  sent(r: RequestRecord): string | undefined;
  answer(r: RequestRecord): string | undefined;
}

export function searchTraffic(
  requests: RequestRecord[],
  filter: TrafficFilter,
  texts: TrafficTexts,
): { matches: TrafficMatch[]; withoutBody: number } {
  const tests: ((r: RequestRecord) => boolean)[] = [];
  if (filter.url !== undefined) {
    const matches = urlTest(filter.url);
    tests.push((r) => matches(texts.url(r)));
  }
  if (filter.method !== undefined) {
    const method = filter.method.toUpperCase();
    tests.push((r) => r.method.toUpperCase() === method);
  }
  if (filter.status !== undefined) tests.push(statusTest(filter.status));

  const matches: TrafficMatch[] = [];
  let withoutBody = 0;
  const wanted = filter.find === undefined ? undefined : spellings(filter.find);
  for (const request of requests) {
    if (!tests.every((t) => t(request))) continue;
    if (wanted === undefined) {
      matches.push({ request });
      continue;
    }
    const found = (['url', 'sent', 'answer'] as const)
      .map((where) => ({ where, snippet: snippetOf(texts[where](request) ?? '', wanted) }))
      .find((m) => m.snippet !== undefined);
    if (found) matches.push({ request, where: found.where, snippet: found.snippet! });
    else if (request.bodyMissing !== undefined) withoutBody++;
  }
  return { matches, withoutBody };
}

export function formatTraffic(found: { matches: TrafficMatch[]; withoutBody: number }, limit: number): string {
  const { matches, withoutBody } = found;
  const lines = matches.slice(-limit).map(({ request: r, where, snippet }) => {
    const status = r.failed !== undefined ? 'failed' : (r.status ?? 'pending');
    const owner = r.actionId !== null ? `#${String(r.actionId)}` : (r.bucket ?? 'no action');
    const text = snippet === undefined ? '' : ` · ${where!} ${quote(snippet, 160)}`;
    return `${r.id} ${sanitize(r.method)} ${shortUrl(r.url)} ${String(status)} · ${owner}${text}`;
  });
  if (matches.length > limit) lines.unshift(`${String(matches.length)} matches, the last ${String(limit)} (--limit n)`);
  if (matches.length === 0) lines.push('no matching request');
  if (withoutBody > 0) lines.push(`not searched: ${plural(withoutBody, 'answer')} without a stored body (rastro request <id> --body says why)`);
  return lines.join('\n');
}
