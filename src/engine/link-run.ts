// What a run of a flow sent, as the recipe compiler and its check read it, and
// the check itself: every good browser run of a linked flow is compared with
// what the recipe would have sent. Lives in the daemon, which holds the trace.

import { existsSync, readFileSync } from 'node:fs';
import type { RequestRecord } from '../core/types.ts';
import type { Flow } from '../flow/format.ts';
import { parseRecipe, recipePathFor } from '../link/recipe.ts';
import { isWrite } from '../link/runtime/template.ts';
import { readTraffic, type Traffic } from '../link/traffic.ts';
import { recipeDifference } from '../link/verify.ts';
import { linkStatus, recordLinkRun } from '../routines/link-state.ts';
import { contentHash } from '../routines/state.ts';
import type { EngineCore } from './engine.ts';

export interface RunRange {
  first: number;
  last: number;
  /** Session time the run returned, when it just happened: an autosave can
   * come after its last action went quiet. */
  finished?: number;
}

export interface RunTraffic {
  requests: RequestRecord[];
  /** Writes the request table does not hold: websockets, and what only the guard saw leave. */
  otherWrites: Traffic['unsupported'];
}

/** By time window, not attribution: on a real site the one request that
 * matters can land unattributed (Moodle's file upload did, inside the very
 * click that sent it). Only traffic already classified as background stays
 * out, and other tabs: one saving a draft meanwhile is not part of the run. */
export function runTraffic(core: EngineCore, { first, last, finished }: RunRange): RunTraffic | undefined {
  const actions = core.store.actions({ from: first, to: last });
  const since = actions[0]?.t0;
  if (since === undefined) return undefined;
  const until = finished ?? actions.at(-1)!.t1 ?? Number.MAX_SAFE_INTEGER;
  const events = core.store.events({ since, until, types: ['tab_open', 'write_sent', 'ws_sent'] });
  const tabs = new Set([...actions.map((a) => a.tabId), ...events.filter((e) => e.type === 'tab_open').map((e) => e.tabId)]);
  // Recorded from the guard's word alone, a request has no headers, body or answer: as a step it would be sent empty.
  const all = core.store.requests({ since, until }).filter((r) => Object.keys(r.requestHeaders).length > 0);
  // A write is never background, whatever its rhythm: leaving one out would link a recipe that does less.
  const requests = all.filter((r) => (r.bucket !== 'background' || isWrite(r.method)) && tabs.has(r.tabId));

  // The table can miss a write its page had no time to report; the guard let it out all the same.
  const seen = new Map<string, number>();
  const key = (method: string, url: string): string => `${method.toUpperCase()} ${url}`;
  for (const r of all) if (isWrite(r.method)) seen.set(key(r.method, r.url), (seen.get(key(r.method, r.url)) ?? 0) + 1);
  const otherWrites: Traffic['unsupported'] = [];
  for (const event of events) {
    if (!tabs.has(event.tabId)) continue;
    const { method = 'GET', url = '', resourceType = '' } = event.data as { method?: string; url?: string; resourceType?: string };
    if (event.type === 'ws_sent' && URL.canParse(url)) otherWrites.push({ method: 'WEBSOCKET', url, how: 'websocket' });
    if (event.type !== 'write_sent') continue;
    const left = seen.get(key(method, url)) ?? 0;
    if (left > 0) seen.set(key(method, url), left - 1);
    else otherWrites.push({ method: method.toUpperCase(), url, how: resourceType || 'not traced' });
  }
  return { requests, otherWrites };
}

export function bodyReader(core: EngineCore): (r: RequestRecord) => string | null {
  return (r) => (r.bodyHash ? (core.readBody(r.bodyHash)?.toString('utf8') ?? null) : null);
}

export async function sessionCookies(core: EngineCore): Promise<{ name: string; value: string }[]> {
  return core.session ? (await core.session.context.cookies()).map(({ name, value }) => ({ name, value })) : [];
}

/**
 * Compares a good run with the flow's recipe and notes the result. Returns the
 * line to show, or undefined when there is no recipe to check. A recipe
 * proved wrong stays wrong until it is linked again.
 */
export async function checkRecipe(core: EngineCore, file: string, flowText: string, flow: Flow, values: Record<string, string>, range: RunRange): Promise<string | undefined> {
  const recipeFile = recipePathFor(file);
  if (!existsSync(recipeFile)) return undefined;
  const text = readFileSync(recipeFile, 'utf8');
  let recipe;
  try {
    recipe = parseRecipe(text);
  } catch {
    return undefined;
  }
  if (recipe.flowHash !== contentHash(flowText)) return undefined;
  const hash = contentHash(text);
  if (linkStatus(hash, recipe.params).mismatch !== undefined) return undefined;
  const run = runTraffic(core, range);
  if (!run) return undefined;

  let difference: string | undefined;
  try {
    const traffic = readTraffic(run.requests, bodyReader(core));
    traffic.unsupported.push(...run.otherWrites);
    difference = await recipeDifference(recipe, { traffic, params: values }, await sessionCookies(core));
  } catch (err) {
    difference = (err as Error).message;
  }
  const given = Object.fromEntries(recipe.params.map((name) => [name, values[name] ?? flow.params?.[name]?.default ?? '']));
  if (difference !== undefined) {
    const reason = core.secrets.mask(difference);
    recordLinkRun(hash, given, reason);
    return `does not send what the browser sent (${reason}); it will not be used until you link the flow again`;
  }
  recordLinkRun(hash, given);
  const { verified, missing } = linkStatus(hash, recipe.params);
  return verified ? 'sends what the browser sent; verified, so auto runs it over http' : `sends what the browser sent; to verify it, ${missing!}`;
}
