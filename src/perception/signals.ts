// What some sites already offer to agents: the same page as Markdown, when it
// is asked for (`Accept: text/markdown`) or linked, and an index of the site in
// /llms.txt. Both cost a fraction of the page's text. They are asked for with
// the session's cookies and only with GET; the answer is page text like any
// other, so whoever prints it treats it as such.

import type { BrowserContext, Page } from 'playwright-core';
import { RastroError } from '../core/types.ts';

const MAX_BYTES = 2_000_000;

export interface AgentText {
  url: string;
  text: string;
  from: 'negotiated' | 'linked' | 'llms.txt';
}

/** The Markdown version the page links to, if it says so in its head. Same
 * site only: a page cannot send the session's reader somewhere else. */
export async function markdownAlternate(page: Page): Promise<string | undefined> {
  const href = await page
    .evaluate(() => document.querySelector<HTMLLinkElement>('link[rel~="alternate"][type="text/markdown"]')?.href)
    .catch(() => undefined);
  if (href === undefined || !URL.canParse(href)) return undefined;
  return new URL(href).origin === new URL(page.url()).origin ? href : undefined;
}

async function get(context: BrowserContext, url: string, accept: string, timeout: number): Promise<{ type: string; text: string; url: string } | undefined> {
  const { origin } = new URL(url);
  const res = await context.request.get(url, { headers: { accept }, timeout, failOnStatusCode: false }).catch(() => undefined);
  if (res === undefined) return undefined;
  try {
    if (!res.ok() || new URL(res.url()).origin !== origin) return undefined;
    const body = await res.body();
    if (body.length > MAX_BYTES) return undefined;
    return { type: (res.headers()['content-type'] ?? '').toLowerCase(), text: body.toString('utf8'), url: res.url() };
  } finally {
    await res.dispose();
  }
}

function assertWeb(url: string): void {
  if (!/^https?:/.test(url)) throw new RastroError('only a page served over http has these', undefined, 'usage');
}

/** The page as the site's own Markdown, or undefined when it only has HTML. */
export async function readMarkdown(page: Page, timeout: number): Promise<AgentText | undefined> {
  const url = page.url();
  assertWeb(url);
  const linked = await markdownAlternate(page);
  if (linked !== undefined) {
    const got = await get(page.context(), linked, 'text/markdown, text/plain;q=0.9', timeout);
    if (got !== undefined && !got.type.includes('html')) return { url: got.url, text: got.text, from: 'linked' };
  }
  const got = await get(page.context(), url, 'text/markdown', timeout);
  return got !== undefined && /^text\/(?:x-)?markdown\b/.test(got.type) ? { url: got.url, text: got.text, from: 'negotiated' } : undefined;
}

export async function readLlms(page: Page, timeout: number): Promise<AgentText> {
  assertWeb(page.url());
  const url = new URL('/llms.txt', page.url()).href;
  const got = await get(page.context(), url, 'text/markdown, text/plain', timeout);
  // Plenty of sites answer any path with their front page.
  if (got === undefined || got.type.includes('html') || /^\s*<(?:!doctype|html)/i.test(got.text)) {
    throw new RastroError('this site has no llms.txt', 'read the page itself with rastro read');
  }
  return { url: got.url, text: got.text, from: 'llms.txt' };
}
