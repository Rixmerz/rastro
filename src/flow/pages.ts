// `capture` with `pages: N` in the browser: asks for the next pages of the
// list the way the HTTP engine does, so both give the same. With the
// browser's cookies but outside the page, so that Rastro's own requests do
// not pass for the page's in the trace.

import type { Page } from 'playwright-core';
import type { RequestRecord } from '../core/types.ts';
import { detectPagination } from '../link/paginate.ts';
import { followPages, withItems } from '../link/runtime/pages.ts';

/** Headers of one request or connection, or that the browser context adds by itself. */
const PER_REQUEST = /^(:|proxy-|accept-encoding$|connection$|content-|cookie$|host$|if-|keep-alive$|te$|transfer-encoding$|upgrade)/i;

export interface MorePages {
  json: unknown;
  /** Set when the limit cut the list. */
  note?: string;
}

export async function captureMorePages(page: Page, request: RequestRecord, first: unknown, maxPages: number, timeoutMs: number): Promise<MorePages> {
  const found = request.method.toUpperCase() === 'GET' ? detectPagination(request.url, first) : undefined;
  if (!found) throw new Error(`${request.id} does not say how to ask for its next page`);
  const paginate = { ...found, maxPages };
  const headers = Object.fromEntries(Object.entries(request.requestHeaders).filter(([name]) => !PER_REQUEST.test(name)));
  const list = await followPages(paginate, request.url, first, async (url, n) => {
    // A redirect is an answer (a login page), and these headers must not follow one elsewhere.
    const answer = await page.context().request.get(url, { headers, timeout: timeoutMs, maxRedirects: 0 });
    if (!answer.ok()) throw new Error(`page ${n} answered ${answer.status()}`);
    return answer.json();
  });
  return {
    json: list.pages > 1 ? withItems(first, paginate.items, list.items) : first,
    ...(list.cut ? { note: `${list.items.length} items, stopped at the page limit (${list.pages} pages); there may be more` } : {}),
  };
}
