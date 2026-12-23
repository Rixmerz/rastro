// `flow check`: walks a flow with every write cut and says whether the site
// still has what the flow needs. A write that would have gone out is compared
// with the one the flow expects; what comes after it can only be checked as
// far as the page goes without it.

import type { TraceEvent } from '../core/types.ts';
import { bareOf } from '../routines/result.ts';
import { quote } from '../format/text.ts';
import { matchesRequestPattern, parseRequestPattern, type Expect, type Flow } from './format.ts';
import type { StepDone, StepOutcome } from './runner.ts';

export interface FlowCheck {
  ok: boolean;
  checked: number;
  total: number;
  /** Writes the flow would have sent, as `METHOD /path`. */
  wouldSend: string[];
  /** First step that could not be checked because it comes after a cut write. */
  uncheckedFrom?: string;
  failedStep?: string;
  reason?: string;
  /** Nothing can be said about the flow until a person logs in or answers a captcha. */
  blocked?: string;
}

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

export class CheckWalk {
  readonly wouldSend: string[] = [];
  readonly lines: string[] = [];
  checked = 0;
  uncheckedFrom: string | undefined;
  private cutAt: string | undefined;
  private seen = 0;
  private readonly blockedWrites: () => TraceEvent[];

  /** `blockedWrites`: every write cut since the check began. */
  constructor(blockedWrites: () => TraceEvent[]) {
    this.blockedWrites = blockedWrites;
  }

  readonly onStep = async ({ step, label, outcome, kind }: StepDone): Promise<StepOutcome | 'stop'> => {
    const all = this.blockedWrites();
    const cut = all.slice(this.seen).map((e) => ({ method: String(e.data['method']).toUpperCase(), url: String(e.data['url']) }));
    this.seen = all.length;
    const said = cut.map((w) => `${w.method} ${bareOf(w.url)}`);
    this.wouldSend.push(...said);

    const expect = (step as { expect?: Expect }).expect;
    const expected = (expect?.requests ?? []).filter((p) => !READS.has(parseRequestPattern(p).method));
    const cameOut = (pattern: string): boolean => {
      const { method, path } = parseRequestPattern(pattern);
      return cut.some((w) => matchesRequestPattern(`${method} ${path} 200`, { ...w, status: 200 }));
    };
    const missing = expected.find((p) => !cameOut(p));

    if (!outcome.ok && outcome.blocked !== undefined) return outcome;
    if (cut.length > 0 && missing === undefined) {
      // Whatever else the step expected (an address, a list reloaded) comes after the write.
      this.cutAt = label;
      return this.pass(label, kind, ` · would send ${said.join(', ')}`);
    }
    if (cut.length > 0 && missing !== undefined && this.cutAt === undefined) return { ok: false, message: `expected ${missing}, the page would now send ${said.join(', ')}` };
    if (outcome.ok) return this.pass(label, kind, '');
    if (this.cutAt !== undefined) {
      this.uncheckedFrom = label;
      this.lines.push(`[${label}] not checked: it depends on what step ${this.cutAt} would have sent`);
      return 'stop';
    }
    if (missing !== undefined && cut.length === 0 && outcome.message.startsWith('expected ')) return { ok: false, message: `expected ${missing}, the page sent nothing` };
    return outcome;
  };

  private pass(label: string, kind: string, note: string): StepOutcome {
    this.checked += 1;
    this.lines.push(`[${label}] ${kind} ok${note}`);
    return { ok: true };
  }
}

/** A value to walk the flow with when the caller gives none: it is typed, never sent. */
export function standInFor(def: NonNullable<Flow['params']>[string]): string {
  if (def.example !== undefined) return String(def.example);
  if (def.enum) return def.enum[0]!;
  if (def.type === 'integer' || def.type === 'number') return '1';
  if (def.type === 'boolean') return 'true';
  if (def.type === 'url') return 'https://example.test/';
  return 'check';
}

export function formatCheck(name: string, check: FlowCheck, lines: string[]): string {
  const sent = 'nothing was sent';
  const steps = `${check.checked} of ${check.total} steps checked`;
  const verdict = check.blocked !== undefined
    ? `flow ${quote(name)} could not be checked at step ${check.failedStep ?? '?'}: ${check.reason ?? check.blocked} · ${sent}`
    : check.ok
      ? `flow ${quote(name)} still matches the site · ${steps} · ${sent}`
      : `flow ${quote(name)} no longer matches the site at step ${check.failedStep ?? '?'}: ${check.reason ?? ''} · ${steps} · ${sent}`;
  return [...lines, verdict].join('\n');
}
