// Keeps traces from growing without limit: a cap on each session's trace,
// applied while it runs, and the clean-up commands over the stopped ones.

import { existsSync, lstatSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { rastroHome, sessionPaths, type SessionPaths } from '../core/paths.ts';
import { removeProfileCopy } from '../core/profile-copy.ts';
import { loadBinding, restoreSavedSession } from '../core/profiles.ts';
import { RastroError } from '../core/types.ts';
import { BodyStore } from './bodies.ts';
import { TraceStore } from './db.ts';

const MB = 1024 * 1024;
export const DEFAULT_TRACE_MB = 512;
export const DEFAULT_GC_DAYS = 30;
/** Details of the most recent actions are never dropped to make room. */
const KEEP_ACTIONS = 20;

export function traceCapBytes(): number {
  return (Number(process.env.RASTRO_TRACE_MAX_MB) || DEFAULT_TRACE_MB) * MB;
}

/** Drops the oldest half of the detailed actions until the trace fits.
 * Returns the first action whose details remain, when anything was dropped. */
export function pruneToSize(store: TraceStore, bodies: BodyStore, maxBytes: number): number | undefined {
  let first: number | undefined;
  while (store.usedBytes() + bodies.usedBytes() > maxBytes) {
    const detailed = store.actions({ from: store.prunedBefore() ?? 0 });
    if (detailed.length <= KEEP_ACTIONS) break;
    const cut = detailed[Math.min(Math.ceil(detailed.length / 2), detailed.length - KEEP_ACTIONS)]!;
    store.pruneBefore(cut);
    bodies.keepOnly(store.bodyHashes());
    first = cut.id;
  }
  return first;
}

function sizeOf(path: string): number {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return 0;
  if (!stat.isDirectory()) return stat.size;
  return readdirSync(path).reduce((sum, f) => sum + sizeOf(join(path, f)), 0);
}

/** What a trace is made of. Not here, so never collected: the browser profile
 * (its logins), downloads, uploads and exports, which the user may want. */
function traceFiles(paths: SessionPaths): string[] {
  return [paths.db, `${paths.db}-wal`, `${paths.db}-shm`, paths.bodies, paths.out, join(paths.root, 'daemon.log')];
}

export interface GcResult {
  session: string;
  /** `removed`: the whole trace. `trimmed`: its oldest details, to fit the cap. */
  what: 'removed' | 'trimmed';
  bytes: number;
}

export interface GcOptions {
  olderThanMs: number;
  maxBytes: number;
  dryRun?: boolean;
  /** Sessions that must not be touched: their daemon is using the files. */
  running: ReadonlySet<string>;
  now?: number;
}

export function collectGarbage(opts: GcOptions): GcResult[] {
  const root = join(rastroHome(), 'sessions');
  if (!existsSync(root)) return [];
  const results: GcResult[] = [];
  for (const session of readdirSync(root).sort()) {
    if (opts.running.has(session)) continue;
    let paths: SessionPaths;
    try {
      paths = sessionPaths(session);
    } catch {
      continue; // not a session directory
    }
    if (!existsSync(paths.db)) continue;
    const files = traceFiles(paths);
    const before = files.reduce((sum, f) => sum + sizeOf(f), 0);
    const lastUse = Math.max(...files.slice(0, 2).map((f) => statSync(f, { throwIfNoEntry: false })?.mtimeMs ?? 0));
    if ((opts.now ?? Date.now()) - lastUse > opts.olderThanMs) {
      if (!opts.dryRun) for (const f of files) rmSync(f, { recursive: true, force: true });
      results.push({ session, what: 'removed', bytes: before });
    } else if (sizeOf(paths.db) + sizeOf(paths.bodies) > opts.maxBytes) {
      if (opts.dryRun) {
        results.push({ session, what: 'trimmed', bytes: sizeOf(paths.db) + sizeOf(paths.bodies) - opts.maxBytes });
        continue;
      }
      const store = TraceStore.open(paths.db);
      try {
        pruneToSize(store, new BodyStore(paths.bodies), opts.maxBytes);
        store.vacuum();
      } finally {
        store.close();
      }
      const freed = before - files.reduce((sum, f) => sum + sizeOf(f), 0);
      if (freed > 0) results.push({ session, what: 'trimmed', bytes: freed });
    }
  }
  return results;
}

/** Everything a session ever wrote, its browser profile and logins included. */
export function purgeSession(session: string): number {
  const paths = sessionPaths(session);
  const targets = [paths.root, paths.profile];
  const bytes = targets.reduce((sum, p) => sum + sizeOf(p), 0);
  if (!targets.some((p) => existsSync(p))) throw new RastroError(`no session ${session}`, 'rastro gc --dry-run lists the stored ones that would be cleaned');
  // The saved tabs of a borrowed browser go back to their owner first.
  const borrowed = loadBinding(paths);
  if (borrowed !== null && existsSync(paths.profileSessionsBackup)) restoreSavedSession(borrowed, paths.profileSessionsBackup);
  // The copy for a Snap or Flatpak browser lives outside the session.
  removeProfileCopy(paths);
  for (const p of targets) rmSync(p, { recursive: true, force: true });
  return bytes;
}

/** `7d`, `12h`, `30m` in milliseconds. */
export function parseAge(text: string): number {
  const match = /^(\d+(?:\.\d+)?)(d|h|m)$/.exec(text);
  if (!match) throw new RastroError(`cannot read the age "${text}"`, 'use a number and a unit: 7d, 12h or 30m');
  return Number(match[1]) * { d: 86_400_000, h: 3_600_000, m: 60_000 }[match[2] as 'd' | 'h' | 'm'];
}
