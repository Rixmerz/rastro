// The one way Rastro creates a file that holds something of the session:
// owner-only, never through a symbolic link somebody left there, and never on
// top of a file that was already there unless the caller said so.

import { closeSync, constants, fchmodSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { RastroError } from './types.ts';

const CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

function create(path: string, data: string | Uint8Array): void {
  const fd = openSync(path, CREATE, 0o600);
  try {
    // The mode above goes through the umask; this one does not.
    fchmodSync(fd, 0o600);
    const bytes = typeof data === 'string' ? Buffer.from(data) : data;
    for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes `path` with mode 0600. An existing file is an error, or replaced when
 * `replace` is set: written aside and renamed, so a link in its place is
 * replaced rather than followed and the old file's mode is not inherited.
 */
export function writePrivateFile(path: string, data: string | Uint8Array, opts: { replace?: boolean } = {}): void {
  if (opts.replace) {
    const aside = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      create(aside, data);
      renameSync(aside, path);
    } catch (err) {
      rmSync(aside, { force: true });
      throw err;
    }
    return;
  }
  try {
    create(path, data);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ELOOP') throw new RastroError(`${path} already exists`, 'pass another path, or --force to replace it');
    if (code === 'ENOENT') throw new RastroError(`no such directory for ${path}`);
    throw err;
  }
}

/** Opens a log for appending, owner-only even when an older version left it readable. */
export function openPrivateLog(path: string): number {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  fchmodSync(fd, 0o600);
  return fd;
}

/** `~` and `~/x`, as a person writes them in a flow or a policy. */
export function expandHome(path: string): string {
  if (path === '~') return homedir();
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}
