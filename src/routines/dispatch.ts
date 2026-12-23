// Picks the engine a routine runs on and runs it. `browser` goes through the
// daemon (`routineRun`). `http` replays the routine's recipe in this process,
// with no daemon and no Chromium. `auto` uses the recipe only when it is fresh
// and verified, and gives way to the browser only while no write has been
// sent — after a write, a second attempt could duplicate it.

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expandHome } from '../core/files.ts';
import { RastroError } from '../core/types.ts';
import type { RpcMethod, RpcResult } from '../core/types.ts';
import { ensurePrivateDir, sessionPaths } from '../core/paths.ts';
import { CookieJar } from '../link/jar.ts';
import { isWriteRequest, type Recipe } from '../link/recipe.ts';
import { runRecipe } from '../link/run.ts';
import { SecretRegistry } from '../security/redact.ts';
import { assertWithin, loadPolicy, policyError, type Policy } from '../security/policy.ts';
import { hostAllowed, requestAllowed } from '../security/rules.ts';
import { assertInsideDirs } from '../security/sandbox.ts';
import { resolveRunValues } from './params.ts';
import type { Routine } from './registry.ts';
import { formatRoutineResult, type RoutineResult } from './result.ts';
import { assertTrusted, isRecipeTrusted, writeHosts } from './trust.ts';
import { markVerified, recordRun, unmarkVerified } from './state.ts';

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
    const url = req.url.replace(/\{\{[^}]*\}\}/g, 'x');
    if (!URL.canParse(url)) throw new RastroError(`recipe request ${req.id} has no readable host`);
    const { host, hostname } = new URL(url);
    if (policy.allowHosts !== undefined && !hostAllowed(host, policy.allowHosts)) throw policyError(policy, `reaching ${host}`);
    if (isWriteRequest(req) && !requestAllowed(req.method, url, allowed)) {
      throw new RastroError(`recipe request ${req.id} writes to ${hostname}, outside the routine's allowWrite`, 'add the host to tool.allowWrite or fix the recipe');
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
  return withSessionLock(`${paths.cookies}.lock`, () => replayLocked(routine, session, values, secret, allowed, fetchImpl));
}

/** One HTTP run per session at a time: two would start from the same cookies,
 * and on a site that rotates them the first one logs the second out. */
async function withSessionLock<T>(file: string, fn: () => Promise<T>, waitMs = 60_000): Promise<T> {
  for (const deadline = Date.now() + waitMs; ; await new Promise((r) => setTimeout(r, 100))) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (!alive(file)) rmSync(file, { force: true });
      else if (Date.now() > deadline) throw new RastroError('another run of this session is still going; nothing was sent', 'wait for it, or use another session with -s');
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(file, { force: true });
  }
}

function alive(lock: string): boolean {
  try {
    process.kill(Number(readFileSync(lock, 'utf8')), 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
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
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  jar.save(paths.cookies);
  if (http.ok) markVerified(link.hash!, link.file, 'verified-links');
  else if (http.writes.length > 0) unmarkVerified(link.hash!, 'verified-links');

  const result: RoutineResult = {
    routine: routine.name,
    ok: http.ok,
    engine: 'http',
    stepsRun: http.requestsSent,
    writes: http.writes,
    verified: routine.verified,
  };
  if (http.finalUrl) result.finalUrl = http.finalUrl;
  if (!http.ok) {
    if (http.failedRequest) result.failedStep = http.failedRequest;
    result.reason = http.reason ?? 'unknown error';
    result.retrySafe = http.beforeWrite === true || (routine.tool.effect === 'read' && http.writes.every((w) => w.xhr === true));
  }

  // Nothing a replay prints may carry a secret the routine resolved.
  const registry = new SecretRegistry();
  for (const name of secret) registry.add(values[name]!);
  if (http.outputs) result.outputs = maskDeep(http.outputs, (t) => registry.mask(t)) as Record<string, unknown>;
  if (result.reason) result.reason = registry.mask(result.reason);
  if (result.finalUrl) result.finalUrl = registry.mask(result.finalUrl);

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
  const trustedOnly = opts.trustedOnly === true || loadPolicy().routines === 'trusted';
  // `flow link` writes a recipe nobody has read: without a person's word on
  // these bytes, a routine that needs trust goes through the browser.
  const recipeOk = !trustedOnly || (link?.hash !== undefined && isRecipeTrusted(link.hash));
  const usable = link?.state === 'fresh' && link.recipe !== undefined && recipeOk;
  if (trustedOnly) assertTrusted(routine);

  if (opts.engine === 'http') {
    if (!usable) {
      const why = !link ? 'this routine has no recipe' : link.state === 'stale' ? 'its recipe is stale' : !recipeOk ? 'nobody has approved its recipe (rastro routine trust)' : `its recipe is invalid: ${link.error ?? ''}`;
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

  const browser = await opts.callFn(session, 'routineRun', { file: routine.file, params, ...(trustedOnly ? { trustedOnly } : {}) }, { timeoutMs: opts.timeoutMs });
  if (fellBack === undefined) return browser;
  const data = browser.data as RoutineResult | null;
  if (!data) return browser;
  return asRpc({ ...data, fellBack });
}
