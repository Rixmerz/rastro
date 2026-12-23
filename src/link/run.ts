// Runs an HTTP recipe in this process, no browser, and reports it the way a
// routine run is reported. The engine itself is runtime/replay.ts, the same
// file the emitted clients carry; what is Rastro's own is the upload sandbox
// and saying whether falling back to the browser is safe.

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { WriteRecord } from '../routines/result.ts';
import type { CookieJar } from './jar.ts';
import type { Recipe } from './recipe.ts';
import { replay } from './runtime/replay.ts';

export interface HttpRunOptions {
  /** Whether a write may go to `host`; none may when omitted, except to the hosts the recipe names. */
  allowHost?: (host: string, method: string, url: string, request: string) => boolean;
  /** Parameter values, keyring ones already resolved. */
  params: Record<string, string>;
  jar: CookieJar;
  /** The upload sandbox: throws for a path outside the allowed dirs. */
  assertUploadAllowed(path: string): void;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface HttpRunResult {
  ok: boolean;
  outputs?: Record<string, unknown>;
  requestsSent: number;
  writes: WriteRecord[];
  finalUrl?: string;
  failedRequest?: string;
  reason?: string;
  /** Failed before any write request went out: falling back is safe. */
  beforeWrite?: boolean;
  notes: string[];
}

export async function runRecipe(recipe: Recipe, opts: HttpRunOptions): Promise<HttpRunResult> {
  const recorded = new Set([...recipe.requests.flatMap((r) => (r.url.startsWith('{{') ? [] : [new URL(r.url.replace(/\{\{[^}]*\}\}/g, 'x')).host])), ...(recipe.hosts ?? [])]);
  // The sandbox's refusal carries a hint; the engine would keep only its message.
  let refusal: Error | undefined;
  const done = await replay(recipe, {
    params: opts.params,
    jar: opts.jar,
    allowHost: opts.allowHost ?? ((host) => recorded.has(host) || recorded.has(host.replace(/:\d+$/, ''))),
    readFile: (path) => {
      try {
        opts.assertUploadAllowed(path);
      } catch (err) {
        refusal = err as Error;
        throw err;
      }
      return { name: basename(path), bytes: readFileSync(path) };
    },
    ...(opts.fetchImpl ? { fetch: opts.fetchImpl } : {}),
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
  });
  if (refusal && done.writes.length === 0) throw refusal;

  const writes = done.writes.map(({ url, ...write }): WriteRecord => ({ ...write, path: new URL(url).pathname }));
  const { outputs, notes, requestsSent, finalUrl, failedRequest, reason } = done;
  const base = { requestsSent, writes, notes, ...(finalUrl === undefined ? {} : { finalUrl }) };
  if (done.ok) return { ok: true, ...base, ...(recipe.outputs && recipe.outputs.length > 0 ? { outputs } : {}) };
  return { ok: false, ...base, ...(failedRequest === undefined ? {} : { failedRequest }), reason: reason ?? 'unknown error', beforeWrite: writes.length === 0 };
}
