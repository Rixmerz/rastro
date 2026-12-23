// What is known of a recipe on this machine: which browser runs it matched and
// whether one proved it wrong. A recipe is verified once it matched two runs
// and every parameter had two values among them: with one value, a constant and
// a parameter look the same. Keyed by the recipe's own bytes, like the
// markers of state.ts, so a new link starts from nothing.

import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDir, routinesStateDir } from '../core/paths.ts';
import { writePrivate } from './state.ts';

interface Evidence {
  /** Parameter values of each matching run, as digests: long enough to tell two apart, too short to guess a value from. */
  runs: Record<string, string>[];
  mismatch?: string;
}

export interface LinkStatus {
  verified: boolean;
  /** Why the recipe must not be used, until it is linked again. */
  mismatch?: string;
  /** What a browser run still has to show. */
  missing?: string;
}

/** Enough runs to have seen two values of each parameter; older ones add nothing. */
const MAX_RUNS = 10;

function evidencePath(recipeHash: string): string {
  if (!/^[0-9a-f]{64}$/.test(recipeHash)) throw new Error(`invalid content hash "${recipeHash}"`);
  return join(routinesStateDir(), 'links', `${recipeHash}.json`);
}

function load(recipeHash: string): Evidence {
  try {
    return JSON.parse(readFileSync(evidencePath(recipeHash), 'utf8')) as Evidence;
  } catch {
    return { runs: [] };
  }
}

function save(recipeHash: string, evidence: Evidence): void {
  ensurePrivateDir(join(routinesStateDir(), 'links'));
  writePrivate(evidencePath(recipeHash), `${JSON.stringify(evidence)}\n`);
}

/** Notes a browser run the recipe matches, or the reason it does not. */
export function recordLinkRun(recipeHash: string, params: Record<string, string>, mismatch?: string): void {
  const evidence = load(recipeHash);
  if (mismatch !== undefined) return save(recipeHash, { runs: [], mismatch });
  const digest = (name: string, value: string): string => createHash('sha256').update(`${recipeHash} ${name} ${value}`).digest('hex').slice(0, 4);
  const run = Object.fromEntries(Object.entries(params).map(([name, value]) => [name, digest(name, value)]));
  save(recipeHash, { ...evidence, runs: [...evidence.runs, run].slice(-MAX_RUNS) });
}

/** The site answered in a way the recording did not: the recipe has to prove itself again. */
export function forgetLinkRuns(recipeHash: string): void {
  if (load(recipeHash).mismatch === undefined) rmSync(evidencePath(recipeHash), { force: true });
}

export function linkStatus(recipeHash: string, params: string[]): LinkStatus {
  const { runs, mismatch } = load(recipeHash);
  if (mismatch !== undefined) return { verified: false, mismatch };
  const same = params.filter((name) => new Set(runs.map((r) => r[name])).size < 2);
  if (runs.length >= 2 && same.length === 0) return { verified: true };
  const wanted = same.length > 0 ? ` with other values of ${same.join(', ')}` : '';
  return { verified: false, missing: `needs ${runs.length === 0 && same.length === 0 ? 'two browser runs' : `${runs.length === 0 ? 'two browser runs' : 'a browser run'}${wanted}`}` };
}
