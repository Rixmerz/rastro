// Executes a parsed Flow against a live session: navigation and target steps
// go through the same action pipeline agent/human actions use (source
// 'flow'), so their effects get the same attribution, summary and history
// entry. `wait`/`assert`/`if` are pure control flow with no action of their
// own. No file I/O here — src/engine/flows.ts reads/writes flow files and
// calls this with an already-parsed `Flow`.

import type { Locator, Page } from 'playwright-core';
import type { RequestRecord, RpcResult } from '../core/types.ts';
import { RastroError } from '../core/types.ts';
import type { CaptureSpec, Condition, Expect, Flow, FlowStep, ReadSpec, StepKind, Target } from './format.ts';
import { matchesRequestPattern, parseRequestPattern, stepKind, substitute } from './format.ts';
import { resolveBundle } from '../perception/locators.ts';
import { readText } from '../perception/read.ts';
import { project, selectJson } from './json-path.ts';
import { captureMorePages } from './pages.ts';
import { quote } from '../format/text.ts';
import type { Session } from '../engine/session.ts';
import type { SecretRegistry } from '../security/redact.ts';
import { parseSecretRef, secretGet } from '../security/vault.ts';
import type { RunActionInput } from '../engine/engine.ts';

/** The slice of `EngineCore` the runner needs; `EngineCore` satisfies this
 * structurally, so callers pass `{ core: engineCoreInstance }` directly. */
export interface FlowRunnerCore {
  readonly session: Session | undefined;
  readonly secrets: SecretRegistry;
  readonly store: { requests(q: { actionId?: number; since?: number }): RequestRecord[] };
  readonly timeoutMs: number;
  /** Time limit and cancellation for a Playwright call. */
  limits(timeout?: number): { timeout: number; signal?: AbortSignal };
  /** Whoever asked for this run is gone: waits must not go on. */
  readonly isCancelled: boolean;
  /** Session clock (ms since the session started), the one requests carry. */
  now(): number;
  readBody(hash: string): Buffer | null;
  open(params: Record<string, unknown>): Promise<RpcResult>;
  runAction(input: RunActionInput): Promise<RpcResult>;
  /** The upload sandbox, shared with `act` rather than reimplemented: one rule
   * in one place is how the symlink case stays covered in both. */
  assertUploadAllowed(filePath: string): void;
}

export interface RunFlowOpts {
  from?: number;
  params?: Record<string, string>;
}

export interface RunFlowResult {
  ok: boolean;
  stepsRun: number;
  failedStep?: number;
  reason?: string;
  lines: string[];
  /** What `read` and `capture` steps produced, by their `as` name. */
  outputs?: Record<string, unknown>;
}

type StepOutcome = { ok: true } | { ok: false; message: string };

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
    if (core.isCancelled) throw new Error('cancelled');
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, end - Date.now())));
  }
}

async function waitForUrlPattern(core: FlowRunnerCore, page: Page, pattern: string): Promise<void> {
  const timeoutMs = core.timeoutMs;
  const start = Date.now();
  for (;;) {
    if (matchesUrlPattern(new URL(page.url()).pathname, pattern)) return;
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

function describeTarget(target: Target): string {
  const role = target.role ?? target.tag ?? 'element';
  const name = target.name ?? target.label ?? target.text ?? target.placeholder ?? target.testId ?? '';
  return `${role} ${quote(name)}`;
}

async function resolve(page: Page, target: Target): Promise<Locator> {
  try {
    return await resolveBundle(page, target);
  } catch (err) {
    if (err instanceof RastroError && err.message.startsWith('the element at')) throw err;
    throw new RastroError(`element not found: ${describeTarget(target)}`, 'run rastro view');
  }
}

function targetLabel(target: Target): string {
  return target.label ?? target.name ?? target.text ?? target.placeholder ?? target.testId ?? '';
}

// Mirrors format.ts's PARAM_PLACEHOLDER; kept local since that one isn't
// exported (it's an implementation detail of `substitute`).
const PARAM_REF = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

function referencedParams(raw: string): string[] {
  return [...raw.matchAll(PARAM_REF)].map((m) => m[1]!);
}

/** Fields with a pass of their own: `value` and the URLs track secrets, a branch is substituted when it runs. */
const OWN_PASS = new Set(['value', 'open', 'goto', 'then', 'else']);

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
  const visit = (node: unknown, at: number): void => {
    if (typeof node === 'string') {
      for (const m of node.matchAll(/\{\{([^{}]*)\}\}/g)) {
        const name = m[1]!.trim();
        if (!/^[a-zA-Z0-9_]+$/.test(name)) throw new RastroError(`step ${at}: {{${m[1]!}}} is not a parameter reference; nothing was run`, 'names take letters, digits and _; to send the braces as text, pass them in a parameter');
        if (!Object.hasOwn(values, name)) throw new RastroError(`step ${at}: no value for param ${name}; nothing was run`, `pass --param ${name}=…`);
      }
    } else if (node !== null && typeof node === 'object') for (const v of Object.values(node)) visit(v, at);
  };
  steps.forEach((step, i) => { if (i >= first) visit(step, i + 1); });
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
    const pathname = new URL(requirePage(core).url()).pathname;
    if (!matchesUrlPattern(pathname, expect.url)) {
      return { ok: false, message: `expected url ${expect.url}, got ${pathname}` };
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
  reqRef: { current: RequestRecord[] };
  countRef: { count: number };
  outputs: Record<string, unknown>;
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
    const locator = spec.target ? await resolve(page, spec.target) : undefined;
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
    if (ctx.core.isCancelled) return { ok: false, message: 'cancelled' };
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

    switch (kind) {
      case 'open':
      case 'goto': {
        const url = substitute(raw[kind] as string, paramValues);
        if (!core.session) {
          // A flow is a script the caller chose to run, not an agent probing
          // an unfamiliar site: allow writes to the host it opens, the same
          // way `rastro open --allow-write` would for an interactive session.
          let allowWrite: string[] = [];
          try {
            allowWrite = [new URL(url).hostname];
          } catch {
            // malformed URL: runAction below will fail on the goto itself.
          }
          await core.open({ allowWrite });
        }
        result = await core.runAction({
          kind,
          source: 'flow',
          perform: async (page) => {
            await page.goto(url, { ...core.limits(), waitUntil: 'domcontentloaded' });
          },
        });
        break;
      }
      case 'back':
        result = await core.runAction({
          kind: 'back',
          source: 'flow',
          perform: async (page) => {
            await page.goBack({ ...core.limits(), waitUntil: 'domcontentloaded' });
          },
        });
        break;
      case 'forward':
        result = await core.runAction({
          kind: 'forward',
          source: 'flow',
          perform: async (page) => {
            await page.goForward({ ...core.limits(), waitUntil: 'domcontentloaded' });
          },
        });
        break;
      case 'reload':
        result = await core.runAction({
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
      case 'uncheck': {
        const target = raw[kind] as Target;
        result = await core.runAction({
          kind,
          source: 'flow',
          target,
          targetName: targetLabel(target),
          perform: async (page) => {
            const locator = await resolve(page, target);
            const limits = core.limits();
            if (kind === 'click') await locator.click(limits);
            else if (kind === 'dblclick') await locator.dblclick(limits);
            else if (kind === 'hover') await locator.hover(limits);
            else if (kind === 'check') await locator.check(limits);
            else await locator.uncheck(limits);
          },
        });
        break;
      }
      case 'upload': {
        const target = raw['upload'] as Target;
        const { value } = resolveValue(raw['value'] as string, flow, paramValues, core.secrets);
        core.assertUploadAllowed(value);
        result = await core.runAction({
          kind: 'upload',
          source: 'flow',
          target,
          targetName: targetLabel(target),
          value,
          perform: async (page) => {
            const locator = await resolve(page, target);
            await locator.setInputFiles(value, core.limits());
          },
        });
        break;
      }
      case 'fill':
      case 'type':
      case 'select': {
        const target = raw[kind] as Target;
        const { value, secret } = resolveValue(raw['value'] as string, flow, paramValues, core.secrets);
        result = await core.runAction({
          kind,
          source: 'flow',
          target,
          targetName: targetLabel(target),
          value,
          secret,
          perform: async (page) => {
            const locator = await resolve(page, target);
            const limits = core.limits();
            if (kind === 'fill') await locator.fill(value, limits);
            else if (kind === 'type') await locator.pressSequentially(value, limits);
            else {
              // A recording keeps the option's text, which can also be another option's value: the text wins.
              const byLabel = await locator.evaluate((el, v) => el instanceof HTMLSelectElement && [...el.options].some((o) => o.text.trim() === v.trim()), value, limits);
              await locator.selectOption(byLabel ? { label: value } : value, limits);
            }
          },
        });
        break;
      }
      case 'press': {
        const key = raw['press'] as string;
        const target = raw['target'] as Target | undefined;
        const input: RunActionInput = {
          kind: 'press',
          source: 'flow',
          value: key,
          perform: async (page) => {
            if (target) {
              const locator = await resolve(page, target);
              await locator.press(key, core.limits());
            } else {
              await page.keyboard.press(key);
            }
          },
        };
        if (target) {
          input.target = target;
          input.targetName = targetLabel(target);
        }
        result = await core.runAction(input);
        break;
      }
      default:
        return { ok: true };
    }

    lines.push(`[${label}] ${result.text}`);
    const actionId = (result.data as { action: number }).action;
    const own = core.store.requests({ actionId });
    const requests = expect?.requests ? await withLateRequests(core, expect.requests, own, before) : own;
    reqRef.current = requests;

    if (expect) return checkExpect(core, expect, requests);
    return { ok: true };
  } catch (err) {
    const message = err instanceof RastroError ? err.message : err instanceof Error ? err.message : String(err);
    return { ok: false, message };
  }
}

async function runWait(ctx: RunCtx, step: FlowStep, label: string): Promise<StepOutcome> {
  const wait = (step as unknown as Record<string, unknown>)['wait'] as { text?: string; url?: string; ms?: number };
  try {
    if (wait.text !== undefined) {
      await requirePage(ctx.core).getByText(wait.text).first().waitFor({ state: 'visible', ...ctx.core.limits() });
    }
    if (wait.url !== undefined) {
      await waitForUrlPattern(ctx.core, requirePage(ctx.core), wait.url);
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

async function runAssert(ctx: RunCtx, step: FlowStep, label: string): Promise<StepOutcome> {
  const condition = (step as unknown as Record<string, unknown>)['assert'] as Condition;
  try {
    if (condition.text !== undefined) {
      await requirePage(ctx.core).getByText(condition.text).first().waitFor({ state: 'visible', timeout: 1000 });
    }
    if (condition.url !== undefined) {
      const pathname = new URL(requirePage(ctx.core).url()).pathname;
      if (!matchesUrlPattern(pathname, condition.url)) throw new Error(`expected url ${condition.url}, got ${pathname}`);
    }
    if (condition.request !== undefined) {
      if (!ctx.reqRef.current.some((r) => matchesRequestPattern(condition.request!, r))) {
        throw new Error(describeRequestMismatch(condition.request, ctx.reqRef.current));
      }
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
      await core.session.activePage().getByText(condition.text).first().waitFor({ state: 'visible', timeout: 1000 });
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

async function runSteps(
  ctx: RunCtx,
  steps: FlowStep[],
  labelPrefix: string | undefined,
  startIndex: number,
): Promise<{ ok: true } | { ok: false; failLabel: string; message: string }> {
  for (let i = startIndex; i < steps.length; i++) {
    const step = substituteStep(steps[i]!, ctx.paramValues);
    const label = labelPrefix ? `${labelPrefix}.${i + 1}` : `${i + 1}`;
    const kind = stepKind(step);
    ctx.countRef.count++;

    if (kind === 'if') {
      const ifStep = step as unknown as { if: Condition; then: FlowStep[]; else?: FlowStep[] };
      const taken = await evaluateCondition(ctx.core, ifStep.if, ctx.reqRef.current);
      ctx.lines.push(`[${label}] if ${taken ? 'then' : 'else'}`);
      const branch = taken ? ifStep.then : (ifStep.else ?? []);
      const sub = await runSteps(ctx, branch, label, 0);
      if (!sub.ok) return sub;
      continue;
    }

    const outcome =
      kind === 'wait' ? await runWait(ctx, step, label)
      : kind === 'assert' ? await runAssert(ctx, step, label)
      : kind === 'read' ? await runRead(ctx, step, label)
      : kind === 'capture' ? await runCapture(ctx, step, label)
      : await runActionStep(ctx, step, kind, label);

    if (!outcome.ok) return { ok: false, failLabel: label, message: outcome.message };
  }
  return { ok: true };
}

export async function runFlow(
  ctxIn: { core: FlowRunnerCore },
  flow: Flow,
  opts: RunFlowOpts,
): Promise<RunFlowResult> {
  const ctx: RunCtx = {
    core: ctxIn.core,
    flow,
    paramValues: buildParamValues(flow, opts.params, ctxIn.core.secrets),
    lines: [],
    reqRef: { current: [] },
    countRef: { count: 0 },
    outputs: {},
    startedAt: ctxIn.core.now(),
  };

  const startIndex = (opts.from ?? 1) - 1;
  checkReferences(flow.steps, ctx.paramValues, startIndex);
  const outcome = await runSteps(ctx, flow.steps, undefined, startIndex);

  if (!outcome.ok) {
    const message = `step ${outcome.failLabel} failed: ${outcome.message}`;
    ctx.lines.push(message);
    const numericStep = Number(outcome.failLabel.split('.')[0]);
    const result: RunFlowResult = { ok: false, stepsRun: ctx.countRef.count, reason: message, lines: ctx.lines };
    if (Number.isFinite(numericStep)) result.failedStep = numericStep;
    if (Object.keys(ctx.outputs).length > 0) result.outputs = ctx.outputs;
    return result;
  }

  ctx.lines.push(`flow ${quote(flow.name)} passed (${ctx.countRef.count} steps)`);
  const result: RunFlowResult = { ok: true, stepsRun: ctx.countRef.count, lines: ctx.lines };
  if (Object.keys(ctx.outputs).length > 0) result.outputs = ctx.outputs;
  return result;
}
