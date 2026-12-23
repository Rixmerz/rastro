// How bytes reach a file only its owner can read, never through a link left in
// its place. Imports nothing of ours: `flow emit` copies this file into the
// clients it writes.

import { closeSync, constants, fchmodSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const CREATE_PRIVATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

export function createPrivateFile(path: string, data: string | Uint8Array): void {
  const fd = openSync(path, CREATE_PRIVATE, 0o600);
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

/** Written aside and renamed: a link in its place is replaced rather than followed, and the old file's mode is not inherited. */
export function replacePrivateFile(path: string, data: string | Uint8Array): void {
  const aside = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    createPrivateFile(aside, data);
    renameSync(aside, path);
  } catch (err) {
    rmSync(aside, { force: true });
    throw err;
  }
}
