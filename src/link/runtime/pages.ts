// Fetches the pages of a list after the first. It moves by what came, not by
// what was asked for (a site may cap `limit`), stops when a page brings
// nothing new, and says so when it stopped at the limit instead of the end.

import { selectJson } from '../../flow/json-path.ts';
import type { Paginate } from './types.ts';

export interface PagedList {
  items: unknown[];
  pages: number;
  /** The page limit ended it: there may be more. */
  cut: boolean;
}

export function pageItems(json: unknown, p: Paginate): unknown[] | undefined {
  const items = selectJson(json, p.items);
  return Array.isArray(items) ? items : undefined;
}

/**
 * The URL of the page after `current`, or undefined when there is none. A
 * numeric step stops at an empty or short page, since nothing else says the
 * list ended.
 */
export function nextPageUrl(p: Paginate, current: string, page: unknown, firstLength: number, lastLength: number): string | undefined {
  if (lastLength === 0) return undefined;
  const url = new URL(current);
  if ('url' in p.next) {
    const value = selectJson(page, p.next.url);
    if (typeof value !== 'string' || value === '') return undefined;
    const next = new URL(value, url);
    return next.origin === url.origin && next.href !== url.href ? next.href : undefined;
  }
  const query = p.query!;
  if ('json' in p.next) {
    const value = selectJson(page, p.next.json);
    if ((typeof value !== 'string' && typeof value !== 'number') || String(value) === '') return undefined;
    if (url.searchParams.get(query) === String(value)) return undefined;
    url.searchParams.set(query, String(value));
    return url.href;
  }
  if (lastLength < firstLength) return undefined;
  const now = url.searchParams.get(query) ?? '';
  if (!/^[0-9]+$/.test(now)) return undefined;
  url.searchParams.set(query, String(Number(now) + ('received' in p.next ? lastLength : p.next.step)));
  return url.href;
}

/** `fetchPage` returns the parsed body of one page or throws. */
export async function followPages(p: Paginate, url: string, first: unknown, fetchPage: (url: string, n: number) => Promise<unknown>): Promise<PagedList> {
  const items = pageItems(first, p);
  if (!items) throw new Error(`paginates but ${p.items || 'the response'} is not a list`);
  const all = [...items];
  const seen = new Set([url]);
  let page = first;
  let last = items;
  let pages = 1;
  for (;;) {
    const next = nextPageUrl(p, url, page, items.length, last.length);
    if (next === undefined || seen.has(next)) return { items: all, pages, cut: false };
    if (pages >= p.maxPages) return { items: all, pages, cut: true };
    seen.add(next);
    page = await fetchPage(next, pages + 1);
    const got = pageItems(page, p) ?? [];
    // A site that ignores the parameter answers the same page for ever.
    if (JSON.stringify(got) === JSON.stringify(last)) return { items: all, pages, cut: false };
    all.push(...got);
    last = got;
    url = next;
    pages++;
  }
}

export function pageLimitNote(id: string, list: PagedList): string {
  return `${id}: ${list.items.length} items, stopped at the page limit (${list.pages} pages); there may be more`;
}

/** `root` with the array at `path` replaced by `items`. */
export function withItems(root: unknown, path: string, items: unknown[]): unknown {
  const keys = path.match(/[^.[\]]+|\[[0-9]+\]/g) ?? [];
  const set = (node: unknown, i: number): unknown => {
    if (i === keys.length) return items;
    const key = keys[i]!;
    if (key.startsWith('[')) {
      const copy: unknown[] = Array.isArray(node) ? [...(node as unknown[])] : [];
      const index = Number(key.slice(1, -1));
      copy[index] = set(copy[index], i + 1);
      return copy;
    }
    const copy: Record<string, unknown> = node !== null && typeof node === 'object' && !Array.isArray(node) ? { ...(node as Record<string, unknown>) } : {};
    copy[key] = set(copy[key], i + 1);
    return copy;
  };
  return set(root, 0);
}
