// Picks the engine a routine runs on and runs it. `browser` goes through the
// daemon (`routineRun`). `http` replays the routine's recipe in this process,
// with no daemon and no Chromium. `auto` uses the recipe only when it is fresh
// and verified (link-state.ts), and gives way to the browser only while no write has been
// sent — after a write, a second attempt could duplicate it.

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { sessionFetch } from '../core/proxy.ts';
import { RastroError } from '../core/types.ts';
import type { RpcMethod, RpcResult } from '../core/types.ts';
import { ensurePrivateDir, sessionPaths } from '../core/paths.ts';
import { timedRun } from '../daemon/client.ts';
import { navigationHosts } from '../flow/format.ts';
import { CookieJar } from '../link/jar.ts';
import { isWriteRequest, requestHost, type Recipe } from '../link/recipe.ts';
import { SessionBusy, withFileLock } from '../link/runtime/lock.ts';
import { runRecipe } from '../link/run.ts';
import { sanitize } from '../format/text.ts';
import { SecretRegistry } from '../security/redact.ts';
import { hostAllowed } from '../core/target.ts';
import { assertInsideDirs } from '../security/sandbox.ts';
import { resolveRunValues } from './params.ts';
import type { Routine } from './registry.ts';
import { formatRoutineResult, type RoutineResult } from './result.ts';
import { forgetLinkRuns } from './link-state.ts';
import { recordRun } from './state.ts';

export type EngineChoice = 'auto' | 'browser' | 'http';

export type CallFn = (
  session: string,
  method: RpcMethod,
  params: Record<string, unknown>,
  opts?: { timeoutMs?: number },
) => Promise<RpcResult>;

export interface DispatchOptions {
  engine: EngineChoice;
  callFn: CallFn;
  /** What the run itself may take; its caller waits a little longer. */
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

function expandHome(path: string): string {
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

/** A recipe is replayed under the same write allowlist as the browser run:
 * a hand-edited recipe must not reach a host the routine never declared. */
function assertRecipeHosts(recipe: Recipe, allowed: string[]): void {
  for (const req of recipe.requests) {
    if (!isWriteRequest(req)) continue;
    // An address the site hands out is checked when it is known, before it is used.
    const host = requestHost(req);
    if (host === undefined) continue;
    if (!hostAllowed(host, allowed)) throw new RastroError(`recipe request ${req.id} writes to ${host}, outside the routine's allowWrite`, 'add the host to tool.allowWrite or fix the recipe');
  }
}

async function runOverHttp(routine: Routine, params: Record<string, unknown>, session: string, fetchImpl?: typeof fetch): Promise<RoutineResult> {
  const link = routine.link!;
  const recipe = link.recipe!;
  const { values, secret } = resolveRunValues(routine.flow, params);
  const allowed = routine.tool.allowWrite ?? navigationHosts(routine.flow.steps, values);
  assertRecipeHosts(recipe, allowed);

  const paths = sessionPaths(session);
  ensurePrivateDir(paths.root);
  // One HTTP run per session at a time: two would start from the same cookies,
  // and on a site that rotates them the first one logs the second out.
  return withFileLock(`${paths.cookies}.lock`, () => replayLocked(routine, session, values, secret, allowed, fetchImpl)).catch((err: unknown) => {
    if (err instanceof SessionBusy) throw new RastroError(err.message, 'wait for the other run, or use another session with -s');
    throw err;
  });
}

async function replayLocked(routine: Routine, session: string, values: Record<string, string>, secret: string[], allowed: string[], fetchImpl?: typeof fetch): Promise<RoutineResult> {
  const link = routine.link!;
  const recipe = link.recipe!;
  const paths = sessionPaths(session);
  const jar = CookieJar.load(paths.cookies);
  const uploadDirs = [paths.uploads, ...(routine.tool.allowUpload ?? []).map((d) => resolve(expandHome(d)))];

  const http = await runRecipe(recipe, {
    params: values,
    jar,
    assertUploadAllowed: (p) => assertInsideDirs(p, uploadDirs),
    allowHost: (host) => hostAllowed(host, allowed),
    fetchImpl: fetchImpl ?? sessionFetch(paths),
  });
  if (jar.changed) jar.save(paths.cookies);
  // A good answer over HTTP proves nothing: the site can say yes to the wrong
  // thing. Only browser runs verify a recipe; a write that went wrong starts that over.
  if (!http.ok && http.writes.length > 0) forgetLinkRuns(link.hash!);

  const result: RoutineResult = {
    routine: routine.name,
    ok: http.ok,
    engine: 'http',
    stepsRun: http.requestsSent,
    writes: http.writes,
    verified: routine.verified,
  };
  if (http.finalUrl) result.finalUrl = http.finalUrl;
  if (http.notes.length > 0) result.notes = http.notes;
  if (!http.ok) {
    if (http.failedRequest) result.failedStep = http.failedRequest;
    result.reason = http.reason ?? 'unknown error';
    if (link.verified && http.writes.length > 0) result.recipe = 'no longer trusted: auto uses the browser until two runs match it again, or link the flow again';
    result.retrySafe = http.beforeWrite === true || (routine.tool.effect === 'read' && http.writes.every((w) => w.xhr === true));
  }

  // Nothing a replay prints may carry a secret the routine resolved.
  const registry = new SecretRegistry();
  for (const name of secret) registry.add(values[name]!);
  if (http.outputs) result.outputs = maskDeep(http.outputs, (t) => registry.mask(t)) as Record<string, unknown>;
  if (result.reason) result.reason = registry.mask(sanitize(result.reason));
  if (result.finalUrl) result.finalUrl = registry.mask(result.finalUrl);
  for (const write of result.writes) {
    write.path = registry.mask(write.path);
    if (write.location) write.location = registry.mask(write.location);
  }

  recordRun(routine.name, { at: new Date().toISOString(), ok: http.ok, engine: 'http', hash: link.hash!, ...(http.ok ? {} : { reason: result.reason ?? '' }) });
  return result;
}

function maskDeep(v: unknown, mask: (t: string) => string): unknown {
  if (typeof v === 'string') return mask(v);
  if (typeof v === 'number') { const m = mask(String(v)); return m === String(v) ? v : m; }
  if (Array.isArray(v)) return v.map((x) => maskDeep(x, mask));
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [mask(k), maskDeep(x, mask)]));
  return v;
}

function asRpc(result: RoutineResult): RpcResult {
  return { text: formatRoutineResult(result), data: result };
}

export async function dispatchRoutine(
  routine: Routine,
  params: Record<string, unknown>,
  session: string,
  opts: DispatchOptions,
): Promise<RpcResult> {
  const link = routine.link;
  const usable = link?.state === 'fresh' && link.recipe !== undefined && link.mismatch === undefined;

  if (opts.engine === 'http') {
    if (!usable) {
      const why = !link ? 'this routine has no recipe' : link.state === 'stale' ? 'its recipe is stale' : link.mismatch !== undefined ? `its recipe is wrong: ${link.mismatch}` : `its recipe is invalid: ${link.error ?? ''}`;
      throw new RastroError(`cannot run ${routine.name} over http: ${why}`, `rastro flow link ${routine.name}`);
    }
    return asRpc(await runOverHttp(routine, params, session, opts.fetchImpl));
  }

  let fellBack: string | undefined;
  if (opts.engine === 'auto' && usable && link.verified) {
    const http = await runOverHttp(routine, params, session, opts.fetchImpl);
    if (http.ok || !http.retrySafe) return asRpc(http);
    fellBack = http.reason ?? 'unknown error';
  }

  const run = timedRun(opts.timeoutMs);
  const browser = await opts.callFn(session, 'routineRun', { file: routine.file, params, ...run.params }, run.opts);
  if (fellBack === undefined) return browser;
  const data = browser.data as RoutineResult | null;
  if (!data) return browser;
  return asRpc({ ...data, fellBack });
}
