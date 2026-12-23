// Answers too long to print go to the session's `out` directory (0600), and
// can be paged back by name by a client that has no file access of its own.

import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { writePrivateFile } from '../core/files.ts';
import { ensurePrivateDir, sessionPaths } from '../core/paths.ts';
import { RastroError } from '../core/types.ts';
import { cutAt } from '../format/bound.ts';

export function spill(session: string, name: string, text: string, ext: 'txt' | 'json' = 'txt'): string {
  const paths = sessionPaths(session);
  ensurePrivateDir(paths.out);
  const path = join(paths.out, `${name}-${new Date().toISOString().replace(/:/g, '-')}.${ext}`);
  writePrivateFile(path, text, { replace: true });
  return path;
}

/** `max` characters of a saved answer from character `from` (1-based), plus
 * where the next page starts. Only names inside the session's `out`. */
export function readSpilled(session: string, name: string, from: number, max: number): { text: string; from: number; to: number; total: number } {
  const path = join(sessionPaths(session).out, basename(name));
  if (basename(name) !== name || !existsSync(path)) {
    throw new RastroError(`no saved answer "${name}" in session ${session}`, 'use the name a cut answer gave you', 'usage');
  }
  const whole = readFileSync(path, 'utf8');
  const start = Math.max(1, Math.floor(from));
  if (start > whole.length) throw new RastroError(`${name} has ${String(whole.length)} characters`, undefined, 'usage');
  const text = cutAt(whole.slice(start - 1), max);
  return { text, from: start, to: start - 1 + text.length, total: whole.length };
}
