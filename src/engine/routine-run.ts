// Runs a routine in the browser, inside the daemon: the routine's write and
// upload allowlists applied for the run only, one login refresh when a step
// fails on a login page and nothing has been written yet, and a structured
// result that says whether a retry is safe. Lives in the daemon because only
// the daemon can scope the session's lists and knows which requests the run
// sent.

import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { RastroError } from '../core/types.ts';
import { resolveFlowRef } from '../core/paths.ts';
import { navigationHosts, parseFlow, type Flow } from '../flow/format.ts';
import { evaluateCondition, runFlow, type RunFlowResult } from '../flow/runner.ts';
import { resolveRunValues, validateRoutineParams } from '../routines/params.ts';
import { contentHash, isVerified, markVerified, recordRun } from '../routines/state.ts';
import type { RoutineResult } from '../routines/result.ts';
import { recipeFileHosts, recipePathFor } from '../link/recipe.ts';
import { blockedHint, uploadDirsOf, withLists } from './flows.ts';
import { waitForPendingSave, withTimeLimit, writesOf } from './run-writes.ts';
import type { EngineCore } from './engine.ts';
import { checkRecipe } from './link-run.ts';

/** A `login:` reference: a sibling of the routine first, then the usual lookup. */
function resolveLoginFile(ref: string, routineFile: string): string {
  if (!ref.includes('/') && !/\.ya?ml$/i.test(ref)) {
    const sibling = join(dirname(routineFile), `${ref}.yaml`);
    if (existsSync(sibling)) return sibling;
  }
  return resolveFlowRef(ref);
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
  /** Milliseconds after which nothing more is sent. */
  limitMs?: number;
}

export async function runRoutineInBrowser(core: EngineCore, input: RoutineRunInput): Promise<RoutineResult> {
  const text = readFileSync(input.file, 'utf8');
  const hash = contentHash(text);
  const flow: Flow = parseFlow(text);
  const name = basename(input.file).replace(/\.ya?ml$/i, '');
  if (!flow.tool) throw new RastroError(`${name} is a flow, not a routine`, 'add a tool: block to expose it');
  const tool = flow.tool;
  const values = validateRoutineParams(flow, input.params);

  const allowWrite = tool.allowWrite ?? navigationHosts(flow.steps, values);
  const allowUpload = uploadDirsOf(tool.allowUpload);

  let firstAction = nextActionId(core);
  let attemptFirst = firstAction;
  let loginRefreshed = false;
  let unsaved: string | undefined;
  /** Whatever goes wrong after the first action is a failed run with its writes, never a bare error. */
  const attempt = async (which: Flow, params: Record<string, string>): Promise<RunFlowResult> => {
    try {
      return await runFlow({ core }, which, { params });
    } catch (err) {
      if (nextActionId(core) === firstAction) throw err;
      return { ok: false, stepsRun: 0, reason: (err as Error).message, lines: [] };
    }
  };

  const run = await withTimeLimit(core, input.limitMs, () => withLists(core, { allowWrite, allowUpload }, async () => {
    firstAction = attemptFirst = nextActionId(core);
    let result = await attempt(flow, values);

    if (!result.ok && tool.login !== undefined && tool.loginWhen !== undefined && core.stopReason === undefined && writesOf(core, firstAction).length === 0) {
      if (await evaluateCondition(core, tool.loginWhen, [])) {
        const loginFlow = parseFlow(readFileSync(resolveLoginFile(tool.login, input.file), 'utf8'));
        // The login form usually posts to its own host (an SSO one, often), so
        // widen the list for the login run by that flow's own hosts.
        const loginHosts = loginFlow.tool?.allowWrite ?? navigationHosts(loginFlow.steps, {});
        core.session?.applyOptions({ allowWrite: [...new Set([...allowWrite, ...loginHosts])] });
        const login = await attempt(loginFlow, {});
        core.session?.applyOptions({ allowWrite });
        if (!login.ok) {
          result = { ...result, reason: `login flow ${tool.login} failed: ${login.reason ?? 'unknown error'}` };
          if (login.blocked !== undefined) result.blocked = login.blocked;
        } else {
          loginRefreshed = true;
          attemptFirst = nextActionId(core);
          result = await attempt(flow, values);
        }
      }
    }
    // The page may still owe a save: its allowlist ends with this block.
    if (result.ok && tool.effect !== 'read') {
      const edit = await waitForPendingSave(core, attemptFirst);
      if (edit) unsaved = edit.name !== '' ? `«${edit.name}»` : `#${edit.id}`;
    }
    return result;
  }));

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
  else if (run.ok && unsaved !== undefined) result.unsaved = unsaved;
  if (recipe) result.recipe = recipe;
  if (run.outputs) result.outputs = run.outputs;
  const finalUrl = currentUrl(core);
  if (finalUrl) result.finalUrl = finalUrl;
  if (lastAction >= firstAction) result.actions = { first: firstAction, last: lastAction };
  if (loginRefreshed) {
    result.loginRefreshed = true;
    if (lastAction >= attemptFirst) result.attemptActions = { first: attemptFirst, last: lastAction };
  }
  if (run.blocked !== undefined) result.blocked = run.blocked;
  if (!run.ok) {
    const match = /^step (\S+) failed: ([\s\S]*)$/.exec(run.reason ?? '');
    if (match) {
      result.failedStep = match[1]!;
      result.reason = match[2]!;
    } else {
      result.reason = run.reason ?? 'unknown error';
    }
    if (run.blocked !== undefined) result.reason += ` · ${blockedHint(result.failedStep)}`;
    // A read routine that only saw page-script POSTs (Moodle and Outlook send
    // them on their own while a capture waits) wrote nothing a retry repeats.
    result.retrySafe = writes.length === 0 || (tool.effect === 'read' && writes.every((w) => w.xhr === true));
  }

  recordRun(name, { at: new Date().toISOString(), ok: run.ok, engine: 'browser', hash, ...(run.ok ? {} : { reason: result.reason ?? '' }) });
  return result;
}
