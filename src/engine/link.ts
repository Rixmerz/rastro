// `flow link`: runs a flow in the browser (or takes an earlier run by action
// range) and compiles the requests it caused into an HTTP recipe next to the
// flow. Runs in the daemon, the only place that holds the raw trace and the
// secret registry the credential check needs.

import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { writePrivateFile } from '../core/files.ts';
import type { ActionRecord, RpcResult } from '../core/types.ts';
import { RastroError } from '../core/types.ts';
import { parseFlow, stepKind, substitute, type CaptureSpec, type Condition, type Expect, type Flow, type FlowStep } from '../flow/format.ts';
import { runFlow } from '../flow/runner.ts';
import { compileRecipe, NotLinkable } from '../link/compile.ts';
import { recipeHosts, recipePathFor, stringifyRecipe, type Recipe, type RecipeOutput } from '../link/recipe.ts';
import { readTraffic } from '../link/traffic.ts';
import { recipeDifference } from '../link/verify.ts';
import { linkStatus, recordLinkRun } from '../routines/link-state.ts';
import { isCallerParam, resolveRunValues } from '../routines/params.ts';
import { contentHash } from '../routines/state.ts';
import { isWriteMethod } from '../security/rules.ts';
import type { EngineCore } from './engine.ts';
import { keepPrevious } from './flows.ts';
import { assertRaw } from '../store/at-rest.ts';
import { bodyReader, runTraffic, sessionCookies, type RunRange } from './link-run.ts';
import { runRoutineInBrowser } from './routine-run.ts';

export interface FlowLinkInput {
  file: string;
  params?: Record<string, unknown> | undefined;
  from?: number | undefined;
  to?: number | undefined;
}

/** The parameters an upload step takes its files from. */
function fileParams(step: FlowStep): string[] {
  if (stepKind(step) !== 'upload') return [];
  const { value, values } = step as unknown as { value?: string; values?: string[] };
  return (values ?? [value ?? '']).map((v) => /^\{\{\s*([A-Za-z0-9_]+)\s*\}\}$/.exec(v)?.[1]).filter((p): p is string => p !== undefined);
}

/** Upload parameter by the name of the file it attached. */
function uploadParams(steps: FlowStep[], values: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const step of steps) {
    for (const param of fileParams(step)) if (values[param]) out[basename(values[param])] = param;
  }
  return out;
}

function allSteps(steps: FlowStep[]): FlowStep[] {
  return steps.flatMap((step) => {
    const raw = step as unknown as Record<string, unknown>;
    return stepKind(step) === 'if' ? [step, ...allSteps(raw['then'] as FlowStep[]), ...allSteps((raw['else'] as FlowStep[] | undefined) ?? [])] : [step];
  });
}

/** What the flow's text already rules out, so nobody has to publish something to find out. */
function notLinkableByDesign(steps: FlowStep[], values: Record<string, string>): string | undefined {
  const all = allSteps(steps);
  if (all.some((s) => stepKind(s) === 'if')) return 'the flow has an if, and a replay would always take the branch of the recording';
  if (all.some((s) => stepKind(s) === 'read')) return 'the flow reads page text (a read step), which needs a page';
  const files = all.flatMap(fileParams);
  if (new Set(files.map((p) => basename(values[p] ?? p))).size < new Set(files).size) return 'two uploads use files with the same name, which the browser reports alike';
  return undefined;
}

/** Parts of a target that are words of the page; the others are the locator's own. */
const TARGET_TEXTS = ['name', 'text', 'label', 'placeholder'];

/** What the author wrote, parameters left out: a constant that is meant, and the texts that can name a row. */
function writtenTexts(steps: FlowStep[]): string[] {
  return steps.flatMap((step) => {
    const kind = stepKind(step);
    const raw = step as unknown as Record<string, unknown>;
    if (kind === 'open' || kind === 'goto') {
      const url = raw[kind] as string;
      return url.includes('{{') ? url.split(/[/?&=#]/) : [url];
    }
    const target = (kind === 'press' || kind === 'scroll' ? raw['target'] : raw[kind]) as Record<string, unknown> | undefined;
    return [raw['value'], ...((raw['values'] as string[] | undefined) ?? []), ...(target !== null && typeof target === 'object' ? TARGET_TEXTS.map((k) => target[k]) : [])];
  }).filter((t): t is string => typeof t === 'string' && t !== '' && !t.includes('{{'));
}

interface FlowFacts {
  /** Texts the flow asserts or waits for. */
  says: string[];
  expected: string[];
  captures: (RecipeOutput & { pages?: number })[];
  visited: string[];
  waits: { t: number; ms: number }[];
}

const ACTION_KINDS = new Set(['open', 'goto', 'back', 'forward', 'reload', 'click', 'dblclick', 'hover', 'check', 'uncheck', 'fill', 'type', 'select', 'upload', 'press']);

/** What the steps say about the run, besides what they do. The flow has no
 * `if`, so its action steps and the run's actions go one to one. */
function factsOf(steps: FlowStep[], values: Record<string, string>, actions: ActionRecord[]): FlowFacts {
  const facts: FlowFacts = { says: [], expected: [], captures: [], visited: [], waits: [] };
  let done = 0;
  for (const step of steps) {
    const kind = stepKind(step);
    const raw = step as unknown as { open?: string; goto?: string; wait?: { text?: string; ms?: number }; assert?: Condition; capture?: CaptureSpec; expect?: Expect };
    if (ACTION_KINDS.has(kind)) done++;
    const address = raw.open ?? raw.goto;
    if (address !== undefined) facts.visited.push(substitute(address, values));
    for (const text of [raw.wait?.text, raw.assert?.text]) if (text !== undefined) facts.says.push(substitute(text, values));
    facts.expected.push(...(raw.expect?.requests ?? []), ...(raw.assert?.request === undefined ? [] : [raw.assert.request]));
    if (raw.capture) facts.captures.push({ as: step.as!, ...raw.capture });
    const before = actions[done - 1];
    if (raw.wait?.ms !== undefined && before) facts.waits.push({ t: before.t1 ?? before.t0, ms: raw.wait.ms });
  }
  return facts;
}

export async function linkFlow(core: EngineCore, input: FlowLinkInput): Promise<RpcResult> {
  const text = readFileSync(input.file, 'utf8');
  const flow = parseFlow(text);
  const provided = input.params ?? {};
  const { values, secret } = resolveRunValues(flow, provided);
  const why = notLinkableByDesign(flow.steps, values);
  if (why) throw notLinkable(`${why}; nothing was run`);

  const range = await runToLink(core, input, flow, provided);
  const { first, last } = range;
  const run = runTraffic(core, range);
  run?.requests.forEach(assertRaw);
  if (!run) throw new RastroError(`no actions #${first}-#${last} in this session`, 'check rastro history for the run to link');
  for (const name of secret) core.secrets.add(values[name]!);

  const callerParams = Object.entries(flow.params ?? {}).filter(([, def]) => isCallerParam(def)).map(([name]) => name);
  const cookies = await sessionCookies(core);
  const body = bodyReader(core);
  const { says, expected, captures, visited, waits } = factsOf(flow.steps, values, core.store.actions({ from: first, to: last }));

  let recipe: Recipe;
  try {
    recipe = compileRecipe({
      flow: basename(input.file).replace(/\.ya?ml$/i, ''),
      flowHash: contentHash(text),
      requests: run.requests,
      otherWrites: run.otherWrites,
      body,
      params: values,
      callerParams,
      secretParams: [...secret],
      uploads: uploadParams(flow.steps, values),
      uploadContent: (param) => (values[param] !== undefined && existsSync(values[param]) ? readFileSync(values[param]) : undefined),
      cookies,
      literals: writtenTexts(flow.steps),
      visited,
      containsSecret: (t) => core.secrets.mask(t) !== t,
      expected,
      captures,
      says,
      waits,
    });
    if (flow.tool && flow.tool.effect !== 'read' && !recipe.requests.some((r) => isWriteMethod(r.method))) throw new NotLinkable('the routine writes but its recipe would send no write');
    // A recipe that does not even give back the run it was made from is wrong already.
    const traffic = readTraffic(run.requests, body);
    traffic.unsupported.push(...run.otherWrites);
    const difference = await recipeDifference(recipe, { traffic, params: values }, cookies);
    if (difference !== undefined) throw new NotLinkable(`the recipe would not send what the browser sent: ${core.secrets.mask(difference)}`);
  } catch (err) {
    if (err instanceof NotLinkable) throw notLinkable(core.secrets.mask(err.message));
    throw err;
  }

  const out = recipePathFor(input.file);
  const written = stringifyRecipe(recipe);
  const kept = keepPrevious(out, written);
  writePrivateFile(out, written, { replace: true });
  const hash = contentHash(written);
  recordLinkRun(hash, Object.fromEntries(callerParams.map((name) => [name, values[name] ?? ''])));
  await core.exportCookieJar(recipeHosts(recipe));

  const { verified, missing } = linkStatus(hash, callerParams);
  const writes = recipe.requests.filter((r) => isWriteMethod(r.method)).length;
  const extracted = recipe.requests.flatMap((r) => Object.keys(r.extract ?? {}));
  const forms = recipe.requests.filter((r) => r.submit).map((r) => `${r.id} from ${r.submit!.page}`);
  const lines = [
    `linked ${recipe.requests.length} requests (${writes} writes) from actions #${first}-#${last}`,
    ...(forms.length > 0 ? [`forms filled in from the page of each run: ${forms.join(', ')}`] : []),
    ...(extracted.length > 0 ? [`extracted per run: ${extracted.join(', ')}`] : []),
    ...(recipe.warnings ?? []).map((w) => `warning: ${w}`),
    `saved to ${out}`,
    ...(kept ? [kept] : []),
    verified ? 'verified: auto runs it over http' : `not verified yet: ${missing!}`,
  ];
  return { text: lines.join('\n'), data: { file: out, requests: recipe.requests.length, writes, extracted, verified, warnings: recipe.warnings ?? [] }, files: [out] };
}

function notLinkable(why: string): RastroError {
  return new RastroError(`not linkable: ${why}`, 'the flow keeps running in the browser');
}

/** Runs the flow now, or takes the earlier run the caller points at. */
async function runToLink(core: EngineCore, input: FlowLinkInput, flow: Flow, provided: Record<string, unknown>): Promise<RunRange> {
  if (input.from !== undefined) return { first: input.from, last: input.to ?? core.store.lastAction()?.id ?? input.from };
  if (flow.tool) {
    const result = await runRoutineInBrowser(core, { file: input.file, params: provided });
    if (!result.ok || !result.actions) {
      throw new RastroError(`the run failed, nothing was linked: ${result.reason ?? 'unknown error'}`, 'fix the flow, or link an earlier good run with --from/--to');
    }
    return { ...(result.attemptActions ?? result.actions), finished: core.now() };
  }
  const first = (core.store.lastAction()?.id ?? 0) + 1;
  const result = await runFlow({ core }, flow, { params: Object.fromEntries(Object.entries(provided).map(([k, v]) => [k, String(v)])) });
  if (!result.ok) throw new RastroError(`the run failed, nothing was linked: ${result.reason ?? 'unknown error'}`);
  return { first, last: core.store.lastAction()?.id ?? first, finished: core.now() };
}
