// What a recorded answer said about itself, so a replay can tell a yes from a
// 200 that says no.

import { landing } from './runtime/checks.ts';
import type { Answer } from './runtime/types.ts';
import type { Exchange } from './traffic.ts';

const FLAG = /^(ok|success|succeeded|saved|valid|error|failed)$/i;
const CODE = /^(status|state|result|code|errno|errcode|error_?code)$/i;
const FINE = /^(ok|success|succeeded|done)$/i;

export function answerOf(exchange: Exchange): Answer | undefined {
  const { json } = exchange.response;
  if (!exchange.write || json === undefined || json === null || typeof json !== 'object' || Array.isArray(json)) return undefined;
  const said = json as Record<string, unknown>;
  const answer: Answer = {};
  for (const key of ['error', 'errors']) if (!(key in said) || said[key] === null) answer[key] = null;
  for (const [key, v] of Object.entries(said)) {
    if (typeof v === 'boolean' && FLAG.test(key)) answer[key] = v;
    else if (CODE.test(key) && (v === 0 || v === 200 || (typeof v === 'string' && FINE.test(v)))) answer[key] = v;
  }
  return answer;
}

/** Where a form ended up. Segments that name this run's own thing become `*`:
 * an id, or a slug made from a parameter. */
export function landsPattern(exchange: Exchange, params: Record<string, string>): string | undefined {
  if (!exchange.document || !exchange.write || exchange.last === exchange.head) return undefined;
  const words = (text: string): string[] => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  const own = new Set(Object.values(params).flatMap(words));
  const [path = '', query] = landing(exchange.response.url).split('?');
  const segments = path.split('/').map((s) => (/[0-9]/.test(s) || words(decodeURIComponent(s)).some((w) => own.has(w)) ? '*' : s));
  return segments.join('/') + (query === undefined ? '' : `?${query}`);
}
