// Runs a routine in the browser, inside the daemon: the routine's write and
// upload allowlists applied for the run only, one login refresh when a step
// fails on a login page and nothing has been written yet, and a structured
// result that says whether a retry is safe. Lives in the daemon because only
// the daemon can scope the session's lists and knows which requests the run
// sent.

import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { RastroError } from '../core/types.ts';
import { navigationHosts, parseFlow, type Flow } from '../flow/format.ts';
import { evaluateCondition, runFlow, type RunFlowResult } from '../flow/runner.ts';
import { resolveRunValues, validateRoutineParams } from '../routines/params.ts';
import { contentHash, isVerified, markVerified, recordRun } from '../routines/state.ts';
import type { RoutineResult } from '../routines/result.ts';
import { recipeFileHosts, recipePathFor } from '../link/recipe.ts';
import { assertTrustedText, resolveLoginFile } from '../routines/trust.ts';
import { assertWithin, clipWrites } from '../security/policy.ts';
import { blockedHint, permissionsOf, withPermissions } from './flows.ts';
import { waitForPendingSave, withTimeLimit, writesOf } from './run-writes.ts';
import type { EngineCore } from './engine.ts';
import { setPermissions } from './permissions.ts';
import { checkRecipe } from './link-run.ts';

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
  /** Refuse anything a person has not trusted, whatever the caller's list said. */
  trustedOnly?: boolean;
}

/** Hosts whose writes the allowlist stopped during the run; those cut because the run itself was stopped are another matter. */
function blockedHosts(core: EngineCore, firstAction: number): string[] {
  const start = core.store.actions({ from: firstAction, limit: 1 })[0]?.t0;
  if (start === undefined || core.stopReason !== undefined) return [];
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

  const permissions = permissionsOf(core, flow, values);
  const { allowWrite = [] } = permissions;

  let firstAction = nextActionId(core);
  let attemptFirst = firstAction;
  let loginRefreshed = false;
  let unsaved: string | undefined;
  /** Before the first action nothing can have been sent, and the error says
   * more on its own. After it, the report of what was sent must survive. */
  const reported = async (run: () => Promise<RunFlowResult>): Promise<RunFlowResult> => {
    try {
      return await run();
    } catch (err) {
      if (nextActionId(core) === firstAction) throw err;
      return { ok: false, stepsRun: nextActionId(core) - firstAction, reason: core.secrets.mask(err instanceof Error ? err.message : String(err)), lines: [] };
    }
  };
  const attempt = (which: Flow, params: Record<string, string>): Promise<RunFlowResult> => reported(() => runFlow({ core }, which, { params }));

  const run = await withTimeLimit(core, input.limitMs, () => withPermissions(core, permissions, `routine ${name}`, () => reported(async () => {
    // An open browser does not know what an HTTP run rotated in between.
    await core.importCookieJar();
    firstAction = attemptFirst = nextActionId(core);
    let result = await attempt(flow, values);

    if (!result.ok && loginText !== undefined && tool.loginWhen !== undefined && core.stopReason === undefined && writesOf(core, firstAction).length === 0) {
      if (await evaluateCondition(core, tool.loginWhen, [])) {
        const loginFlow = parseFlow(loginText);
        // The login form usually posts to its own host (an SSO one, often), so
        // widen the list for the login run by that flow's own hosts.
        const loginHosts = loginFlow.tool?.allowWrite ?? clipWrites(core.policy, navigationHosts(loginFlow.steps, {}));
        assertWithin(core.policy, { allowWrite: loginHosts });
        setPermissions(core, { allowWrite: [...new Set([...allowWrite, ...loginHosts])] }, `login ${tool.login!}`);
        const login = await attempt(loginFlow, {});
        setPermissions(core, { allowWrite }, `routine ${name}`);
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
  })));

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
  const stopped = blockedHosts(core, firstAction);
  if (stopped.length > 0) result.blockedHosts = stopped;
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
