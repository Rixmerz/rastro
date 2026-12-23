// The one way Rastro creates a file that holds something of the session:
// owner-only, never through a symbolic link somebody left there, and never on
// top of a file that was already there unless the caller said so.

import { constants, fchmodSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createPrivateFile, replacePrivateFile } from './private-file.ts';
import { RastroError } from './types.ts';

/**
 * Writes `path` with mode 0600. An existing file is an error, or replaced when
 * `replace` is set.
 */
export function writePrivateFile(path: string, data: string | Uint8Array, opts: { replace?: boolean } = {}): void {
  if (opts.replace) {
    replacePrivateFile(path, data);
    return;
  }
  try {
    createPrivateFile(path, data);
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
