// Bounds a question asked to a page. A page stuck in a loop never answers, and
// Playwright's evaluate has no limit of its own.

import { RastroError } from '../core/types.ts';

export class PageNotResponding extends RastroError {
  constructor(tabId: string, ms: number) {
    super(
      `page not responding (no answer in ${String(Math.round(ms / 100) / 10)} s)`,
      `close just that tab: rastro tabs --close ${tabId}; or start over: rastro kill, then rastro open <url> (history is kept)`,
    );
  }
}

/** What a call ends with when whoever asked went away. */
export function cancelled(): RastroError {
  return new RastroError('cancelled: the client that asked is gone');
}

/** `work`, or a rejection with `error()` after `ms`, or as soon
 * as `signal` aborts. The work itself is not
 * cancelled: its late result is ignored. */
export async function within<T>(ms: number, work: Promise<T>, error: () => Error, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  work.catch(() => undefined); // a rejection after the deadline has no reader
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(error()), ms);
        stop = () => reject(cancelled());
        if (signal?.aborted) stop();
        else signal?.addEventListener('abort', stop, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (stop) signal?.removeEventListener('abort', stop);
  }
}
