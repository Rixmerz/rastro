// Picks the engine a routine runs on and runs it. `browser` goes through the
// daemon (`routineRun`). `http` replays the routine's recipe in this process,
// with no daemon and no Chromium. `auto` uses the recipe only when it is fresh
// and verified (link-state.ts), and gives way to the browser only while no write has been
// sent — after a write, a second attempt could duplicate it.

import { resolve } from 'node:path';
import { expandHome } from '../core/files.ts';
import { sessionFetch } from '../core/proxy.ts';
import { RastroError } from '../core/types.ts';
import type { RpcMethod, RpcResult } from '../core/types.ts';
import { ensurePrivateDir, sessionPaths } from '../core/paths.ts';
import { timedRun } from '../daemon/client.ts';
import { CookieJar } from '../link/jar.ts';
import { type Recipe } from '../link/recipe.ts';
import { SessionBusy, withFileLock } from '../link/runtime/lock.ts';
import { runRecipe } from '../link/run.ts';
import { sanitize } from '../format/text.ts';
import { maskDeep, SecretRegistry } from '../security/redact.ts';
import { assertWithin, loadPolicy, policyError, type Policy } from '../security/policy.ts';
import { hostAllowed, isWriteMethod, requestAllowed } from '../security/rules.ts';
import { staticUrl } from '../link/runtime/template.ts';
import { assertInsideDirs } from '../security/sandbox.ts';
import { resolveRunValues } from './params.ts';
import type { Routine } from './registry.ts';
import { formatRoutineResult, type RoutineResult } from './result.ts';
import { assertTrusted, isRecipeTrusted, writeHosts } from './trust.ts';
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
  /** Run only what a person trusted; also on when the policy says so. */
  trustedOnly?: boolean;
}

/** A recipe is replayed under the same limits as the browser run: a
 * hand-edited one must not write where the routine never declared, nor reach
 * any host the policy closes. */
function assertRecipeHosts(recipe: Recipe, allowed: string[], policy: Policy): void {
  for (const req of recipe.requests) {
    // An address the site hands out is checked when it is known, before it is used.
    const fixed = staticUrl(req.url);
    if (fixed === undefined) continue;
    if (policy.allowHosts !== undefined && !hostAllowed(fixed.host, policy.allowHosts)) throw policyError(policy, `reaching ${fixed.host}`);
    if (isWriteMethod(req.method) && !requestAllowed(req.method, fixed, allowed)) {
      throw new RastroError(`recipe request ${req.id} writes to ${fixed.hostname}, outside the routine's allowWrite`, 'add the host to tool.allowWrite or fix the recipe');
    }
  }
}

async function runOverHttp(routine: Routine, params: Record<string, unknown>, session: string, fetchImpl?: typeof fetch): Promise<RoutineResult> {
  const link = routine.link!;
  const recipe = link.recipe!;
  const { values, secret } = resolveRunValues(routine.flow, params);
  const policy = loadPolicy();
  assertWithin(policy, { allowWrite: routine.tool.allowWrite, allowUpload: (routine.tool.allowUpload ?? []).map((d) => resolve(expandHome(d))) });
  const allowed = writeHosts(routine.flow, values, policy);
  assertRecipeHosts(recipe, allowed, policy);

  const paths = sessionPaths(session);
  ensurePrivateDir(paths.root);
  // One HTTP run per session at a time: two would start from the same cookies,
  // and on a site that rotates them the first one logs the second out.
  return withFileLock(`${paths.cookies}.lock`, () => replayLocked(routine, session, values, secret, allowed, policy, fetchImpl)).catch((err: unknown) => {
    if (err instanceof SessionBusy) throw new RastroError(err.message, 'wait for the other run, or use another session with -s');
    throw err;
  });
}

async function replayLocked(routine: Routine, session: string, values: Record<string, string>, secret: string[], allowed: string[], policy: Policy, fetchImpl?: typeof fetch): Promise<RoutineResult> {
  const link = routine.link!;
  const recipe = link.recipe!;
  const paths = sessionPaths(session);
  const jar = CookieJar.load(paths.cookies);
  const uploadDirs = [paths.uploads, ...(routine.tool.allowUpload ?? []).map((d) => resolve(expandHome(d)))];

  const http = await runRecipe(recipe, {
    params: values,
    jar,
    assertUploadAllowed: (p) => assertInsideDirs(p, uploadDirs),
    allowHost: (host, method, url) =>
      (policy.allowHosts === undefined || hostAllowed(host, policy.allowHosts)) && (isWriteMethod(method) ? requestAllowed(method, url, allowed) : hostAllowed(host, allowed)),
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
  if (http.outputs) result.outputs = maskDeep(http.outputs, (t) => registry.mask(t), { keys: true });
  if (result.reason) result.reason = registry.mask(sanitize(result.reason));
  if (result.finalUrl) result.finalUrl = registry.mask(result.finalUrl);
  for (const write of result.writes) {
    write.path = registry.mask(write.path);
    if (write.location) write.location = registry.mask(write.location);
  }

  recordRun(routine.name, { at: new Date().toISOString(), ok: http.ok, engine: 'http', hash: link.hash!, ...(http.ok ? {} : { reason: result.reason ?? '' }) });
  return result;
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
  const trustedOnly = opts.trustedOnly === true || loadPolicy().routines === 'trusted';
  // `flow link` writes a recipe nobody has read: without a person's word on
  // these bytes, a routine that needs trust goes through the browser.
  const recipeOk = !trustedOnly || (link?.hash !== undefined && isRecipeTrusted(link.hash));
  const usable = link?.state === 'fresh' && link.recipe !== undefined && link.mismatch === undefined && recipeOk;
  if (trustedOnly) assertTrusted(routine);

  if (opts.engine === 'http') {
    if (!usable) {
      const why = !link ? 'this routine has no recipe' : link.state === 'stale' ? 'its recipe is stale' : link.mismatch !== undefined ? `its recipe is wrong: ${link.mismatch}` : !recipeOk ? 'nobody has approved its recipe (rastro routine trust)' : `its recipe is invalid: ${link.error ?? ''}`;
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
  const browser = await opts.callFn(session, 'routineRun', { file: routine.file, params, ...(trustedOnly ? { trustedOnly } : {}), ...run.params }, run.opts);
  if (fellBack === undefined) return browser;
  const data = browser.data as RoutineResult | null;
  if (!data) return browser;
  return asRpc({ ...data, fellBack });
}
