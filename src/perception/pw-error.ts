// What a Playwright error may say outside this process.

import { quote } from '../format/text.ts';

/** Playwright's message plus the one line of its call log that explains it.
 * The log repeats the typed value (`fill("…")`) and quotes page markup, so
 * it is never passed on whole; what it says about the page goes in «». */
export function playwrightError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  // eslint-disable-next-line no-control-regex
  const [head = '', log = ''] = message.replace(/\u001b\[[0-9;]*m/g, '').split(/\n*Call log:\n/);
  const why = log.split('\n').map((l) => l.replace(/^[\s-]+/, '')).filter((l) => /intercepts pointer events|not visible|not enabled|not editable|not stable|outside of the viewport|detached/.test(l)).at(-1);
  return why ? `${head.trim()} · ${quote(why, 160)}` : head.trim();
}
