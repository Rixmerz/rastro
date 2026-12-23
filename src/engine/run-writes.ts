// What a run sent, read back from the trace: the question behind "can this be
// repeated?". Shared by routines and plain flows.

import { bareOf, isWriteMethod, type WriteRecord } from '../routines/result.ts';
import type { ActionKind } from '../core/types.ts';
import type { EngineCore } from './engine.ts';

/**
 * Every write the run sent, by time rather than by attribution: a POST that
 * lands after an action's quiet window is left unattributed, and one with a
 * steady rhythm is filed as background. Both reached the server, so missing
 * either here would tell the caller a retry is safe when it is not. Counted
 * from the moment it leaves, answered or not. Only the writes the guard
 * blocked do not count.
 */
export function writesSince(core: EngineCore, start: number): WriteRecord[] {
  const writes: WriteRecord[] = [];
  const seen = new Map<string, number>();
  for (const req of core.store.requests({ since: start })) {
    if (!isWriteMethod(req.method)) continue;
    if (req.failed !== undefined && /BLOCKED_BY_CLIENT/i.test(req.failed) && req.status === undefined && req.responseHeaders === undefined) continue;
    const key = `${req.method.toUpperCase()} ${req.url}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
    if (req.redirectedFrom !== undefined) continue;
    const write: WriteRecord = { method: req.method.toUpperCase(), path: bareOf(req.url) };
    if (req.resourceType !== 'document') write.xhr = true;
    if (req.status !== undefined) write.status = req.status;
    const location = req.responseHeaders?.['location'] ?? req.responseHeaders?.['Location'];
    if (location && URL.canParse(location, req.url)) write.location = new URL(location, req.url).href;
    writes.push(write);
  }
  for (const ev of core.store.events({ since: start, types: ['write_sent', 'ws_sent'] })) {
    // What the guard let out is the truth; the request table only has what the
    // page's own target showed.
    if (ev.type === 'write_sent') {
      const d = ev.data as { method: string; url: string; resourceType: string };
      const key = `${d.method.toUpperCase()} ${d.url}`;
      const left = seen.get(key) ?? 0;
      if (left > 0) seen.set(key, left - 1);
      else writes.push({ method: d.method.toUpperCase(), path: bareOf(d.url), ...(d.resourceType === 'document' ? {} : { xhr: true }) });
    } else {
      writes.push({ method: 'WEBSOCKET', path: bareOf(String(ev.data['url'] ?? '')), xhr: true });
    }
  }
  return writes;
}

export function writesOf(core: EngineCore, firstAction: number): WriteRecord[] {
  const start = core.store.actions({ from: firstAction, limit: 1 })[0]?.t0;
  return start === undefined ? [] : writesSince(core, start);
}

/** Actions that leave something for an editor to save on its own. */
const EDITS: ReadonlySet<ActionKind> = new Set(['fill', 'type', 'select', 'check', 'uncheck', 'press', 'upload']);

/** How long a run waits for a save that has not started yet. */
const LATE_WRITE_MS = 5000;

/**
 * An editor that saves on its own does it seconds after the last key: closing
 * the allowlist before that blocks the very write the run is for. Waits when
 * nothing was sent since the last edit (or at all), and then for the answers
 * still due. Returns the edit nothing was sent after, if there is one.
 */
export async function waitForPendingSave(core: EngineCore, firstAction: number): Promise<{ id: number; name: string } | undefined> {
  const actions = core.store.actions({ from: firstAction });
  const first = actions[0];
  if (first === undefined) return undefined;
  const edit = actions.findLast((a) => EDITS.has(a.kind) && a.error === undefined);
  const since = edit?.t0 ?? first.t0;
  const deadline = Date.now() + LATE_WRITE_MS;
  const stopped = (): boolean => core.stopReason !== undefined;
  while (writesSince(core, since).length === 0 && Date.now() < deadline && !stopped()) await new Promise((r) => setTimeout(r, 100));
  const answersBy = Date.now() + LATE_WRITE_MS;
  while (core.store.requests({ since: first.t0 }).some((r) => isWriteMethod(r.method) && r.status === undefined && r.failed === undefined) && Date.now() < answersBy && !stopped()) {
    await new Promise((r) => setTimeout(r, 50));
  }
  return edit !== undefined && writesSince(core, since).length === 0 ? { id: edit.id, name: edit.targetName ?? '' } : undefined;
}

/** Runs `fn` and stops the run when its time is up, before the caller gives up on it. */
export async function withTimeLimit<T>(core: EngineCore, limitMs: number | undefined, fn: () => Promise<T>): Promise<T> {
  if (limitMs === undefined) return fn();
  const timer = setTimeout(() => core.stopRun(`the time limit of ${Math.round(limitMs / 1000)} s ran out`), limitMs);
  try {
    return await fn();
  } finally {
    clearTimeout(timer);
  }
}
