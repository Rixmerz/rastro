// Keeps the requests a replay needs: what matters, and whatever that reads
// from. Page scripts also POST on their own (Moodle loads templates and polls
// state through some thirty POSTs a page) and those go only when the flow says
// which write matters: otherwise dropping the one that did the work would make
// a replay report success having done nothing.

import { matchesRequestPattern } from '../flow/request-pattern.ts';
import type { ExtractRule, RecipeRequest } from './runtime/types.ts';
import { pathPattern } from './submission.ts';
import { headerOf, NotLinkable, type Exchange, type Traffic } from './traffic.ts';

export interface PruneInput {
  requests: RecipeRequest[];
  extracts: Map<string, ExtractRule>[];
  traffic: Traffic;
  /** The flow's `expect.requests` and asserted requests: the writes its author said matter. */
  expected: string[];
  /** Request patterns of `capture` steps, parameters filled in. */
  captured: string[];
  /** Addresses the flow opens itself. */
  visited: Set<string>;
}

export interface Pruned {
  kept: Set<number>;
  /** Writes left out, as `POST /path`. */
  ignored: string[];
  warnings: string[];
}

export function matchesExchange(pattern: string, exchange: Exchange): boolean {
  const { method, url, status } = exchange.head;
  return matchesRequestPattern(pattern, { method, url, status });
}

/** Names of the values a request, or a rule, takes. */
export function namesIn(...parts: unknown[]): string[] {
  return [...JSON.stringify(parts).matchAll(/\{\{\s*([^}|\s]+)/g)].map((m) => m[1]!);
}

function namesOf(request: RecipeRequest): string[] {
  const { url, query, headers, submit, form, json, multipart, raw, file } = request;
  return namesIn(url, query, headers, submit, form, json, multipart, raw, file);
}

export function pruneRequests({ requests, extracts, traffic, expected, captured, visited }: PruneInput): Pruned {
  const { exchanges, unsupported } = traffic;
  const kept = new Set<number>();
  const label = (i: number): string => `${requests[i]!.method} ${exchanges[i]!.url.pathname}`;

  exchanges.forEach((exchange, i) => {
    const request = requests[i]!;
    const setsCookie = exchange.hops.some((h) => headerOf(h.responseHeaders, 'set-cookie') !== undefined);
    // A page the author chose to visit can be what tells the server which course is current.
    const chosen = exchange.document && visited.has(exchange.url.href);
    const carriesFile = request.file !== undefined || (request.multipart?.some((p) => p.file !== undefined) ?? false);
    const matters =
      i === exchanges.length - 1 ||
      chosen ||
      setsCookie ||
      captured.some((p) => matchesExchange(p, exchange)) ||
      (exchange.write && (exchange.document || expected.length === 0 || carriesFile || expected.some((p) => matchesExchange(p, exchange))));
    if (matters) kept.add(i);
  });

  const sourceOf = new Map<string, number>();
  extracts.forEach((rules, i) => rules.forEach((_rule, name) => sourceOf.set(name, i)));
  const queue = [...kept];
  while (queue.length > 0) {
    const i = queue.pop()!;
    const page = requests[i]!.submit?.page;
    const rules = [...extracts[i]!.values()];
    const needs = [...namesOf(requests[i]!), ...namesIn(rules)].flatMap((name) => sourceOf.get(name) ?? []);
    if (page !== undefined) needs.push(requests.findIndex((r) => r.id === page));
    for (const need of needs) {
      if (kept.has(need)) continue;
      kept.add(need);
      queue.push(need);
    }
  }

  const warnings: string[] = [];
  const dropped = exchanges.flatMap((e, i) => (e.write && !kept.has(i) ? [label(i)] : []));
  if (dropped.length > 0) {
    warnings.push(`dropped page-script POSTs that send no file and are not in the flow's expect.requests: ${[...new Set(dropped)].join(', ')}`);
  } else if (expected.length === 0 && exchanges.some((e) => e.write && !e.document)) {
    warnings.push('kept every page-script POST: add expect.requests to the step whose write matters and link again to drop the rest');
  }

  // Writes a recipe cannot send. Beacons to another site are its statistics.
  const own = new Set(exchanges.map((e) => e.url.host));
  const other: string[] = [];
  for (const { method, url, how } of unsupported) {
    const pathname = new URL(url).pathname;
    const text = `${method} ${pathname}`;
    const named = expected.some((p) => matchesRequestPattern(p, { method, url, status: 200 }));
    if (named || (expected.length === 0 && own.has(new URL(url).host))) {
      throw new NotLinkable(`the page also sent ${text} (${how}), which a recipe cannot send${named ? '' : '; if it does not matter, name the writes that do in expect.requests'}`);
    }
    other.push(text);
  }
  if (other.length > 0) warnings.push(`left out writes a recipe cannot send: ${[...new Set(other)].join(', ')}`);
  // Ids as `*`: the next run's autosave has another one.
  const ignored = new Set([...dropped, ...other].map((text) => {
    const [method = '', path = ''] = text.split(' ');
    return `${method} ${pathPattern(path)}`;
  }));
  return { kept, ignored: [...ignored], warnings };
}
