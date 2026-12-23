// `capture` with `pages: N` in the browser: the page itself asks for the next
// pages of the list, the way the HTTP engine does, so both give the same.

import type { Page } from 'playwright-core';
import type { RequestRecord } from '../core/types.ts';
import { detectPagination } from '../link/paginate.ts';
import { followPages, withItems } from '../link/runtime/pages.ts';

/** Headers a script may not set, or that belong to one request. */
const FORBIDDEN = /^(:|sec-|proxy-|accept-(encoding|charset)$|connection$|content-|cookie$|date$|dnt$|expect$|host$|if-|keep-alive$|origin$|priority$|referer$|te$|trailer$|transfer-encoding$|upgrade|user-agent$|via$)/i;

export interface MorePages {
  json: unknown;
  /** Set when the limit cut the list. */
  note?: string;
}

export async function captureMorePages(page: Page, request: RequestRecord, first: unknown, maxPages: number, timeoutMs: number): Promise<MorePages> {
  const found = request.method.toUpperCase() === 'GET' ? detectPagination(request.url, first) : undefined;
  if (!found) throw new Error(`${request.id} does not say how to ask for its next page`);
  const paginate = { ...found, maxPages };
  const headers = Object.fromEntries(Object.entries(request.requestHeaders).filter(([name]) => !FORBIDDEN.test(name)));
  const list = await followPages(paginate, request.url, first, async (url, n) => {
    const answer = await page.evaluate(
      async (ask) => {
        const res = await fetch(ask.url, { headers: ask.headers, credentials: 'include', signal: AbortSignal.timeout(ask.timeoutMs) });
        return { ok: res.ok, status: res.status, text: await res.text() };
      },
      { url, headers, timeoutMs },
    );
    if (!answer.ok) throw new Error(`page ${n} answered ${answer.status}`);
    return JSON.parse(answer.text) as unknown;
  });
  return {
    json: list.pages > 1 ? withItems(first, paginate.items, list.items) : first,
    ...(list.cut ? { note: `${list.items.length} items, stopped at the page limit (${list.pages} pages); there may be more` } : {}),
  };
}
