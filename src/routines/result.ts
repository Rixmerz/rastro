// The shape a routine run reports back, and its text form. Shared by the
// daemon (browser runs), the HTTP runner and the MCP server, so an agent reads
// the same thing whichever engine ran.

import { sanitize } from '../format/text.ts';

export interface WriteRecord {
  method: string;
  /** Path without the query: a query can carry a session key (Moodle's sesskey). */
  path: string;
  /** Sent by page script rather than a form: usually page chatter (template
   * loads, state polls), still counted for retry safety but not listed. */
  xhr?: boolean;
  status?: number;
  /** Redirect target, when the write answered with one: usually the created thing. */
  location?: string;
}

export interface RoutineResult {
  routine: string;
  ok: boolean;
  engine: 'browser' | 'http';
  stepsRun: number;
  finalUrl?: string;
  writes: WriteRecord[];
  /** Action ids of the run, as trace evidence (browser engine only). */
  actions?: { first: number; last: number };
  /** The final attempt's actions, when a login refresh made two: what `flow
   * link` compiles, since the failed attempt and the login are not the routine. */
  attemptActions?: { first: number; last: number };
  failedStep?: string;
  reason?: string;
  /** False once any write went out: retrying could duplicate it. */
  retrySafe?: boolean;
  loginRefreshed?: boolean;
  /** Set when an HTTP attempt gave way to the browser before any write. */
  fellBack?: string;
  /** What `read` and `capture` steps produced, by name. */
  outputs?: Record<string, unknown>;
  /** Ok, but a routine meant to write sent no write that the trace can see. */
  wroteNothing?: boolean;
  /** Ok and it wrote, but nothing left after this last edit. */
  unsaved?: string;
  /** Stopped at something only a person can answer: `captcha`, `2fa`, `bot-block`. */
  blocked?: string;
  /** Hosts the write guard stopped during the run. */
  blockedHosts?: string[];
  /** What a caller should know about a result that is not wrong, such as a list cut short. */
  notes?: string[];
  /** What this browser run said about the routine's HTTP recipe. */
  recipe?: string;
  /** This exact file is now (or already was) verified. */
  verified: boolean;
}

/** Exit code of a command that runs a flow: 3 when only a person can go on. */
export function runExitCode(data: unknown): 0 | 1 | 3 {
  const { ok, blocked } = (data ?? {}) as { ok?: boolean; blocked?: string };
  return ok !== false ? 0 : blocked !== undefined ? 3 : 1;
}

export { isWriteMethod } from '../security/rules.ts';

export function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return url;
  }
}

/** The path alone, for anything printed about a request. */
export function bareOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url.split('?')[0] ?? url;
  }
}

function formatWrite(w: WriteRecord): string {
  // Without an answer nobody knows whether the server acted on it.
  const status = w.status !== undefined ? ` ${w.status}` : w.method === 'WEBSOCKET' ? '' : ' (no answer: it may have been processed)';
  const location = w.location ? ` → ${pathOf(w.location)}` : '';
  return `${w.method} ${w.path}${status}${location}`;
}

/** Every write of a run on one line. */
export function formatWrites(writes: WriteRecord[]): string {
  if (writes.length === 0) return 'writes sent: none';
  // Script writes are the only ones an app has: list them too, folding only a crowd of them. One that failed always shows.
  const scripted = writes.filter((w) => w.xhr);
  const folded = new Set(scripted.length > 3 ? scripted.filter((w) => w.status !== undefined && w.status < 400) : []);
  const listed = writes.filter((w) => !folded.has(w));
  const parts = listed.map(formatWrite);
  if (folded.size > 0) parts.push(`${listed.length > 0 ? '+ ' : ''}${folded.size} xhr POST${folded.size === 1 ? '' : 's'} from page scripts`);
  return `writes: ${parts.join(' · ')}`;
}

/** Outputs as text: a string as its own block, a list one JSON line per
 * element, anything else as one JSON line. */
export function formatOutputs(outputs: Record<string, unknown> | undefined): string[] {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(outputs ?? {})) {
    if (typeof value === 'string') {
      lines.push(`${name}:`, value);
    } else if (Array.isArray(value)) {
      lines.push(`${name}: ${value.length} item${value.length === 1 ? '' : 's'}`, ...value.map((v) => JSON.stringify(v)));
    } else {
      lines.push(`${name}: ${JSON.stringify(value)}`);
    }
  }
  return lines;
}

function evidence(result: RoutineResult): string | undefined {
  if (!result.actions) return undefined;
  const { first, last } = result.actions;
  return first === last ? `#${first}` : `#${first}-#${last}`;
}

export function formatRoutineResult(result: RoutineResult): string {
  const lines: string[] = [];
  const via = result.engine === 'http' ? ' · http' : '';
  const ev = evidence(result);

  if (result.ok) {
    lines.push(`${result.routine} ok · ${result.stepsRun} steps${via}`);
    if (result.finalUrl) lines.push(`→ ${result.finalUrl}`);
    lines.push(...formatOutputs(result.outputs));
  } else {
    lines.push(`${result.routine} failed${result.failedStep ? ` at step ${result.failedStep}` : ''}${via}: ${result.reason ?? 'unknown error'}`);
    if (result.finalUrl) lines.push(`page: ${result.finalUrl}`);
  }

  lines.push(...(result.notes ?? []).map((n) => `note: ${n}`));
  if (result.loginRefreshed) lines.push('login refreshed and retried once');
  if (result.fellBack) lines.push(`http replay gave way to the browser before any write: ${result.fellBack}`);

  if (result.wroteNothing) {
    lines.push('writes sent: none. The steps passed, but nothing shows that anything was saved: check it before reporting it done');
  } else if (result.writes.length > 0 || !result.ok) {
    lines.push(formatWrites(result.writes));
  }
  if (result.unsaved !== undefined) lines.push(`nothing was sent after ${result.unsaved}: if the page saves on its own, that part is not saved`);

  if (result.blockedHosts) {
    lines.push(`writes blocked to ${result.blockedHosts.map((h) => sanitize(h, 80)).join(', ')}: outside the routine's allowWrite${result.ok ? '' : ' (a page that loads its data by POST needs its host there, a read routine too)'}`);
  }

  if (!result.ok) {
    lines.push(result.retrySafe ? 'retry is safe' : 'a write was sent: do NOT retry before checking what it did');
    if (ev) lines.push(`evidence: ${ev} · inspect with rastro_view or rastro_effects ${result.actions!.last}`);
  } else if (ev) {
    lines.push(`evidence: ${ev}`);
  }
  if (result.recipe) lines.push(`recipe: ${result.recipe}`);
  if (result.ok && !result.verified) lines.push('note: this version of the routine is not verified yet');
  return lines.join('\n');
}
