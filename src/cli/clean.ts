// `rastro gc` and `rastro purge`: they work on files, not on a daemon, and
// leave alone every session that is running.

import { parseArgs } from 'node:util';
import { assertSessionName } from '../core/paths.ts';
import { sweepProfileCopies } from '../core/profile-copy.ts';
import { RastroError } from '../core/types.ts';
import { listSessions } from '../daemon/client.ts';
import { collectGarbage, DEFAULT_GC_DAYS, parseAge, purgeSession, traceCapBytes } from '../store/retention.ts';
import { toNumber, USAGE, UsageError } from './args.ts';

interface Outcome {
  text: string;
  data: unknown;
}

const MB = 1024 * 1024;

function megabytes(bytes: number): string {
  return `${(bytes / MB).toFixed(1)} MB`;
}

function options(args: string[], spec: NonNullable<Parameters<typeof parseArgs>[0]>['options'], command: string): { values: Record<string, unknown>; positionals: string[] } {
  try {
    return parseArgs({ args, options: spec, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError(`${err instanceof Error ? err.message : String(err)}\nusage: ${USAGE[command]!}`);
  }
}

async function runningSessions(): Promise<Set<string>> {
  return new Set((await listSessions()).filter((s) => s.state !== 'stopped').map((s) => s.session));
}

export async function runGc(args: string[]): Promise<Outcome> {
  const { values } = options(args, { 'older-than': { type: 'string' }, 'max-size': { type: 'string' }, 'dry-run': { type: 'boolean' } }, 'gc');
  const maxMb = toNumber(values['max-size'] as string | undefined, '--max-size');
  const dryRun = values['dry-run'] === true;
  const results = collectGarbage({
    olderThanMs: parseAge((values['older-than'] as string | undefined) ?? `${String(DEFAULT_GC_DAYS)}d`),
    maxBytes: maxMb === undefined ? traceCapBytes() : maxMb * MB,
    dryRun,
    running: await runningSessions(),
  });
  // Somebody's logins: these go whatever their age.
  const copies = sweepProfileCopies(dryRun);
  const total = results.reduce((sum, r) => sum + r.bytes, 0);
  const lines = results.map((r) => `${r.session}: ${r.what === 'removed' ? 'trace' : 'oldest details'} ${dryRun ? 'would be ' : ''}${r.what} · ${megabytes(r.bytes)}`);
  lines.push(...copies.map((s) => `${s}: copied profile ${dryRun ? 'would be ' : ''}removed`));
  if (results.length > 0 || copies.length === 0) lines.push(results.length === 0 ? 'nothing to clean' : `${dryRun ? 'would free' : 'freed'} ${megabytes(total)} · logins, downloads and exports kept`);
  return { text: lines.join('\n'), data: { dryRun, sessions: results, bytes: total, profileCopies: copies } };
}

export async function runPurge(args: string[]): Promise<Outcome> {
  const { values, positionals } = options(args, { yes: { type: 'boolean' } }, 'purge');
  const session = positionals[0];
  if (session === undefined) throw new UsageError(`missing session\nusage: ${USAGE['purge']!}`);
  assertSessionName(session);
  if ((await runningSessions()).has(session)) throw new RastroError(`session ${session} is running`, `close it first: rastro -s ${session} close`);
  if (values['yes'] !== true) {
    throw new RastroError(`purge deletes everything of session ${session}: its trace, its browser profile with its logins, its downloads and exports`, `rastro purge ${session} --yes`);
  }
  const bytes = purgeSession(session);
  return { text: `purged ${session} · ${megabytes(bytes)}`, data: { session, bytes } };
}
