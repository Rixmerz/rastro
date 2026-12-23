// `wait`: until something is true of the page, with an error when it never is.
// Not an action: it takes no id, and what the page does meanwhile is told by
// the next one.

import type { Locator, Page } from 'playwright-core';
import { z } from 'zod';
import { RastroError } from '../core/types.ts';
import { quote, sanitize } from '../format/text.ts';

export const DEFAULT_WAIT_MS = 15_000;
const POLL_MS = 60;

export const WaitParamsSchema = z.object({
  /** Visible text. */
  text: z.string().min(1).optional(),
  /** Text that has to go away. */
  gone: z.string().min(1).optional(),
  /** Address: a glob on the path (`/orders/*`) or on the whole URL. */
  url: z.string().min(1).optional(),
  /** An element that has to be visible and enabled. */
  ref: z.string().min(1).optional(),
  /** Until no download is under way, at least one having ended. */
  download: z.boolean().optional(),
  ms: z.number().nonnegative().max(600_000).optional(),
  timeoutMs: z.number().positive().max(600_000).optional(),
});
export type WaitParams = z.infer<typeof WaitParamsSchema>;

export function checkWaitParams(p: WaitParams): void {
  const given = [p.text, p.gone, p.url, p.ref, p.download || undefined, p.ms].filter((v) => v !== undefined).length;
  if (given !== 1) throw new RastroError(`wait takes one thing to wait for (got ${String(given)})`, 'a text, --gone text, --url /path/*, --ref e5, --download or --ms n');
}

/** `*` within a path segment, `**` across them; a query counts only when the
 * pattern has one. */
export function urlMatches(url: string, pattern: string): boolean {
  const re = new RegExp(`^${pattern.split(/(\*\*|\*)/).map((p) => (p === '**' ? '.*' : p === '*' ? '[^/]*' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('')}$`);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return re.test(url);
  }
  const query = pattern.includes('?') ? parsed.search : '';
  return re.test(`${parsed.pathname}${query}`) || re.test(`${parsed.origin}${parsed.pathname}${query}`) || re.test(url);
}

export interface WaitDeps {
  /** The page to look at now: the active tab may change while waiting. */
  page: () => Page;
  resolve: (page: Page, ref: string) => Promise<Locator>;
  downloads: () => { running: number; ended: number };
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** Visible in any frame. Case and spacing do not count, as in Playwright. */
export async function pageShows(page: Page, text: string): Promise<boolean> {
  const seen = await Promise.all(
    page.frames().map((f) =>
      f.getByText(text).filter({ visible: true }).count().then((n) => n > 0, () => false),
    ),
  );
  return seen.includes(true);
}

/** Returns what was reached, in words. */
export async function waitFor(params: WaitParams, deps: WaitDeps): Promise<string> {
  checkWaitParams(params);
  const start = deps.now();
  if (params.ms !== undefined) {
    await deps.sleep(params.ms);
    return `waited ${String(params.ms)}ms`;
  }
  const timeout = params.timeoutMs ?? DEFAULT_WAIT_MS;
  // Resolved once: a ref belongs to the snapshot it came from.
  const locator = params.ref === undefined ? undefined : await deps.resolve(deps.page(), params.ref);
  const check = async (): Promise<string | undefined> => {
    const page = deps.page();
    if (params.text !== undefined) return (await pageShows(page, params.text)) ? `${quote(params.text)} is there` : undefined;
    if (params.gone !== undefined) return (await pageShows(page, params.gone)) ? undefined : `${quote(params.gone)} is gone`;
    if (params.url !== undefined) return urlMatches(page.url(), params.url) ? `at ${sanitize(page.url())}` : undefined;
    if (locator !== undefined) return (await locator.isVisible()) && (await locator.isEnabled({ timeout: 1000 })) ? `${params.ref!} is ready` : undefined;
    const { running, ended } = deps.downloads();
    return running === 0 && ended > 0 ? 'download finished' : undefined;
  };
  for (;;) {
    const reached = await check().catch(() => undefined);
    const spent = deps.now() - start;
    if (reached !== undefined) return `${reached} · ${(spent / 1000).toFixed(1)}s`;
    if (spent >= timeout) break;
    await deps.sleep(POLL_MS);
  }
  const secs = `${String(Math.round(timeout / 100) / 10)}s`;
  if (params.text !== undefined) throw new RastroError(`${quote(params.text)} did not appear in ${secs}`, 'rastro read shows what the page says; --timeout-ms to wait longer');
  if (params.gone !== undefined) throw new RastroError(`${quote(params.gone)} is still there after ${secs}`, '--timeout-ms to wait longer');
  if (params.url !== undefined) throw new RastroError(`the address is ${sanitize(deps.page().url())} after ${secs}, not ${sanitize(params.url)}`, '* matches within a path segment, ** across them');
  if (params.ref !== undefined) throw new RastroError(`${params.ref} is not visible and enabled after ${secs}`, 'rastro view');
  const { running } = deps.downloads();
  throw new RastroError(running > 0 ? `the download has not finished in ${secs}` : `no download started in ${secs}`, running > 0 ? 'rastro wait --download again' : undefined);
}
