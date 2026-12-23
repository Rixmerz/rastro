// Flow format: parsing (YAML -> validated Flow), serialization (Flow -> YAML)
// and the pure derivations (expectations, request-pattern matching, param
// substitution) used to build a flow from recorded actions. No I/O: the
// caller reads and writes files; everything here works on strings and data.

import { z } from 'zod';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { ActionKind, ActionRecord, LocatorBundle, RequestRecord } from '../core/types.ts';
import { toNavigableUrl } from '../core/target.ts';
import { isSensitiveFieldName } from '../security/redact.ts';
import { isCredentialField, plainWords } from './credentials.ts';

export type Target = LocatorBundle;

export interface Expect {
  url?: string;
  requests?: string[];
}

export interface Condition {
  text?: string;
  url?: string;
  request?: string;
}

interface StepBase {
  id?: string;
  note?: string;
  /** Names the output a `read` or `capture` step produces. */
  as?: string;
}

/** Text of a region (the view's names) or of one target, like `rastro read`. */
export interface ReadSpec {
  region?: string;
  target?: Target;
  find?: string;
  max?: number;
}

/** JSON from a response of the run: a request pattern (its path may carry a
 * query), then an optional path and projection. */
export interface CaptureSpec {
  request: string;
  json?: string;
  fields?: Record<string, string>;
}

/** How the question a step opens (confirm, prompt, leave page) is answered; `accept` with a text fills a prompt. */
export type DialogStep = 'accept' | 'dismiss' | { accept: string };
export type MouseButton = 'left' | 'right' | 'middle';
export type Modifier = 'Alt' | 'Control' | 'Meta' | 'Shift';

/** What any step that acts can also say. */
interface Acts {
  expect?: Expect;
  dialog?: DialogStep;
}
interface Presses extends Acts {
  button?: MouseButton;
  modifiers?: Modifier[];
}

export interface WaitSpec {
  text?: string;
  /** Text that has to go away. */
  gone?: string;
  url?: string;
  /** Until the download the last action started has ended. */
  download?: true;
  ms?: number;
}

export type FlowStep = StepBase &
  (
    | ({ open: string } & Acts)
    | ({ goto: string } & Acts)
    | ({ back: true } & Acts)
    | ({ forward: true } & Acts)
    | ({ reload: true } & Acts)
    | ({ click: Target } & Presses)
    | ({ dblclick: Target } & Presses)
    | ({ hover: Target } & Acts)
    | ({ check: Target } & Acts)
    | ({ uncheck: Target } & Acts)
    | ({ fill: Target; value: string } & Acts)
    | ({ type: Target; value: string } & Acts)
    /** The option goes by its text; `by: value` says it is the option's value (what a DevTools recording keeps). */
    | ({ select: Target; value?: string; values?: string[]; by?: 'value' } & Acts)
    | ({ upload: Target; value?: string; values?: string[] } & Acts)
    | ({ press: string; target?: Target } & Acts)
    | ({ drag: Target; to: Target } & Acts)
    /** A direction, a place (`50%`) or `into view`, which needs a target. */
    | ({ scroll: string; target?: Target; until?: string } & Acts)
    /** Goes on in the newest tab of the run whose address fits. */
    | { tab: { url: string } }
    | { wait: WaitSpec }
    | { assert: Condition }
    | { if: Condition; then: FlowStep[]; else?: FlowStep[] }
    | { read: ReadSpec }
    | { capture: CaptureSpec }
  );

export type ParamType = 'string' | 'integer' | 'number' | 'boolean' | 'path' | 'url';

export interface FlowParam {
  secret?: boolean;
  /** Validated (and, for `path`, normalised) before a routine's first step. */
  type?: ParamType;
  enum?: string[];
  example?: string | number | boolean;
  default?: string;
  /** What the caller is expected to supply. A recorded upload puts the file's
   * name here, since the flow cannot carry the path itself. */
  description?: string;
  /** `secret:<name>` — the daemon resolves it against the keyring at run time,
   * so the value never travels through argv or the flow file. */
  from?: string;
}

export type Effect = 'read' | 'write' | 'destructive';

/** The `tool:` block that turns a flow into a routine an agent can call. */
export interface ToolManifest {
  description: string;
  effect: Effect;
  /** Daemon session the routine runs in; the caller's session otherwise. */
  session?: string;
  allowWrite?: string[];
  allowUpload?: string[];
  /** Flow (name or path) run once when a step fails on a page matching `loginWhen`. */
  login?: string;
  loginWhen?: Condition;
}

export interface Flow {
  name: string;
  tool?: ToolManifest;
  params?: Record<string, FlowParam>;
  /** What a captcha, a one-time code or a bot wall does to a run. Stops it
   * unless the flow says it deals with the page itself. */
  onBlocked?: 'stop' | 'continue';
  steps: FlowStep[];
}

export type StepKind =
  | 'open'
  | 'goto'
  | 'back'
  | 'forward'
  | 'reload'
  | 'click'
  | 'dblclick'
  | 'hover'
  | 'check'
  | 'uncheck'
  | 'fill'
  | 'type'
  | 'select'
  | 'upload'
  | 'press'
  | 'drag'
  | 'scroll'
  | 'tab'
  | 'wait'
  | 'assert'
  | 'if'
  | 'read'
  | 'capture';

export const STEP_KINDS: readonly StepKind[] = [
  'open', 'goto', 'back', 'forward', 'reload', 'click', 'dblclick', 'hover', 'check',
  'uncheck', 'fill', 'type', 'select', 'upload', 'press',
  'drag', 'scroll', 'tab', 'wait', 'assert', 'if', 'read', 'capture',
];

export function stepKind(step: FlowStep): StepKind {
  const obj = step as unknown as Record<string, unknown>;
  for (const kind of STEP_KINDS) {
    if (kind in obj) return kind;
  }
  throw new Error('step has no recognizable kind');
}

// ---------------------------------------------------------------------------
// Parsing (YAML -> Flow), with per-step error paths.
// ---------------------------------------------------------------------------

const LOCATOR_FIELDS = ['role', 'name', 'text', 'testId', 'id', 'label', 'placeholder', 'css'] as const;

const targetSchema = z.strictObject({
  role: z.string().optional(),
  name: z.string().optional(),
  text: z.string().optional(),
  testId: z.string().optional(),
  id: z.string().optional(),
  row: z.string().optional(),
  label: z.string().optional(),
  placeholder: z.string().optional(),
  css: z.string().optional(),
  tag: z.string().optional(),
  inputType: z.string().optional(),
  frame: z.string().optional(),
});

const expectSchema = z.strictObject({
  url: z.string().optional(),
  requests: z.array(z.string()).optional(),
});

const conditionSchema = z.strictObject({
  text: z.string().optional(),
  url: z.string().optional(),
  request: z.string().optional(),
});

const waitSchema = z.strictObject({
  text: z.string().optional(),
  gone: z.string().optional(),
  url: z.string().optional(),
  download: z.literal(true).optional(),
  ms: z.number().optional(),
});

const actsSchema = z.object({
  dialog: z.union([z.enum(['accept', 'dismiss']), z.strictObject({ accept: z.string() })]).optional(),
  button: z.enum(['left', 'right', 'middle']).optional(),
  modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).min(1).optional(),
});

const paramSchema = z.strictObject({
  secret: z.boolean().optional(),
  type: z.enum(['string', 'integer', 'number', 'boolean', 'path', 'url']).optional(),
  enum: z.array(z.string()).min(1).optional(),
  example: z.union([z.string(), z.number(), z.boolean()]).optional(),
  default: z.string().optional(),
  description: z.string().optional(),
  from: z.string().regex(/^secret:/, 'only "secret:<name>" sources are supported').optional(),
});

// S8 (CWE-94): a param name is emitted as a bare identifier into generated
// Playwright code (`const <name> = process.env...`) and substituted into
// flow values — reject anything that isn't a valid JS identifier so it can
// never inject code there.
const PARAM_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const paramsSchema = z.record(
  z.string().regex(PARAM_NAME_RE, 'must be a valid identifier'),
  paramSchema,
);

const toolSchema = z.strictObject({
  description: z.string().min(1, 'expected a non-empty description'),
  effect: z.enum(['read', 'write', 'destructive']),
  session: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'invalid session name').optional(),
  allowWrite: z.array(z.string().min(1)).optional(),
  allowUpload: z.array(z.string().min(1)).optional(),
  login: z.string().min(1).optional(),
  loginWhen: z.unknown().optional(),
});

function parseTool(raw: unknown): ToolManifest {
  const parsed = toolSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length > 0 ? `.${issue.path.join('.')}` : '';
    throw new Error(`tool${where}: ${issue?.message ?? 'invalid'}`);
  }
  const { loginWhen, ...rest } = parsed.data;
  const tool: ToolManifest = { ...rest } as ToolManifest;
  for (const key of Object.keys(tool) as (keyof ToolManifest)[]) {
    if (tool[key] === undefined) delete tool[key];
  }
  if (loginWhen !== undefined) tool.loginWhen = parseCondition(loginWhen, 'tool.loginWhen');
  // A login flow with no way to tell a login page apart would either never
  // run or run after every failure, and the second one is the dangerous one.
  if (tool.login !== undefined && tool.loginWhen === undefined) {
    throw new Error('tool.loginWhen: required when tool.login is set');
  }
  return tool;
}

function requireObject(raw: unknown, path: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${path}: expected a step object`);
  }
  return raw as Record<string, unknown>;
}

function parseStringValue(raw: unknown, path: string): string {
  if (typeof raw !== 'string') throw new Error(`${path}: expected a string`);
  return raw;
}

function parseUrlValue(raw: unknown, path: string): string {
  if (typeof raw !== 'string' || raw.length === 0) throw new Error(`${path}: expected a non-empty URL string`);
  return raw;
}

function parseTrueValue(raw: unknown, path: string): true {
  if (raw !== true) throw new Error(`${path}: expected true`);
  return true;
}

function parseTarget(raw: unknown, path: string): Target {
  const obj = requireObject(raw, path);
  const parsed = targetSchema.safeParse(obj);
  if (!parsed.success) throw new Error(`${path}: invalid target (${parsed.error.issues[0]?.message ?? 'invalid'})`);
  const hasLocator = LOCATOR_FIELDS.some((field) => parsed.data[field] !== undefined);
  if (!hasLocator) throw new Error(`${path}: target needs at least one locator field`);
  return parsed.data;
}

function parseExpect(raw: unknown, path: string): Expect | undefined {
  const obj = requireObject(raw, path);
  const parsed = expectSchema.safeParse(obj);
  if (!parsed.success) throw new Error(`${path}: invalid expect (${parsed.error.issues[0]?.message ?? 'invalid'})`);
  for (const pattern of parsed.data.requests ?? []) {
    try {
      parseRequestPattern(pattern);
    } catch (err) {
      throw new Error(`${path}.requests: ${(err as Error).message}`, { cause: err });
    }
  }
  return parsed.data;
}

function parseCondition(raw: unknown, path: string): Condition {
  const obj = requireObject(raw, path);
  const parsed = conditionSchema.safeParse(obj);
  if (!parsed.success) throw new Error(`${path}: invalid condition (${parsed.error.issues[0]?.message ?? 'invalid'})`);
  const { text, url, request } = parsed.data;
  if (text === undefined && url === undefined && request === undefined) {
    throw new Error(`${path}: condition needs text, url or request`);
  }
  if (request !== undefined) {
    try {
      parseRequestPattern(request);
    } catch (err) {
      throw new Error(`${path}.request: ${(err as Error).message}`, { cause: err });
    }
  }
  return parsed.data;
}

function parseWait(raw: unknown, path: string): WaitSpec {
  const obj = requireObject(raw, path);
  const parsed = waitSchema.safeParse(obj);
  if (!parsed.success) throw new Error(`${path}: invalid wait (${parsed.error.issues[0]?.message ?? 'invalid'})`);
  if (Object.values(parsed.data).every((v) => v === undefined)) {
    throw new Error(`${path}: wait needs text, gone, url, download or ms`);
  }
  return parsed.data;
}

/** One option or file as `value`, several as `values`. */
function parseValues(obj: Record<string, unknown>, path: string): { value: string } | { values: string[] } {
  if (obj['values'] === undefined) return { value: parseStringValue(obj['value'], `${path}.value`) };
  if (obj['value'] !== undefined) throw new Error(`${path}: give value or values, not both`);
  if (!Array.isArray(obj['values']) || obj['values'].length === 0) throw new Error(`${path}.values: expected a list of strings`);
  return { values: obj['values'].map((v, i) => parseStringValue(v, `${path}.values[${i}]`)) };
}

export const INTO_VIEW = 'into view';

function parseScrollStep(obj: Record<string, unknown>, path: string): FlowStep {
  const scroll = parseStringValue(obj['scroll'], `${path}.scroll`);
  if (scroll !== INTO_VIEW && !/^(?:up|down|left|right|top|bottom|\d{1,3}(?:\.\d+)?%)$/.test(scroll)) throw new Error(`${path}.scroll: expected up, down, left, right, top, bottom, a place like 50% or "${INTO_VIEW}"`);
  const target = obj['target'] === undefined ? undefined : parseTarget(obj['target'], `${path}.target`);
  const until = obj['until'] === undefined ? undefined : parseStringValue(obj['until'], `${path}.until`);
  if (scroll === INTO_VIEW && target === undefined) throw new Error(`${path}.scroll: "${INTO_VIEW}" needs a target`);
  if (scroll === INTO_VIEW && until !== undefined) throw new Error(`${path}.until: goes with a direction, not with "${INTO_VIEW}"`);
  return { scroll, ...(target ? { target } : {}), ...(until === undefined ? {} : { until }) };
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function parseRead(raw: unknown, path: string): ReadSpec {
  const obj = requireObject(raw, path);
  const allowed = ['region', 'target', 'find', 'max'];
  const extra = Object.keys(obj).find((k) => !allowed.includes(k));
  if (extra) throw new Error(`${path}: unknown field ${extra}`);
  const spec: ReadSpec = {};
  if (obj['region'] !== undefined) spec.region = parseStringValue(obj['region'], `${path}.region`);
  if (obj['target'] !== undefined) spec.target = parseTarget(obj['target'], `${path}.target`);
  if (obj['find'] !== undefined) spec.find = parseStringValue(obj['find'], `${path}.find`);
  if (obj['max'] !== undefined) {
    if (typeof obj['max'] !== 'number' || !Number.isInteger(obj['max']) || obj['max'] <= 0) throw new Error(`${path}.max: expected a positive integer`);
    spec.max = obj['max'];
  }
  if (spec.region !== undefined && spec.target !== undefined) throw new Error(`${path}: give region or target, not both`);
  return spec;
}

function parseCapture(raw: unknown, path: string): CaptureSpec {
  const obj = requireObject(raw, path);
  const extra = Object.keys(obj).find((k) => !['request', 'json', 'fields'].includes(k));
  if (extra) throw new Error(`${path}: unknown field ${extra}`);
  const request = parseStringValue(obj['request'], `${path}.request`);
  try {
    parseRequestPattern(request);
  } catch (err) {
    throw new Error(`${path}.request: ${(err as Error).message}`, { cause: err });
  }
  const spec: CaptureSpec = { request };
  if (obj['json'] !== undefined) spec.json = parseStringValue(obj['json'], `${path}.json`);
  if (obj['fields'] !== undefined) {
    const fields = requireObject(obj['fields'], `${path}.fields`);
    spec.fields = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, parseStringValue(v, `${path}.fields.${k}`)]));
  }
  return spec;
}

function detectKind(obj: Record<string, unknown>, path: string): StepKind {
  const present = STEP_KINDS.filter((kind) => kind in obj);
  if (present.length === 0) {
    throw new Error(`${path}: missing step kind (one of ${STEP_KINDS.join(', ')})`);
  }
  if (present.length > 1) {
    throw new Error(`${path}: step has more than one kind (${present.join(', ')})`);
  }
  return present[0]!;
}

const ACTS = ['dialog', 'expect'];
/** Fields a step takes besides its kind, `id` and `note`. */
const STEP_FIELDS: Record<StepKind, readonly string[]> = {
  open: ACTS, goto: ACTS, back: ACTS, forward: ACTS, reload: ACTS,
  click: ['button', 'modifiers', ...ACTS], dblclick: ['button', 'modifiers', ...ACTS], hover: ACTS, check: ACTS, uncheck: ACTS,
  fill: ['value', ...ACTS], type: ['value', ...ACTS], select: ['value', 'values', 'by', ...ACTS], upload: ['value', 'values', ...ACTS],
  press: ['target', ...ACTS], drag: ['to', ...ACTS], scroll: ['target', 'until', ...ACTS], tab: [], wait: [], assert: [], if: ['then', 'else'], read: ['as'], capture: ['as'],
};

function parseStep(raw: unknown, path: string): FlowStep {
  const obj = requireObject(raw, path);
  const kind = detectKind(obj, path);
  const stepPath = `${path}.${kind}`;

  // A misspelt `expect` would be a check that never runs.
  const fields = STEP_FIELDS[kind];
  const unknown = Object.keys(obj).find((key) => key !== kind && key !== 'id' && key !== 'note' && key !== 'as' && !fields.includes(key));
  if (unknown !== undefined) throw new Error(`${path}: a ${kind} step has no ${unknown} (it takes ${[...fields, 'id', 'note'].join(', ')})`);

  let step: FlowStep;
  switch (kind) {
    case 'open':
      step = { open: parseUrlValue(obj['open'], stepPath) };
      break;
    case 'goto':
      step = { goto: parseUrlValue(obj['goto'], stepPath) };
      break;
    case 'back':
      step = { back: parseTrueValue(obj['back'], stepPath) };
      break;
    case 'forward':
      step = { forward: parseTrueValue(obj['forward'], stepPath) };
      break;
    case 'reload':
      step = { reload: parseTrueValue(obj['reload'], stepPath) };
      break;
    case 'click':
      step = { click: parseTarget(obj['click'], stepPath) };
      break;
    case 'dblclick':
      step = { dblclick: parseTarget(obj['dblclick'], stepPath) };
      break;
    case 'hover':
      step = { hover: parseTarget(obj['hover'], stepPath) };
      break;
    case 'check':
      step = { check: parseTarget(obj['check'], stepPath) };
      break;
    case 'uncheck':
      step = { uncheck: parseTarget(obj['uncheck'], stepPath) };
      break;
    case 'fill':
      step = { fill: parseTarget(obj['fill'], stepPath), value: parseStringValue(obj['value'], `${path}.value`) };
      break;
    case 'type':
      step = { type: parseTarget(obj['type'], stepPath), value: parseStringValue(obj['value'], `${path}.value`) };
      break;
    case 'select':
      step = { select: parseTarget(obj['select'], stepPath), ...parseValues(obj, path) };
      if (obj['by'] !== undefined) {
        if (obj['by'] !== 'value') throw new Error(`${path}.by: expected value`);
        step.by = 'value';
      }
      break;
    case 'upload':
      step = { upload: parseTarget(obj['upload'], stepPath), ...parseValues(obj, path) };
      break;
    case 'drag':
      step = { drag: parseTarget(obj['drag'], stepPath), to: parseTarget(obj['to'], `${path}.to`) };
      break;
    case 'scroll':
      step = parseScrollStep(obj, path);
      break;
    case 'tab': {
      const spec = requireObject(obj['tab'], stepPath);
      if (Object.keys(spec).some((k) => k !== 'url')) throw new Error(`${stepPath}: a tab goes by its url alone`);
      step = { tab: { url: parseStringValue(spec['url'], `${stepPath}.url`) } };
      break;
    }
    case 'press': {
      const key = parseStringValue(obj['press'], stepPath);
      const target = obj['target'] !== undefined ? parseTarget(obj['target'], `${path}.target`) : undefined;
      step = target ? { press: key, target } : { press: key };
      break;
    }
    case 'wait':
      step = { wait: parseWait(obj['wait'], stepPath) };
      break;
    case 'assert':
      step = { assert: parseCondition(obj['assert'], stepPath) };
      break;
    case 'if': {
      const condition = parseCondition(obj['if'], stepPath);
      const thenRaw = obj['then'];
      if (!Array.isArray(thenRaw)) throw new Error(`${path}.then: expected a list of steps`);
      const thenSteps = thenRaw.map((s, i) => parseStep(s, `${path}.then[${i}]`));
      const elseRaw = obj['else'];
      if (elseRaw === undefined) {
        step = { if: condition, then: thenSteps };
      } else {
        if (!Array.isArray(elseRaw)) throw new Error(`${path}.else: expected a list of steps`);
        const elseSteps = elseRaw.map((s, i) => parseStep(s, `${path}.else[${i}]`));
        step = { if: condition, then: thenSteps, else: elseSteps };
      }
      break;
    }
    case 'read':
      step = { read: parseRead(obj['read'], stepPath) };
      break;
    case 'capture':
      step = { capture: parseCapture(obj['capture'], stepPath) };
      break;
  }

  if (kind === 'read' || kind === 'capture') {
    const as = obj['as'];
    if (typeof as !== 'string' || !IDENTIFIER.test(as)) throw new Error(`${path}.as: a ${kind} step names its output with an identifier`);
    step.as = as;
  } else if (obj['as'] !== undefined) {
    throw new Error(`${path}.as: only read and capture steps produce an output`);
  }

  if (obj['expect'] !== undefined) {
    const expect = parseExpect(obj['expect'], `${path}.expect`);
    if (expect) (step as StepBase & { expect?: Expect }).expect = expect;
  }
  const acts = actsSchema.safeParse(obj);
  if (!acts.success) throw new Error(`${path}.${acts.error.issues[0]!.path.join('.')}: ${acts.error.issues[0]!.message}`);
  for (const [key, value] of Object.entries(acts.data)) if (value !== undefined) (step as unknown as Record<string, unknown>)[key] = value;
  if (obj['id'] !== undefined) step.id = parseStringValue(obj['id'], `${path}.id`);
  if (obj['note'] !== undefined) step.note = parseStringValue(obj['note'], `${path}.note`);

  return step;
}

export function parseFlow(text: string): Flow {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new Error(`invalid YAML: ${(err as Error).message}`, { cause: err });
  }

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('flow: expected a document with name, params and steps');
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj['name'] !== 'string' || obj['name'].length === 0) {
    throw new Error('name: expected a non-empty string');
  }

  let params: Record<string, FlowParam> | undefined;
  if (obj['params'] !== undefined) {
    const parsed = paramsSchema.safeParse(obj['params']);
    if (!parsed.success) throw new Error(`params: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
    params = parsed.data;
  }

  const onBlocked = obj['onBlocked'];
  if (onBlocked !== undefined && onBlocked !== 'stop' && onBlocked !== 'continue') throw new Error('onBlocked: expected stop or continue');

  const tool = obj['tool'] !== undefined ? parseTool(obj['tool']) : undefined;

  const stepsRaw = obj['steps'];
  if (!Array.isArray(stepsRaw)) throw new Error('steps: expected a list of steps');
  const steps = stepsRaw.map((s, i) => parseStep(s, `steps[${i}]`));

  // Output names are constants in an exported test and keys in a result:
  // unique, and never a parameter's name.
  const seen = new Set<string>();
  const checkOutputs = (list: FlowStep[]): void => {
    for (const step of list) {
      if (step.as !== undefined) {
        if (seen.has(step.as)) throw new Error(`output ${step.as}: named twice`);
        if (params && step.as in params) throw new Error(`output ${step.as}: already a param name`);
        seen.add(step.as);
      }
      const raw = step as unknown as Record<string, unknown>;
      if (Array.isArray(raw['then'])) checkOutputs(raw['then'] as FlowStep[]);
      if (Array.isArray(raw['else'])) checkOutputs(raw['else'] as FlowStep[]);
    }
  };
  checkOutputs(steps);

  const flow: Flow = { name: obj['name'], steps };
  if (tool) flow.tool = tool;
  if (params) flow.params = params;
  if (onBlocked !== undefined) flow.onBlocked = onBlocked;
  return flow;
}

// ---------------------------------------------------------------------------
// Serialization (Flow -> YAML), with a stable per-step key order.
// ---------------------------------------------------------------------------

// Keys other than the kind key itself, in the order they should appear.
const REST_KEY_ORDER = ['target', 'to', 'value', 'values', 'by', 'until', 'button', 'modifiers', 'dialog', 'then', 'else', 'expect', 'as', 'id', 'note'] as const;

function orderStep(step: FlowStep): Record<string, unknown> {
  const raw = step as unknown as Record<string, unknown>;
  const kind = stepKind(step);
  const ordered: Record<string, unknown> = { [kind]: raw[kind] };
  for (const key of REST_KEY_ORDER) {
    const value = raw[key];
    if (value === undefined) continue;
    ordered[key] = key === 'then' || key === 'else' ? (value as FlowStep[]).map(orderStep) : value;
  }
  return ordered;
}

export function stringifyFlow(flow: Flow): string {
  const doc: Record<string, unknown> = { name: flow.name };
  if (flow.tool) doc['tool'] = flow.tool;
  if (flow.params) doc['params'] = flow.params;
  if (flow.onBlocked) doc['onBlocked'] = flow.onBlocked;
  doc['steps'] = flow.steps.map(orderStep);
  return stringifyYaml(doc);
}

// ---------------------------------------------------------------------------
// Param substitution.
// ---------------------------------------------------------------------------

const PARAM_PLACEHOLDER = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

export function substitute(value: string, params: Record<string, string>): string {
  return value.replace(PARAM_PLACEHOLDER, (_match, name: string) => {
    if (!Object.hasOwn(params, name)) throw new Error(`unknown param ${name}`);
    return params[name]!;
  });
}

/** Names of the params a text refers to. */
export function referencedParams(text: string): string[] {
  return [...text.matchAll(PARAM_PLACEHOLDER)].map((m) => m[1]!);
}

/** Calls `visit` with every text a step acts on; `note` and `id` are for the reader. */
export function visitStepTexts(step: FlowStep, visit: (text: string) => void): void {
  const walk = (node: unknown): void => {
    if (typeof node === 'string') visit(node);
    else if (node !== null && typeof node === 'object') Object.values(node).forEach(walk);
  };
  const { then, else: otherwise } = step as { then?: FlowStep[]; else?: FlowStep[] };
  walk(Object.entries(step).filter(([key]) => !['id', 'note', 'then', 'else'].includes(key)).map(([, v]) => v as unknown));
  for (const inner of [...(then ?? []), ...(otherwise ?? [])]) visitStepTexts(inner, visit);
}

// ---------------------------------------------------------------------------
// Request patterns: "METHOD /path STATUS" where STATUS is a 3-digit code or
// a status class ("2xx"). Path may contain "*" as a glob wildcard.
// ---------------------------------------------------------------------------

export interface RequestPattern {
  method: string;
  path: string;
  status: { exact?: number; klass?: 1 | 2 | 3 | 4 | 5 };
}

export function parseRequestPattern(pattern: string): RequestPattern {
  const parts = pattern.trim().split(/\s+/);
  if (parts.length !== 3) throw new Error(`invalid request pattern: ${pattern}`);
  const [method, path, statusToken] = parts as [string, string, string];

  const klassMatch = /^([1-5])xx$/.exec(statusToken);
  if (klassMatch) {
    return { method: method.toUpperCase(), path, status: { klass: Number(klassMatch[1]) as 1 | 2 | 3 | 4 | 5 } };
  }
  if (/^\d{3}$/.test(statusToken)) {
    return { method: method.toUpperCase(), path, status: { exact: Number(statusToken) } };
  }
  throw new Error(`invalid request pattern status: ${pattern}`);
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function pathnameOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

export function matchesRequestPattern(
  pattern: string,
  request: { method: string; url: string; status?: number },
): boolean {
  const parsed = parseRequestPattern(pattern);
  if (parsed.method !== request.method.toUpperCase()) return false;

  // A pattern with a query is matched against path and query: many APIs put
  // the operation there (`service.svc?action=GetItem`).
  let pathname = pathnameOf(request.url);
  if (parsed.path.includes('?')) {
    try {
      const u = new URL(request.url);
      pathname = u.pathname + u.search;
    } catch {
      // keep the bare path
    }
  }
  const pathMatches = parsed.path.includes('*') ? globToRegExp(parsed.path).test(pathname) : pathname === parsed.path;
  if (!pathMatches) return false;

  if (request.status === undefined) return false;
  if (parsed.status.exact !== undefined) return request.status === parsed.status.exact;
  return Math.floor(request.status / 100) === parsed.status.klass;
}

// ---------------------------------------------------------------------------
// Deriving expectations and flows from recorded actions.
// ---------------------------------------------------------------------------

const INTERESTING_RESOURCE_TYPES = new Set(['document', 'xhr', 'fetch']);

/**
 * A document request is only interesting when it's a non-GET or an error
 * response (a plain GET navigation is the action itself, not an effect worth
 * asserting); an xhr/fetch call is always interesting, since it's the API
 * traffic a UI action is expected to trigger.
 */
function isInterestingRequest(request: RequestRecord): boolean {
  if (request.failed !== undefined) return false;
  if (!INTERESTING_RESOURCE_TYPES.has(request.resourceType)) return false;
  if (request.resourceType === 'xhr' || request.resourceType === 'fetch') return true;
  return request.method.toUpperCase() !== 'GET' || (request.status !== undefined && request.status >= 400);
}

const MAX_EXPECTED_REQUESTS = 5;

/** `/notas/17` → `/notas/*` when the page the action started on did not already carry that id: it was created by this very action. */
function generalizeIds(path: string, before: string): string {
  const known = new Set(before.split(/[/?&=#]/));
  return path.split('/').map((s) => (!known.has(s) && (/^\d+$/.test(s) || /^(?=.*\d)[0-9a-f-]{8,}$/i.test(s)) ? '*' : s)).join('/');
}

export function expectationFromEffects(action: ActionRecord, attributed: RequestRecord[]): Expect | undefined {
  const expect: Expect = {};

  if (action.urlAfter !== undefined) {
    const full = (url: string): string => {
      try {
        const u = new URL(url);
        return u.pathname + u.search;
      } catch {
        return url;
      }
    };
    if (full(action.urlAfter) !== full(action.urlBefore)) expect.url = generalizeIds(pathnameOf(action.urlAfter), action.urlBefore);
  }

  const formatted: string[] = [];
  for (const request of attributed) {
    if (formatted.length >= MAX_EXPECTED_REQUESTS) break;
    if (request.status === undefined || !isInterestingRequest(request)) continue;
    const klass = `${Math.floor(request.status / 100)}xx`;
    const entry = `${request.method.toUpperCase()} ${generalizeIds(pathnameOf(request.url), action.urlBefore)} ${klass}`;
    if (!formatted.includes(entry)) formatted.push(entry);
  }
  if (formatted.length > 0) expect.requests = formatted;

  return expect.url !== undefined || expect.requests !== undefined ? expect : undefined;
}

const INTERACTIVE_KINDS: ReadonlySet<ActionKind> = new Set([
  'click', 'dblclick', 'hover', 'check', 'uncheck', 'fill', 'type', 'select', 'upload', 'press', 'drag',
]);

function withTarget(
  kind: 'click' | 'dblclick' | 'hover' | 'check' | 'uncheck',
  target: Target,
  expect: Expect | undefined,
): FlowStep {
  const step: Record<string, unknown> = { [kind]: target };
  if (expect) step['expect'] = expect;
  return step as unknown as FlowStep;
}

function withValue(kind: 'fill' | 'type' | 'select' | 'upload', target: Target, value: string, expect: Expect | undefined): FlowStep {
  const step: Record<string, unknown> = { [kind]: target, value };
  if (expect) step['expect'] = expect;
  return step as unknown as FlowStep;
}

function withPress(key: string, target: Target | undefined, expect: Expect | undefined): FlowStep {
  const step: Record<string, unknown> = { press: key };
  if (target) step['target'] = target;
  if (expect) step['expect'] = expect;
  return step as unknown as FlowStep;
}

/** A param name from a field's label: without accents, and never starting with a digit ("2FA code"). */
export function paramNameFrom(label: string | undefined): string {
  const slug = plainWords(label ?? '').replace(/ /g, '_').slice(0, 40).replace(/_+$/, '');
  return slug === '' || !/^[0-9]/.test(slug) ? slug : `p_${slug}`;
}

/** Hands out one param per field, under the field's own name. */
export class ParamNames {
  readonly params: Record<string, FlowParam> = {};
  private readonly owner = new Map<string, string>();

  /** `owner` tells two fields with the same label apart. */
  claim(wanted: string, fallback: string, owner: string, def: FlowParam): string {
    const base = wanted || fallback;
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base}${/\d$/.test(base) ? '_' : ''}${n}`;
      if (this.owner.has(name) && this.owner.get(name) !== owner) continue;
      this.owner.set(name, owner);
      this.params[name] ??= def;
      return `{{${name}}}`;
    }
  }
}

/** A one-use ticket or a token in an address is a param, not part of the flow. */
export function addressWithParams(url: string, names: ParamNames): string {
  const [, head = url, query = '', hash = ''] = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(url) ?? [];
  const hide = (part: string): string =>
    part.replace(/([?&#])([^=&#]+)=([^&#]+)/g, (all, sep: string, key: string) => {
      const name = safeDecode(key);
      if (!isSensitiveFieldName(name) && !/^(?:ticket|code|sig|signature|jwt|auth|key|nonce)$/i.test(name)) return all;
      return `${sep}${key}=${names.claim(paramNameFrom(name), 'secret', `url:${name}`, { secret: true, description: `the ${name} of the address` })}`;
    });
  return head + hide(query) + hide(hash);
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Text the page wrote with braces of its own ("{{title}}") would read as a param. */
function withoutBraces(target: Target): Target {
  const kept = Object.fromEntries(Object.entries(target).filter(([, v]) => !String(v).includes('{{'))) as Target;
  return LOCATOR_FIELDS.some((f) => kept[f] !== undefined) ? kept : target;
}

export interface ToFlowOptions {
  /** Whether a text carries a secret this session knows about. */
  exposes?: (text: string) => boolean;
}

export function actionsToFlow(
  name: string,
  actions: ActionRecord[],
  attributedByAction: Map<number, RequestRecord[]>,
  opts: ToFlowOptions = {},
): Flow {
  const names = new ParamNames();
  const exposes = opts.exposes ?? ((): boolean => false);
  const steps: FlowStep[] = [];
  let stepIndex = 0;

  const targetOf = (action: ActionRecord): Target => {
    const target = withoutBraces(action.target!);
    const clean = Object.fromEntries(Object.entries(target).filter(([, v]) => !exposes(String(v)))) as Target;
    return LOCATOR_FIELDS.some((f) => clean[f] !== undefined) ? clean : target;
  };

  let tabId = actions.find((a) => a.error === undefined)?.tabId;
  for (const action of actions) {
    if (action.error !== undefined) continue;
    if (action.tabId !== tabId) {
      // Its number says nothing in another run: a tab goes by what it shows.
      tabId = action.tabId;
      if (/^https?:/.test(action.urlBefore)) steps.push({ tab: { url: generalizeIds(pathnameOf(action.urlBefore), '') }, id: `s${++stepIndex}` });
    }

    const expect = INTERACTIVE_KINDS.has(action.kind)
      ? expectationFromEffects(action, attributedByAction.get(action.id) ?? [])
      : undefined;

    let step: FlowStep | undefined;

    switch (action.kind) {
      case 'open':
        step = { open: addressWithParams(action.value ?? action.urlAfter ?? action.urlBefore, names) };
        break;
      case 'goto':
        step = { goto: addressWithParams(action.value ?? action.urlAfter ?? action.urlBefore, names) };
        break;
      case 'back':
        step = { back: true };
        break;
      case 'forward':
        step = { forward: true };
        break;
      case 'reload':
        step = { reload: true };
        break;
      case 'click':
      case 'dblclick':
      case 'hover':
      case 'check':
      case 'uncheck':
        if (!action.target) break;
        step = withTarget(action.kind, targetOf(action), expect);
        if (action.button) (step as Presses).button = action.button;
        if (action.modifiers?.length) (step as Presses).modifiers = action.modifiers;
        break;
      case 'drag':
        if (action.target && action.to) step = { drag: targetOf(action), to: withoutBraces(action.to), ...(expect ? { expect } : {}) };
        break;
      case 'scroll':
        // No expectations: how many pages a feed loads on the way changes from day to day.
        step = {
          scroll: action.value?.trim().toLowerCase() ?? (action.target && action.until === undefined ? INTO_VIEW : 'down'),
          ...(action.target ? { target: targetOf(action) } : {}),
          ...(action.until === undefined ? {} : { until: action.until }),
        };
        break;
      case 'fill':
      case 'type':
      case 'select': {
        if (!action.target) break;
        const target = targetOf(action);
        const label = paramNameFrom(target.label ?? target.name ?? target.placeholder);
        const owner = target.css ?? label;
        if (action.values && !action.secret) {
          const values = action.values.map((v) => (exposes(v) ? names.claim(label, 'secret', `${owner}:${v}`, { secret: true }) : v));
          step = { select: target, values, ...(expect ? { expect } : {}) };
          break;
        }
        let value = action.value ?? '';
        const typed = action.kind !== 'select';
        if (action.secret || exposes(value) || (typed && value !== '' && isCredentialField(target))) value = names.claim(label, 'secret', owner, { secret: true });
        // Braces somebody typed are text, and only a param can carry them as text.
        else if (value.includes('{{')) value = names.claim(label, 'text', owner, { default: value });
        step = withValue(action.kind, target, value, expect);
        break;
      }
      case 'upload': {
        if (!action.target) break;
        // A recording holds the file's *name* — a page is only ever shown
        // `C:\fakepath\<name>` — and an agent's upload the path on this
        // machine, which is nobody else's business. Either way the path becomes
        // a parameter the caller supplies, and the name survives as its
        // description so they know what was originally attached.
        const files = (action.values ?? [action.value ?? '']).map((path, i) => {
          const recorded = path.split(/[\\/]/).at(-1)!;
          return names.claim('file', 'file', `upload:${action.id}:${i}`, recorded ? { type: 'path', description: `recorded as ${recorded}` } : { type: 'path' });
        });
        step = files.length === 1 ? withValue('upload', targetOf(action), files[0]!, expect) : { upload: targetOf(action), values: files, ...(expect ? { expect } : {}) };
        break;
      }
      case 'press':
        step = withPress(action.value ?? '', action.target ? targetOf(action) : undefined, expect);
        break;
      default:
        // submit and replay have no flow-step equivalent.
        break;
    }

    if (!step) continue;
    if (action.dialog) {
      const { action: answer, text } = action.dialog;
      const secret = text !== undefined && (text.includes('•••') || exposes(text));
      (step as Acts).dialog = text === undefined || answer === 'dismiss' ? answer : { accept: secret ? names.claim('answer', 'answer', `dialog:${action.id}`, { secret: true }) : text };
    }
    step.id = `s${++stepIndex}`;
    steps.push(step);
  }

  return Object.keys(names.params).length > 0 ? { name, params: names.params, steps } : { name, steps };
}

/** Hosts of a flow's own navigations: the default write allowlist of a
 * routine whose manifest names none, the same thing `flow run` allows on
 * auto-launch. */
export function navigationHosts(steps: FlowStep[], values: Record<string, string>): string[] {
  const hosts = new Set<string>();
  const visit = (list: FlowStep[]): void => {
    for (const step of list) {
      const raw = step as unknown as Record<string, unknown>;
      const kind = stepKind(step);
      if (kind === 'open' || kind === 'goto') {
        try {
          hosts.add(new URL(toNavigableUrl(substitute(raw[kind] as string, values))).hostname);
        } catch {
          // an unsubstitutable or malformed URL fails on the step itself.
        }
      } else if (kind === 'if') {
        visit(raw['then'] as FlowStep[]);
        visit((raw['else'] as FlowStep[] | undefined) ?? []);
      }
    }
  };
  visit(steps);
  return [...hosts];
}
