// Executes a parsed Flow against a live session: navigation and target steps
// go through the same action pipeline agent/human actions use (source
// 'flow'), so their effects get the same attribution, summary and history
// entry. `wait`/`assert`/`if` are pure control flow with no action of their
// own. No file I/O here — src/engine/flows.ts reads/writes flow files and
// calls this with an already-parsed `Flow`.

import type { Locator, Page } from 'playwright-core';
import type { EffectSummary, RequestRecord, RpcResult } from '../core/types.ts';
import { RastroError } from '../core/types.ts';
import type { CaptureSpec, Condition, DialogStep, Expect, Flow, FlowStep, Modifier, MouseButton, ReadSpec, StepKind, Target, WaitSpec } from './format.ts';
import { INTO_VIEW, matchesRequestPattern, parseRequestPattern, referencedParams, stepKind, substitute, visitStepTexts } from './format.ts';
import { plainWords } from './credentials.ts';
import { toNavigableUrl } from '../core/target.ts';
import type { ActKind } from '../core/act-kinds.ts';
import { performAct } from '../engine/act.ts';
import { pageShows } from '../engine/wait.ts';
import { resolveBundle } from '../perception/locators.ts';
import { readText } from '../perception/read.ts';
import { project, selectJson } from './json-path.ts';
import { captureMorePages } from './pages.ts';
import { quote, sanitize } from '../format/text.ts';
import type { Session } from '../engine/session.ts';
import type { SecretRegistry } from '../security/redact.ts';
import { parseSecretRef, secretGet } from '../security/vault.ts';
import type { RunActionInput } from '../engine/engine.ts';

/** The slice of `EngineCore` the runner needs; `EngineCore` satisfies this
 * structurally, so callers pass `{ core: engineCoreInstance }` directly. */
export interface FlowRunnerCore {
  readonly session: Session | undefined;
  /** See `EngineCore.openedToCheck`. */
  readonly openedToCheck: boolean;
  readonly secrets: SecretRegistry;
  readonly store: { requests(q: { actionId?: number; since?: number }): RequestRecord[] };
  readonly timeoutMs: number;
  /** Time limit and cancellation for a Playwright call. */
  limits(timeout?: number): { timeout: number; signal?: AbortSignal };
  /** Why the run has to stop, if somebody asked (its caller left, its time ran out): waits must not go on. */
  readonly stopReason: string | undefined;
  /** Session clock (ms since the session started), the one requests carry. */
  now(): number;
  readBody(hash: string): Buffer | null;
  open(params: Record<string, unknown>): Promise<RpcResult>;
  runAction(input: RunActionInput): Promise<RpcResult>;
  /** `rastro wait`, for what only the engine sees. */
  wait(params: Record<string, unknown>): Promise<RpcResult>;
  /** The upload sandbox, shared with `act` rather than reimplemented: one rule
   * in one place is how the symlink case stays covered in both. */
  assertUploadAllowed(filePath: string): void;
}

export interface RunFlowOpts {
  from?: number;
  params?: Record<string, string>;
  /** Sees every finished step and may change what comes of it (`flow check`). */
  onStep?: (done: StepDone) => Promise<StepOutcome | 'stop'>;
}

export interface StepDone {
  step: FlowStep;
  kind: StepKind;
  label: string;
  outcome: StepOutcome;
}

export interface RunFlowResult {
  ok: boolean;
  stepsRun: number;
  failedStep?: number;
  reason?: string;
  /** Set when the run stopped at something only a person can answer: `captcha`, `2fa`, `bot-block`. */
  blocked?: string;
  lines: string[];
  /** What `read` and `capture` steps produced, by their `as` name. */
  outputs?: Record<string, unknown>;
}

export type StepOutcome = { ok: true } | { ok: false; message: string; blocked?: string };

function requirePage(core: FlowRunnerCore): Page {
  if (!core.session) throw new RastroError('no browser open', 'run rastro open <url>');
  return core.session.activePage();
}

function matchesUrlPattern(pathname: string, pattern: string): boolean {
  if (!pattern.includes('*')) return pathname === pattern;
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(pathname);
}

/** A pause that a cancelled run cuts short. */
async function pause(core: FlowRunnerCore, ms: number): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (core.stopReason !== undefined) throw new Error(core.stopReason);
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, end - Date.now())));
  }
}

async function waitForUrlPattern(core: FlowRunnerCore, pattern: string, timeoutMs = core.timeoutMs): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (matchesUrlPattern(new URL(requirePage(core).url()).pathname, pattern)) return;
    if (Date.now() - start >= timeoutMs) throw new Error(`timed out waiting for url ${pattern}`);
    await pause(core, 50);
  }
}

function describeRequestMismatch(pattern: string, requests: RequestRecord[]): string {
  const { method, path } = parseRequestPattern(pattern);
  const candidate = requests.find(
    (r) => r.method.toUpperCase() === method && matchesUrlPattern(new URL(r.url).pathname, path),
  );
  if (!candidate) return `expected ${pattern}, got no matching request`;
  const got = candidate.status !== undefined ? String(candidate.status) : (candidate.failed ?? 'failed');
  return `expected ${pattern}, got ${got}`;
}

/** How long a target may take to appear: the action before it went quiet, but a slow answer can still be on its way. */
const APPEAR_MS = 3000;

async function resolve(core: FlowRunnerCore, page: Page, target: Target): Promise<Locator> {
  const deadline = Date.now() + Math.min(APPEAR_MS, core.timeoutMs);
  for (;;) {
    try {
      return await resolveBundle(page, target);
    } catch (err) {
      if (Date.now() >= deadline || core.stopReason !== undefined) throw err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

function targetLabel(target: Target): string {
  return target.label ?? target.name ?? target.text ?? target.placeholder ?? target.testId ?? '';
}

/** Fields with a pass of their own: `value` and the URLs track secrets, a branch is substituted when it runs. */
const OWN_PASS = new Set(['value', 'values', 'press', 'dialog', 'open', 'goto', 'then', 'else']);

function substituteDeep(node: unknown, values: Record<string, string>): unknown {
  if (typeof node === 'string') return substitute(node, values);
  if (Array.isArray(node)) return node.map((n) => substituteDeep(n, values));
  if (node !== null && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, substituteDeep(v, values)]));
  return node;
}

/** Targets, conditions and expectations take `{{param}}` like values do. */
function substituteStep(step: FlowStep, values: Record<string, string>): FlowStep {
  return Object.fromEntries(Object.entries(step).map(([k, v]) => [k, OWN_PASS.has(k) ? v : substituteDeep(v, values)])) as unknown as FlowStep;
}

/** Every `{{…}}` must name a param with a value before the first step runs: found half-way, a write has already gone out. */
function checkReferences(steps: FlowStep[], values: Record<string, string>, first: number): void {
  steps.forEach((step, i) => {
    if (i < first) return;
    visitStepTexts(step, (text) => {
      for (const m of text.matchAll(/\{\{([^{}]*)\}\}/g)) {
        const name = m[1]!.trim();
        if (!/^[a-zA-Z0-9_]+$/.test(name)) throw new RastroError(`step ${i + 1}: {{${m[1]!}}} is not a parameter reference; nothing was run`, 'names take letters, digits and _; to send the braces as text, pass them in a parameter');
        if (!Object.hasOwn(values, name)) throw new RastroError(`step ${i + 1}: no value for param ${name}; nothing was run`, `pass --param ${name}=…`);
      }
    });
  });
}

/** Every file has to be one the run may read, before anything is sent. Returns what is wrong, by step. */
function checkUploads(core: FlowRunnerCore, steps: FlowStep[], values: Record<string, string>, first: number): { step: number; message: string } | undefined {
  const problem = (step: FlowStep): string | undefined => {
    const raw = step as unknown as Record<string, unknown>;
    const files = 'upload' in raw ? ((raw['values'] as string[] | undefined) ?? [raw['value'] as string]) : [];
    for (const given of files) {
      const file = substitute(given, values);
      try {
        core.assertUploadAllowed(file);
      } catch (err) {
        return `${(err as Error).message}: ${quote(file, 120)}; nothing was run`;
      }
    }
    for (const branch of [raw['then'], raw['else']]) {
      for (const inner of (branch as FlowStep[] | undefined) ?? []) {
        const found = problem(inner);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  };
  for (let i = first; i < steps.length; i++) {
    const message = problem(steps[i]!);
    if (message !== undefined) return { step: i + 1, message };
  }
  return undefined;
}

/**
 * Resolves the flow's parameters, including `secret:<name>` references against
 * the keyring. This runs inside the daemon on purpose: had the CLI resolved
 * them, the value would have to travel as an RPC parameter and would show up in
 * the argv of anything spawned in between. A missing entry throws here, before
 * the first step, rather than half-way through a login.
 */
function buildParamValues(
  flow: Flow,
  provided: Record<string, string> | undefined,
  secrets: SecretRegistry,
): Record<string, string> {
  const values: Record<string, string> = {};
  const fromKeyring = (name: string, ref: string): string => {
    const value = fromVault(name, ref);
    // Anything out of the keyring is a secret whether or not the flow said so.
    // The declaration has to be created when it is missing, not just updated:
    // `--param pw=secret:x` against a flow that never declared `pw` would
    // otherwise be recorded with secret=false, and the ActionRecord keeps the
    // raw value — the registry masks output, not storage.
    flow.params ??= {};
    (flow.params[name] ??= {}).secret = true;
    secrets.add(value);
    return value;
  };
  for (const [name, def] of Object.entries(flow.params ?? {})) {
    if (def.from !== undefined) values[name] = fromKeyring(name, def.from);
    else if (def.default !== undefined) values[name] = def.default;
  }
  for (const [name, raw] of Object.entries(provided ?? {})) {
    values[name] = parseSecretRef(raw) === null ? raw : fromKeyring(name, raw);
  }
  return values;
}

function fromVault(param: string, ref: string): string {
  const entry = parseSecretRef(ref);
  if (entry === null) throw new RastroError(`param ${param}: "${ref}" is not a secret reference`, 'use secret:<name>');
  const value = secretGet(entry);
  if (value === null) {
    throw new RastroError(`param ${param}: no secret «${entry}» in the keyring`, `store it: rastro secret set ${entry}`);
  }
  return value;
}

/** Substitutes `raw`'s params and, if any referenced param is `secret`,
 * registers its resolved value with the secret registry and reports the
 * value as secret so the recorded action masks it. */
function resolveValue(
  raw: string,
  flow: Flow,
  paramValues: Record<string, string>,
  secrets: SecretRegistry,
): { value: string; secret: boolean } {
  const names = referencedParams(raw);
  const secret = names.some((n) => flow.params?.[n]?.secret === true);
  const value = substitute(raw, paramValues);
  if (secret) {
    for (const name of names) {
      if (flow.params?.[name]?.secret && paramValues[name] !== undefined) secrets.add(paramValues[name]);
    }
  }
  return { value, secret };
}

/** How long an expected request may still take after the action itself went quiet. */
const LATE_REQUEST_MS = 5000;

/** An editor that saves on its own does it a second or more after the last key, past the action's quiet window. */
async function withLateRequests(core: FlowRunnerCore, patterns: string[], own: RequestRecord[], since: number): Promise<RequestRecord[]> {
  const deadline = Date.now() + LATE_REQUEST_MS;
  for (;;) {
    const seen = [...own, ...core.store.requests({ since })];
    const answered = (pattern: string): boolean => {
      const { method, path } = parseRequestPattern(pattern);
      return seen.some((r) => matchesRequestPattern(pattern, r) || (r.method.toUpperCase() === method && matchesUrlPattern(new URL(r.url).pathname, path) && (r.status !== undefined || r.failed !== undefined)));
    };
    if (patterns.every(answered) || Date.now() >= deadline) return seen;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function checkExpect(core: FlowRunnerCore, expect: Expect, requests: RequestRecord[]): Promise<StepOutcome> {
  if (expect.url !== undefined) {
    try {
      await waitForUrlPattern(core, expect.url, Math.min(APPEAR_MS, core.timeoutMs));
    } catch {
      return { ok: false, message: `expected url ${expect.url}, got ${new URL(requirePage(core).url()).pathname}` };
    }
  }
  if (expect.requests) {
    for (const pattern of expect.requests) {
      if (!requests.some((r) => matchesRequestPattern(pattern, r))) {
        return { ok: false, message: describeRequestMismatch(pattern, requests) };
      }
    }
  }
  return { ok: true };
}

interface RunCtx {
  core: FlowRunnerCore;
  flow: Flow;
  paramValues: Record<string, string>;
  lines: string[];
  /** The requests of the last action step, and the session time it began. */
  reqRef: { current: RequestRecord[]; since: number };
  countRef: { count: number };
  outputs: Record<string, unknown>;
  onStep?: RunFlowOpts['onStep'];
  /** Tabs that were open before the run, but for the one it starts in. */
  foreignTabs: Set<string>;
  /** Session time the run started: a capture only looks at what came after. */
  startedAt: number;
}

/** A value leaves the run masked, whatever its shape. */
function maskValue(core: FlowRunnerCore, value: unknown): unknown {
  // Value by value: masking the JSON text breaks it when a secret is a number, and misses one that JSON escapes.
  if (typeof value === 'string') return core.secrets.mask(value);
  if (typeof value === 'number') return core.secrets.mask(String(value)) === String(value) ? value : core.secrets.mask(String(value));
  if (Array.isArray(value)) return value.map((v) => maskValue(core, v));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [core.secrets.mask(k), maskValue(core, v)]));
  return value;
}

async function runRead(ctx: RunCtx, step: FlowStep, label: string): Promise<StepOutcome> {
  const spec = (step as unknown as { read: ReadSpec }).read;
  try {
    const page = requirePage(ctx.core);
    const locator = spec.target ? await resolve(ctx.core, page, spec.target) : undefined;
    const result = await readText(page, {
      region: spec.region,
      locator,
      find: spec.find,
      max: spec.max,
      timeoutMs: ctx.core.timeoutMs,
    });
    ctx.outputs[step.as!] = maskValue(ctx.core, result.text);
    ctx.lines.push(`[${label}] read ${step.as!} · ${result.chars} chars from ${result.region}`);
    return { ok: true };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

async function runCapture(ctx: RunCtx, step: FlowStep, label: string): Promise<StepOutcome> {
  const spec = (step as unknown as { capture: CaptureSpec }).capture;
  const pattern = spec.request;
  const deadline = Date.now() + ctx.core.timeoutMs;
  // Bodies are stored once the response finishes loading, a beat after the
  // request itself shows up: wait for one that has it.
  for (;;) {
    const match = ctx.core.store
      .requests({ since: ctx.startedAt })
      .filter((r) => r.bodyHash !== undefined && matchesRequestPattern(pattern, r))
      .at(-1);
    if (match) {
      const body = ctx.core.readBody(match.bodyHash!);
      let json: unknown;
      try {
        json = JSON.parse(body?.toString('utf8') ?? '');
      } catch {
        return { ok: false, message: `capture ${step.as!}: ${match.id} did not answer JSON` };
      }
      if (spec.pages !== undefined && spec.pages > 1) {
        try {
          const more = await captureMorePages(requirePage(ctx.core), match, json, spec.pages, ctx.core.timeoutMs);
          json = more.json;
          if (more.note) ctx.lines.push(`[${label}] capture ${step.as!}: ${more.note}`);
        } catch (err) {
          return { ok: false, message: `capture ${step.as!}: ${err instanceof Error ? err.message : String(err)}` };
        }
      }
      let value = spec.json === undefined ? json : selectJson(json, spec.json);
      if (value === undefined) return { ok: false, message: `capture ${step.as!}: ${spec.json!} selected nothing in ${match.id}` };
      if (spec.fields) value = project(value, spec.fields);
      ctx.outputs[step.as!] = maskValue(ctx.core, value);
      const size = Array.isArray(value) ? `${value.length} items` : typeof value;
      ctx.lines.push(`[${label}] capture ${step.as!} · ${size} from ${match.id}`);
      return { ok: true };
    }
    if (Date.now() >= deadline) return { ok: false, message: `capture ${step.as!}: no ${pattern} with a JSON body in this run` };
    if (ctx.core.stopReason !== undefined) return { ok: false, message: ctx.core.stopReason };
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function runActionStep(ctx: RunCtx, step: FlowStep, kind: StepKind, label: string): Promise<StepOutcome> {
  const raw = step as unknown as Record<string, unknown>;
  const expect = raw['expect'] as Expect | undefined;
  const { core, flow, paramValues, lines, reqRef } = ctx;

  try {
    let result: RpcResult;
    const before = core.now();
    const { dialog } = raw as { dialog?: DialogStep };
    const answer: RunActionInput['dialog'] = dialog === undefined ? undefined
      : typeof dialog === 'string' ? { action: dialog }
      : { action: 'accept', text: resolveValue(dialog.accept, flow, paramValues, core.secrets).value };
    const act = (input: RunActionInput): Promise<RpcResult> => core.runAction(answer ? { ...input, dialog: answer } : input);

    switch (kind) {
      case 'open':
      case 'goto': {
        const { value, secret } = resolveValue(raw[kind] as string, flow, paramValues, core.secrets);
        const url = toNavigableUrl(value);
        result = await act({
          kind,
          source: 'flow',
          value: url,
          secret,
          perform: async (page) => {
            await page.goto(url, { ...core.limits(), waitUntil: 'domcontentloaded' });
          },
        });
        break;
      }
      case 'back':
        result = await act({
          kind: 'back',
          source: 'flow',
          perform: async (page) => {
            await page.goBack({ ...core.limits(), waitUntil: 'domcontentloaded' });
          },
        });
        break;
      case 'forward':
        result = await act({
          kind: 'forward',
          source: 'flow',
          perform: async (page) => {
            await page.goForward({ ...core.limits(), waitUntil: 'domcontentloaded' });
          },
        });
        break;
      case 'reload':
        result = await act({
          kind: 'reload',
          source: 'flow',
          perform: async (page) => {
            await page.reload({ ...core.limits(), waitUntil: 'domcontentloaded' });
          },
        });
        break;
      case 'click':
      case 'dblclick':
      case 'hover':
      case 'check':
      case 'uncheck':
      case 'fill':
      case 'type':
      case 'select':
      case 'upload':
      case 'press':
      case 'scroll':
      case 'drag':
        result = await act(actInput(ctx, raw, kind));
        break;
      default:
        return { ok: true };
    }

    lines.push(`[${label}] ${result.text}`);
    const { action: actionId, summary } = result.data as { action: number; summary?: EffectSummary };
    const own = core.store.requests({ actionId });
    reqRef.since = before;
    reqRef.current = own;

    const blocked = summary?.blocked;
    if (blocked !== undefined && flow.onBlocked !== 'continue' && !(blocked === '2fa' && typesCode(flow.steps))) {
      return { ok: false, message: `blocked: ${blocked}. A person has to answer it`, blocked };
    }

    if (expect?.requests) reqRef.current = await withLateRequests(core, expect.requests, own, before);
    if (expect) {
      const outcome = await checkExpect(core, expect, reqRef.current);
      const held = [...new Set(summary?.blockedWrites ?? [])];
      if (!outcome.ok && held.length > 0) outcome.message += `. Its write was blocked: rastro open --allow-write ${held.map((h) => sanitize(h, 80)).join(',')}`;
      return outcome;
    }
    return { ok: true };
  } catch (err) {
    const message = err instanceof RastroError ? err.message : err instanceof Error ? err.message : String(err);
    return { ok: false, message };
  }
}

/** Whether the flow itself types a one-time code: then the page that asks for one is where it wants to be. */
function typesCode(steps: FlowStep[]): boolean {
  return steps.some((step) => {
    const raw = step as unknown as Record<string, unknown>;
    const target = (raw['fill'] ?? raw['type']) as Target | undefined;
    if (target && /\b(?:otp|totp|2fa|mfa|code|codigo)\b/.test(plainWords(Object.values(target).join(' ')))) return true;
    return typesCode((raw['then'] as FlowStep[] | undefined) ?? []) || typesCode((raw['else'] as FlowStep[] | undefined) ?? []);
  });
}

/** The action of a step that touches the page: it is performed by what `rastro act` uses. */
function actInput(ctx: RunCtx, raw: Record<string, unknown>, kind: ActKind & StepKind): RunActionInput {
  const { core, flow, paramValues } = ctx;
  const target = (kind === 'press' || kind === 'scroll' ? raw['target'] : raw[kind]) as Target | undefined;
  const to = raw['to'] as Target | undefined;
  const { value: single, values: list, button, modifiers, until } = raw as { value?: string; values?: string[]; button?: MouseButton; modifiers?: Modifier[]; until?: string };
  const given =
    kind === 'press' ? [raw['press'] as string]
    : kind === 'scroll' ? (raw['scroll'] === INTO_VIEW ? [] : [raw['scroll'] as string])
    : (list ?? (single === undefined ? [] : [single]));
  const resolved = given.map((v) => resolveValue(v, flow, paramValues, core.secrets));
  const values = resolved.map((v) => v.value);
  const secret = resolved.some((v) => v.secret);
  if (kind === 'upload') for (const file of values) core.assertUploadAllowed(file);
  const several = values.length > 1;

  return {
    kind,
    source: 'flow',
    ...(target ? { target, targetName: targetLabel(target) } : {}),
    ...(values.length === 1 ? { value: values[0]! } : {}),
    secret,
    record: {
      ...(several ? { values: secret ? values.map(() => '•••') : values } : {}),
      ...(button ? { button } : {}),
      ...(modifiers ? { modifiers } : {}),
      ...(until === undefined ? {} : { until }),
    },
    perform: async (page, action) => {
      const locator = target ? await resolve(core, page, target) : undefined;
      if (raw['by'] === 'value') {
        await locator!.selectOption(values.map((value) => ({ value })), core.limits());
        return;
      }
      // A flow written by hand, or imported, may not know that a field is a dropdown.
      const dropdown = kind === 'fill' && (await locator!.evaluate((el) => el instanceof HTMLSelectElement));
      const done = await performAct({
        page,
        locator,
        params: {
          kind: dropdown ? 'select' : kind,
          ...(target ? { ref: quote(targetLabel(target), 60) } : {}),
          ...(several ? { values } : values.length === 1 ? { value: values[0]! } : {}),
          button, modifiers, until,
          ...(to ? { to: DROP_REF } : {}),
        },
        resolve: () => resolve(core, page, to!),
        assertUploadAllowed: (path) => {
          core.assertUploadAllowed(path);
        },
        secret,
        ...core.limits(),
      });
      if (done.note !== undefined) action.note = done.note;
      if (done.after) action.after = done.after;
      if (done.to) action.to = done.to;
    },
  };
}

/** `performAct` takes the end of a drag as a ref: this one stands for the step's `to`. */
const DROP_REF = 'e0';

/** Goes on in another tab of the run: the newest one at the address, once it is there. */
async function runTab(ctx: RunCtx, step: FlowStep, label: string): Promise<StepOutcome> {
  const { url } = (step as unknown as { tab: { url: string } }).tab;
  const { core } = ctx;
  requirePage(core);
  const at = (address: string): boolean => URL.canParse(address) && matchesUrlPattern(new URL(address).pathname, url);
  for (const deadline = Date.now() + core.timeoutMs; ; await new Promise((r) => setTimeout(r, 100))) {
    // A tab that was open before is somebody's: the run has no business in it.
    const mine = core.session!.allTabs().filter((t) => !ctx.foreignTabs.has(t.id));
    const tab = mine.findLast((t) => at(t.page.url()));
    if (tab) {
      core.session!.activeTabId = tab.id;
      ctx.lines.push(`[${label}] tab ${tab.id} at ${url}`);
      return { ok: true };
    }
    if (Date.now() >= deadline || core.stopReason !== undefined) return { ok: false, message: `no tab at ${url} · open: ${mine.map((t) => quote(t.page.url(), 80)).join(', ')}` };
  }
}

async function runWait(ctx: RunCtx, step: FlowStep, label: string): Promise<StepOutcome> {
  const wait = (step as unknown as Record<string, unknown>)['wait'] as WaitSpec;
  try {
    if (wait.text !== undefined) {
      await waitForText(ctx.core, wait.text, ctx.core.timeoutMs);
    }
    if (wait.gone !== undefined) {
      const deadline = Date.now() + ctx.core.timeoutMs;
      while (await pageShows(requirePage(ctx.core), wait.gone)) {
        if (Date.now() >= deadline || ctx.core.stopReason !== undefined) throw new Error(`text ${quote(wait.gone)} is still on the page`);
        await new Promise((r) => setTimeout(r, 60));
      }
    }
    if (wait.download) await ctx.core.wait({ download: true, timeoutMs: ctx.core.timeoutMs });
    if (wait.url !== undefined) {
      await waitForUrlPattern(ctx.core, wait.url);
    }
    if (wait.ms !== undefined) {
      await pause(ctx.core, wait.ms);
    }
    ctx.lines.push(`[${label}] wait`);
    return { ok: true };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

async function waitForText(core: FlowRunnerCore, text: string, timeout: number): Promise<void> {
  for (const deadline = Date.now() + timeout; ; await new Promise((r) => setTimeout(r, 60))) {
    if (await pageShows(requirePage(core), text)) return;
    if (Date.now() >= deadline || core.stopReason !== undefined) throw new Error(`text ${quote(text)} is not on the page`);
  }
}

/** Every field given has to hold; the first that does not is the one named. */
async function runAssert(ctx: RunCtx, step: FlowStep, label: string): Promise<StepOutcome> {
  const condition = (step as unknown as Record<string, unknown>)['assert'] as Condition;
  const { core, reqRef } = ctx;
  try {
    if (condition.text !== undefined) await waitForText(core, condition.text, 1000);
    if (condition.url !== undefined) {
      const pathname = new URL(requirePage(core).url()).pathname;
      if (!matchesUrlPattern(pathname, condition.url)) throw new Error(`expected url ${condition.url}, got ${pathname}`);
    }
    if (condition.request !== undefined) {
      const seen = await withLateRequests(core, [condition.request], reqRef.current, reqRef.since);
      if (!seen.some((r) => matchesRequestPattern(condition.request!, r))) throw new Error(describeRequestMismatch(condition.request, seen));
    }
    ctx.lines.push(`[${label}] assert`);
    return { ok: true };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

export async function evaluateCondition(core: FlowRunnerCore, condition: Condition, prevRequests: RequestRecord[]): Promise<boolean> {
  if (condition.text !== undefined) {
    if (!core.session) return false;
    try {
      await waitForText(core, condition.text, 1000);
    } catch {
      return false;
    }
  }
  if (condition.url !== undefined) {
    if (!core.session) return false;
    if (!matchesUrlPattern(new URL(core.session.activePage().url()).pathname, condition.url)) return false;
  }
  if (condition.request !== undefined && !prevRequests.some((r) => matchesRequestPattern(condition.request!, r))) return false;
  return condition.text !== undefined || condition.url !== undefined || condition.request !== undefined;
}

type StepsOutcome = { ok: true; stopped?: true } | { ok: false; failLabel: string; message: string; blocked?: string };

async function runSteps(ctx: RunCtx, steps: FlowStep[], labelPrefix: string | undefined, startIndex: number): Promise<StepsOutcome> {
  for (let i = startIndex; i < steps.length; i++) {
    const step = substituteStep(steps[i]!, ctx.paramValues);
    const label = labelPrefix ? `${labelPrefix}.${i + 1}` : `${i + 1}`;
    const kind = stepKind(step);
    if (ctx.core.stopReason !== undefined) return { ok: false, failLabel: label, message: `not run, ${ctx.core.stopReason}` };
    ctx.countRef.count++;

    if (kind === 'if') {
      const ifStep = step as unknown as { if: Condition; then: FlowStep[]; else?: FlowStep[] };
      const taken = await evaluateCondition(ctx.core, ifStep.if, ctx.reqRef.current);
      ctx.lines.push(`[${label}] if ${taken ? 'then' : 'else'}`);
      const branch = taken ? ifStep.then : (ifStep.else ?? []);
      const sub = await runSteps(ctx, branch, label, 0);
      if (!sub.ok || sub.stopped) return sub;
      continue;
    }

    let outcome =
      kind === 'wait' ? await runWait(ctx, step, label)
      : kind === 'tab' ? await runTab(ctx, step, label)
      : kind === 'assert' ? await runAssert(ctx, step, label)
      : kind === 'read' ? await runRead(ctx, step, label)
      : kind === 'capture' ? await runCapture(ctx, step, label)
      : await runActionStep(ctx, step, kind, label);

    if (ctx.onStep) {
      const verdict = await ctx.onStep({ step, kind, label, outcome });
      if (verdict === 'stop') return { ok: true, stopped: true };
      outcome = verdict;
    }
    if (!outcome.ok) {
      // Cut half-way: the step failed because its writes were, and the reason is the one that matters.
      const message = ctx.core.stopReason !== undefined && !outcome.message.includes(ctx.core.stopReason) ? `${outcome.message} (${ctx.core.stopReason})` : outcome.message;
      return { ok: false, failLabel: label, message, ...(outcome.blocked !== undefined ? { blocked: outcome.blocked } : {}) };
    }
  }
  return { ok: true };
}

/** The host a flow opens first, however deep. */
function firstNavigationHost(steps: FlowStep[], values: Record<string, string>): string | undefined {
  for (const step of steps) {
    const raw = step as unknown as Record<string, unknown>;
    const url = raw['open'] ?? raw['goto'];
    if (typeof url === 'string') {
      const full = toNavigableUrl(substitute(url, values));
      return URL.canParse(full) ? new URL(full).hostname : undefined;
    }
    for (const branch of [raw['then'], raw['else']]) {
      const host = firstNavigationHost((branch as FlowStep[] | undefined) ?? [], values);
      if (host !== undefined) return host;
    }
  }
  return undefined;
}

export async function runFlow(
  ctxIn: { core: FlowRunnerCore },
  flow: Flow,
  opts: RunFlowOpts,
): Promise<RunFlowResult> {
  const { core } = ctxIn;
  const paramValues = buildParamValues(flow, opts.params, core.secrets);
  const startIndex = (opts.from ?? 1) - 1;
  if (startIndex < 0 || (startIndex >= flow.steps.length && flow.steps.length > 0)) {
    throw new RastroError(`no step ${startIndex + 1}: the flow has ${flow.steps.length}; nothing was run`);
  }
  checkReferences(flow.steps, paramValues, startIndex);

  if (!core.session || core.openedToCheck) {
    // A flow is a script the caller chose to run, not an agent probing an
    // unfamiliar site: allow writes to the host it opens, the same way
    // `rastro open --allow-write` would for an interactive session.
    const host = firstNavigationHost(flow.steps.slice(startIndex), paramValues);
    if (host !== undefined) await core.open({ allowWrite: [host] });
  }
  const ctx: RunCtx = {
    core,
    flow,
    paramValues,
    lines: [],
    reqRef: { current: [], since: core.now() },
    countRef: { count: 0 },
    outputs: {},
    startedAt: core.now(),
    foreignTabs: new Set(core.session?.allTabs().map((t) => t.id).filter((id) => id !== core.session!.activeTabId)),
    ...(opts.onStep ? { onStep: opts.onStep } : {}),
  };

  const badFile = core.session ? checkUploads(core, flow.steps, paramValues, startIndex) : undefined;
  const outcome: StepsOutcome = badFile
    ? { ok: false, failLabel: String(badFile.step), message: badFile.message }
    : await runSteps(ctx, flow.steps, undefined, startIndex);
  const outputs = Object.keys(ctx.outputs).length > 0 ? { outputs: ctx.outputs } : {};

  if (!outcome.ok) {
    const message = core.secrets.mask(`step ${outcome.failLabel} failed: ${outcome.message}`);
    ctx.lines.push(message);
    const numericStep = Number(outcome.failLabel.split('.')[0]);
    if (numericStep < flow.steps.length && !badFile) ctx.lines.push(`not run: ${numericStep + 1 === flow.steps.length ? `step ${flow.steps.length}` : `steps ${numericStep + 1}-${flow.steps.length}`}`);
    return { ok: false, stepsRun: ctx.countRef.count, failedStep: numericStep, reason: message, lines: ctx.lines, ...(outcome.blocked !== undefined ? { blocked: outcome.blocked } : {}), ...outputs };
  }

  if (!outcome.stopped) ctx.lines.push(`flow ${quote(flow.name)} passed (${ctx.countRef.count} steps)`);
  return { ok: true, stepsRun: ctx.countRef.count, lines: ctx.lines, ...outputs };
}
