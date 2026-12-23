// Runs a routine in the browser, inside the daemon: the routine's write and
// upload allowlists applied for the run only, one login refresh when a step
// fails on a login page and nothing has been written yet, and a structured
// result that says whether a retry is safe. Lives in the daemon because only
// the daemon can scope the session's lists and knows which requests the run
// sent.

import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { expandHome } from '../core/files.ts';
import { RastroError } from '../core/types.ts';
import { navigationHosts, parseFlow, stepKind, substitute, type Flow, type FlowStep } from '../flow/format.ts';
import { evaluateCondition, runFlow, type RunFlowResult } from '../flow/runner.ts';
import { resolveRunValues, validateRoutineParams } from '../routines/params.ts';
import { contentHash, isVerified, markVerified, recordRun } from '../routines/state.ts';
import { bareOf, isWriteMethod, type RoutineResult, type WriteRecord } from '../routines/result.ts';
import { recipeFileHosts, recipePathFor } from '../link/recipe.ts';
import { assertTrustedText, resolveLoginFile, writeHosts } from '../routines/trust.ts';
import { assertWithin, clipWrites } from '../security/policy.ts';
import { assertInsideDirs } from '../security/sandbox.ts';
import type { EngineCore } from './engine.ts';
import { setPermissions } from './permissions.ts';
import { checkRecipe } from './link-run.ts';

/**
 * Every write the run sent, by time rather than by attribution: a POST that
 * lands after an action's quiet window is left unattributed, and missing it
 * here would tell the caller a retry is safe when it is not. Background
 * traffic (beacons, polling) and writes the guard blocked never count.
 */
function writesOf(core: EngineCore, firstAction: number): WriteRecord[] {
  const start = core.store.actions({ from: firstAction, limit: 1 })[0]?.t0;
  if (start === undefined) return [];
  const writes: WriteRecord[] = [];
  const seen = new Map<string, number>();
  for (const req of core.store.requests({ since: start })) {
    if (!isWriteMethod(req.method) || (req.redirectedFrom === undefined && req.bucket === 'background')) continue;
    if (req.failed !== undefined && /BLOCKED_BY_CLIENT/i.test(req.failed) && req.status === undefined && req.responseHeaders === undefined) continue;
    const key = `${req.method.toUpperCase()} ${req.url}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
    if (req.redirectedFrom !== undefined) continue;
    const write: WriteRecord = { method: req.method.toUpperCase(), path: bareOf(req.url) };
    if (req.resourceType !== 'document') write.xhr = true;
    if (req.status !== undefined) write.status = req.status;
    const location = req.responseHeaders?.['location'] ?? req.responseHeaders?.['Location'];
    if (location) write.location = new URL(location, req.url).href;
    writes.push(write);
  }
  for (const ev of core.store.events({ since: start })) {
    // What the guard let out is the truth; the request table only has what the
    // page's own target showed.
    if (ev.type === 'write_sent') {
      const d = ev.data as { method: string; url: string; resourceType: string };
      const key = `${d.method.toUpperCase()} ${d.url}`;
      const left = seen.get(key) ?? 0;
      if (left > 0) seen.set(key, left - 1);
      else writes.push({ method: d.method.toUpperCase(), path: bareOf(d.url), ...(d.resourceType === 'document' ? {} : { xhr: true }) });
    }
    if (ev.type === 'ws_sent') writes.push({ method: 'WEBSOCKET', path: bareOf(String(ev.data['url'] ?? '')), xhr: true });
  }
  return writes;
}

/** How long a routine that should write waits for a write that has not come yet. */
const LATE_WRITE_MS = 5000;

/** An editor that saves on its own does it seconds after the last key: closing the allowlist before that blocks the
 * very write the routine is for. Only a run that has sent nothing waits. */
async function waitForLateWrite(core: EngineCore, firstAction: number): Promise<void> {
  const deadline = Date.now() + LATE_WRITE_MS;
  while (writesOf(core, firstAction).length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  while (writesOf(core, firstAction).some((w) => w.status === undefined) && Date.now() < deadline + LATE_WRITE_MS) await new Promise((r) => setTimeout(r, 50));
}

function nextActionId(core: EngineCore): number {
  return (core.store.lastAction()?.id ?? 0) + 1;
}

function currentUrl(core: EngineCore): string | undefined {
  try {
    return core.session?.activePage().url();
  } catch {
    return undefined;
  }
}

export interface RoutineRunInput {
  file: string;
  params?: Record<string, unknown>;
  /** Refuse anything a person has not trusted, whatever the caller's list said. */
  trustedOnly?: boolean;
}

/** Every file the routine will upload, checked before its first step: found
 * half-way, a write has already gone out. */
function assertUploads(steps: FlowStep[], values: Record<string, string>, dirs: string[]): void {
  for (const step of steps) {
    const raw = step as unknown as Record<string, unknown>;
    const kind = stepKind(step);
    if (kind === 'if') {
      assertUploads(raw['then'] as FlowStep[], values, dirs);
      assertUploads((raw['else'] as FlowStep[] | undefined) ?? [], values, dirs);
    } else if (kind === 'upload') assertInsideDirs(substitute(raw['value'] as string, values), dirs);
  }
}

/** Writes the guard stopped during the run, by host. */
function blockedHosts(core: EngineCore, firstAction: number): string[] {
  const start = core.store.actions({ from: firstAction, limit: 1 })[0]?.t0;
  if (start === undefined) return [];
  return [...new Set(core.store.events({ since: start, types: ['blocked_write'] }).map((e) => String(e.data['host'])))];
}

export async function runRoutineInBrowser(core: EngineCore, input: RoutineRunInput): Promise<RoutineResult> {
  const text = readFileSync(input.file, 'utf8');
  const hash = contentHash(text);
  const flow: Flow = parseFlow(text);
  const name = basename(input.file).replace(/\.ya?ml$/i, '');
  if (!flow.tool) throw new RastroError(`${name} is a flow, not a routine`, 'add a tool: block to expose it');
  const tool = flow.tool;
  const loginText = tool.login === undefined ? undefined : readFileSync(resolveLoginFile(tool.login, input.file), 'utf8');
  if (input.trustedOnly === true || core.policy.routines === 'trusted') assertTrustedText(name, text, loginText);
  const values = validateRoutineParams(flow, input.params);

  // What the routine declares has to fit the policy; what is only read off its
  // steps is trimmed to it. A routine that says it reads gets no writes.
  const allowUpload = (tool.allowUpload ?? []).map((d) => resolve(expandHome(d)));
  assertWithin(core.policy, { allowWrite: tool.allowWrite, allowUpload });
  const allowWrite = writeHosts(flow, values, core.policy);

  // The run gets the routine's permissions and nothing of the session's, which
  // come back whatever happens.
  await core.open({});
  const previous = core.requireSession().permissions();
  setPermissions(core, { allowWrite, allowUpload, approveWrites: core.policy.approveWrites }, `routine ${name}`);

  const firstAction = nextActionId(core);
  let attemptFirst = firstAction;
  let loginRefreshed = false;
  let run: RunFlowResult;
  try {
    assertUploads(flow.steps, values, core.requireSession().uploadDirs);
    run = await runFlow({ core }, flow, { params: values });

    if (!run.ok && loginText !== undefined && tool.loginWhen !== undefined && writesOf(core, firstAction).length === 0) {
      if (await evaluateCondition(core, tool.loginWhen, [])) {
        const loginFlow = parseFlow(loginText);
        // The login form usually posts to its own host (an SSO one, often), so
        // widen the list for the login run by that flow's own hosts.
        const loginHosts = loginFlow.tool?.allowWrite ?? clipWrites(core.policy, navigationHosts(loginFlow.steps, {}));
        assertWithin(core.policy, { allowWrite: loginHosts });
        setPermissions(core, { allowWrite: [...new Set([...allowWrite, ...loginHosts])] }, `login ${tool.login!}`);
        const login = await runFlow({ core }, loginFlow, {});
        setPermissions(core, { allowWrite }, `routine ${name}`);
        if (!login.ok) {
          run = { ...run, reason: `login flow ${tool.login!} failed: ${login.reason ?? 'unknown error'}` };
        } else {
          loginRefreshed = true;
          attemptFirst = nextActionId(core);
          run = await runFlow({ core }, flow, { params: values });
        }
      }
    }
    if (run.ok && tool.effect !== 'read' && writesOf(core, firstAction).length === 0) await waitForLateWrite(core, firstAction);
  } catch (err) {
    // Before the first action nothing can have been sent, and the error says
    // more on its own. After it, the report of what was sent must survive.
    if (nextActionId(core) === firstAction) throw err;
    run = { ok: false, stepsRun: nextActionId(core) - firstAction, reason: core.secrets.mask(err instanceof Error ? err.message : String(err)), lines: [] };
  } finally {
    if (core.session !== undefined) setPermissions(core, previous, `end of ${name}`);
  }

  const lastAction = core.store.lastAction()?.id ?? 0;
  const finished = core.now();
  const writes = writesOf(core, firstAction);
  let recipe: string | undefined;
  if (run.ok) {
    markVerified(hash, input.file);
    // A good browser run refreshes the jar the HTTP replay of this flow uses.
    const recipeFile = recipePathFor(input.file);
    if (existsSync(recipeFile)) {
      await core.exportCookieJar(recipeFileHosts(recipeFile));
      if (lastAction >= attemptFirst) recipe = await checkRecipe(core, input.file, text, flow, resolveRunValues(flow, input.params ?? {}).values, { first: attemptFirst, last: lastAction, finished });
    }
  }

  const result: RoutineResult = {
    routine: name,
    ok: run.ok,
    engine: 'browser',
    stepsRun: run.stepsRun,
    writes,
    verified: run.ok || isVerified(hash),
  };
  if (run.ok && tool.effect !== 'read' && writes.length === 0) result.wroteNothing = true;
  const stopped = blockedHosts(core, firstAction);
  if (stopped.length > 0) {
    result.blockedHosts = stopped;
  }
  if (recipe) result.recipe = recipe;
  if (run.outputs) result.outputs = run.outputs;
  const finalUrl = currentUrl(core);
  if (finalUrl) result.finalUrl = finalUrl;
  if (lastAction >= firstAction) result.actions = { first: firstAction, last: lastAction };
  if (loginRefreshed) {
    result.loginRefreshed = true;
    if (lastAction >= attemptFirst) result.attemptActions = { first: attemptFirst, last: lastAction };
  }
  if (!run.ok) {
    const match = /^step (\S+) failed: ([\s\S]*)$/.exec(run.reason ?? '');
    if (match) {
      result.failedStep = match[1]!;
      result.reason = match[2]!;
    } else {
      result.reason = run.reason ?? 'unknown error';
    }
    // A read routine that only saw page-script POSTs (Moodle and Outlook send
    // them on their own while a capture waits) wrote nothing a retry repeats.
    result.retrySafe = writes.length === 0 || (tool.effect === 'read' && writes.every((w) => w.xhr === true));
  }

  recordRun(name, { at: new Date().toISOString(), ok: run.ok, engine: 'browser', hash, ...(run.ok ? {} : { reason: result.reason ?? '' }) });
  return result;
}
