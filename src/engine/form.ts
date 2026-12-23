// Several things in one call. Every call is another turn of the model, which
// reads its whole context again: a form of eight fields must not cost ten.

import { resolve } from 'node:path';
import type { Locator } from 'playwright-core';
import { z } from 'zod';
import { STEP_METHODS, type ActKind } from '../core/act-kinds.ts';
import { RastroError, type EffectSummary, type RpcResult } from '../core/types.ts';
import { quote } from '../format/text.ts';
import { describeField, DialogParams, type ActParams } from './act.ts';

export const FillFormSchema = z.object({
  fields: z
    .array(
      z.object({
        ref: z.string().min(1),
        value: z.string().optional(),
        values: z.array(z.string()).min(1).optional(),
        checked: z.boolean().optional(),
        secret: z.boolean().optional(),
        from: z.string().optional(),
      }),
    )
    .min(1),
  submit: z.string().min(1).optional(),
  press: z.string().min(1).optional(),
  /** Where relative file paths start from. */
  cwd: z.string().optional(),
  ...DialogParams,
});
export type FillFormParams = z.infer<typeof FillFormSchema>;

export interface ActOutcome {
  action: number;
  summary: EffectSummary;
  /** What the action itself says: the value the field holds now. */
  note?: string;
}

export interface FormDeps {
  locate: (ref: string) => Promise<Locator>;
  /** One action. `quick` waits only for the page to react, not for silence. */
  act: (params: ActParams, quick: boolean) => Promise<{ text: string; outcome: ActOutcome }>;
}

const YES = /^(?:true|yes|on|1|x|checked)$/i;
const NO = /^(?:false|no|off|0|unchecked|)$/i;

/** Which action sets this field: the agent says what it wants in it, not how. */
async function actionFor(field: FillFormParams['fields'][number], locator: Locator, cwd: string): Promise<ActParams> {
  const { ref } = field;
  const info = await describeField(locator);
  const secret = field.secret === undefined ? {} : { secret: field.secret };
  if (info.type === 'checkbox' || info.type === 'radio' || /^(?:checkbox|radio|switch)$/.test(info.role)) {
    const value = field.value ?? '';
    const want = field.checked ?? (YES.test(value) ? true : NO.test(value) ? false : undefined);
    if (want === undefined) throw new RastroError(`${ref} is a ${info.type || info.role}: ${quote(value, 40)} is not yes or no`, `${ref}=yes or ${ref}=no`);
    return { ref, kind: want ? 'check' : 'uncheck' };
  }
  if (field.checked !== undefined) throw new RastroError(`${ref} is not a checkbox`);
  if (field.from !== undefined) {
    if (field.value !== undefined || field.values !== undefined) throw new RastroError(`${ref} takes a value or \`from\`, not both`);
    return { ref, kind: 'fill', from: field.from };
  }
  if (field.value === undefined && field.values === undefined) throw new RastroError(`${ref} has no value`, `to empty it: ${ref}=`);
  const kind: ActKind = info.tag === 'select' ? 'select' : info.type === 'file' ? 'upload' : 'fill';
  if (kind === 'fill' && field.value === undefined) throw new RastroError(`${ref} takes one value (got ${String(field.values!.length)})`);
  if (kind === 'upload') {
    const files = (field.values ?? [field.value!]).map((f) => resolve(cwd, f));
    return { ref, kind, ...(files.length === 1 ? { value: files[0]! } : { values: files }) };
  }
  return { ref, kind, ...(field.values ? { values: field.values } : { value: field.value! }), ...secret };
}

function merge(all: EffectSummary[]): EffectSummary {
  const last = all.at(-1)!;
  const sum = (pick: (s: EffectSummary) => number): number => all.reduce((n, s) => n + pick(s), 0);
  const join = (pick: (s: EffectSummary) => string[] | undefined): string[] => all.flatMap((s) => pick(s) ?? []);
  const failed = new Map<number | 'failed', number>();
  for (const f of all.flatMap((s) => s.failed)) failed.set(f.status, (failed.get(f.status) ?? 0) + f.count);
  return {
    ...last,
    requests: sum((s) => s.requests),
    failed: [...failed].map(([status, count]) => ({ status, count })),
    cookies: { added: sum((s) => s.cookies.added), changed: sum((s) => s.cookies.changed), removed: sum((s) => s.cookies.removed) },
    consoleErrors: sum((s) => s.consoleErrors),
    dialogs: join((s) => s.dialogs),
    tabsOpened: join((s) => s.tabsOpened),
    downloads: join((s) => s.downloads),
    blockedWrites: join((s) => s.blockedWrites),
    otherWrites: join((s) => s.otherWrites),
    wsSent: join((s) => s.wsSent),
    writes: all.flatMap((s) => s.writes ?? []),
  };
}

/** What a field did besides taking its value: worth a word, never silence. */
function sideEffects(s: EffectSummary): string[] {
  const out: string[] = [];
  if (s.navigatedTo !== undefined) out.push('changed the page');
  out.push(...s.dialogs);
  if (s.blockedWrites.length > 0) out.push('write blocked');
  if (s.failed.length > 0) out.push('a request failed');
  if (s.blocked !== undefined) out.push(`blocked: ${s.blocked}`);
  return out;
}

export async function fillForm(params: FillFormParams, deps: FormDeps): Promise<RpcResult> {
  if (params.submit !== undefined && params.press !== undefined) throw new RastroError('fillForm takes submit or press, not both');
  const seen = new Set<string>();
  for (const f of params.fields) {
    if (seen.has(f.ref)) throw new RastroError(`${f.ref} is given twice`);
    seen.add(f.ref);
  }
  const done: { ref: string; outcome: ActOutcome }[] = [];
  const notes: string[] = [];
  for (const field of params.fields) {
    try {
      const { outcome } = await deps.act(await actionFor(field, await deps.locate(field.ref), params.cwd ?? process.cwd()), true);
      done.push({ ref: field.ref, outcome });
      const said = [...sideEffects(outcome.summary), ...(outcome.note !== undefined && !/^(?:= |attached )/.test(outcome.note) ? [outcome.note] : [])];
      if (said.length > 0) notes.push(`${field.ref} ${said.join(', ')}`);
    } catch (err) {
      if (!(err instanceof RastroError)) throw err;
      const before = done.length === 0 ? 'nothing was filled in' : `filled in before it: ${done.map((d) => d.ref).join(', ')}`;
      const why = err.message.startsWith(`${field.ref} `) || err.message.includes(field.ref) ? err.message : `${field.ref}: ${err.message}`;
      throw new RastroError(`${why} · ${before}${params.submit !== undefined || params.press !== undefined ? '; not submitted' : ''}`, err.hint);
    }
  }
  const actions = done.map((d) => d.outcome.action);
  const range = actions.length === 1 ? `#${String(actions[0])}` : `#${String(actions[0])}-#${String(actions.at(-1))}`;
  const filled = `${range} · ${String(done.length)} ${done.length === 1 ? 'field' : 'fields'} set${notes.length > 0 ? ` · ${notes.join(' · ')}` : ''}`;
  const fields = done.map((d) => ({ ref: d.ref, action: d.outcome.action, ...(d.outcome.note === undefined ? {} : { note: d.outcome.note }) }));
  const summaries = done.map((d) => d.outcome.summary);

  if (params.submit === undefined && params.press === undefined) {
    return { text: filled, data: { action: actions.at(-1), actions, summary: merge(summaries), fields } };
  }
  const dialog = { ...(params.dialog ? { dialog: params.dialog } : {}), ...(params.dialogText !== undefined ? { dialogText: params.dialogText } : {}) };
  const last: ActParams = params.submit !== undefined ? { ref: params.submit, kind: 'click', ...dialog } : { ref: params.fields.at(-1)!.ref, kind: 'press', value: params.press!, ...dialog };
  try {
    const { text, outcome } = await deps.act(last, false);
    actions.push(outcome.action);
    return { text: `${filled}\n${text}`, data: { action: outcome.action, actions, summary: merge([...summaries, outcome.summary]), fields } };
  } catch (err) {
    if (!(err instanceof RastroError)) throw err;
    throw new RastroError(`${err.message} · the fields are filled in, not submitted`, err.hint);
  }
}

// --- steps -------------------------------------------------------------------

export const StepsSchema = z.object({
  steps: z.array(z.looseObject({ do: z.enum(STEP_METHODS) })).min(1).max(50),
  keepGoing: z.boolean().optional(),
});
export type StepsParams = z.infer<typeof StepsSchema>;

/** Why the next step should not run on its own: something happened that the
 * agent has to know before going on. */
export function unexpected(data: unknown): string | undefined {
  const s = (data as { summary?: EffectSummary } | null)?.summary;
  if (s === undefined) return undefined;
  if (s.blocked !== undefined) return `the page is blocked (${s.blocked})`;
  if (s.dialogs.some((d) => d.includes(' dismissed'))) return 'a question was dismissed';
  if (s.blockedWrites.length > 0) return 'a write was blocked';
  const failed = s.failed[0];
  if (failed !== undefined) return failed.status === 'failed' ? 'a request failed' : `a request answered ${String(failed.status)}`;
  if (s.tabsOpened.length > 0) return `it opened tab ${s.tabsOpened[0]!}`;
  return undefined;
}

export async function runSteps(params: StepsParams, call: (method: (typeof STEP_METHODS)[number], params: Record<string, unknown>) => Promise<RpcResult>): Promise<RpcResult> {
  const lines: string[] = [];
  const results: unknown[] = [];
  const of = params.steps.length;
  let stopped: string | undefined;
  let hint: string | undefined;
  for (const [i, { do: method, ...rest }] of params.steps.entries()) {
    try {
      const result = await call(method, rest);
      lines.push(result.text);
      results.push(result.data);
      const why = unexpected(result.data);
      if (why !== undefined && i + 1 < of && !params.keepGoing) {
        stopped = why;
        break;
      }
    } catch (err) {
      if (!(err instanceof RastroError)) throw err;
      stopped = `step ${String(i + 1)} failed: ${err.message}`;
      hint = err.hint;
      break;
    }
  }
  if (stopped !== undefined) lines.push(`stopped after ${String(results.length)} of ${String(of)} steps: ${stopped}${hint === undefined ? '' : ` (${hint})`}`);
  const ok = stopped === undefined || !stopped.startsWith('step ');
  return { text: lines.join('\n'), data: { ok, ran: results.length, of, ...(stopped === undefined ? {} : { stopped }), results } };
}
