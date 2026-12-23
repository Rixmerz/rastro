// One run at a time per cookie file, across processes: two would start from
// the same cookies, and on a site that rotates them the first one logs the
// second out. The lock is a file holding the owner's pid; the TypeScript and
// Python clients use the same one.

import { linkSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';

export class SessionBusy extends Error {}

function ownerIsAlive(lock: string): boolean {
  try {
    const pid = Number(readFileSync(lock, 'utf8'));
    // Created but not written yet, or left behind that way by a crash.
    if (!Number.isInteger(pid) || pid <= 0) return Date.now() - statSync(lock).mtimeMs < 5000;
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // No such process is the one certain answer; a lock that vanished is retried.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Moves a dead owner's lock aside. Renaming, not deleting: of two processes
 * that saw it dead only one can, and neither removes a lock taken meanwhile. */
function takeOver(lock: string): void {
  const aside = `${lock}.${process.pid}.stale`;
  try {
    renameSync(lock, aside);
    if (ownerIsAlive(aside)) linkSync(aside, lock);
  } catch {
    // someone else was faster.
  }
  rmSync(aside, { force: true });
}

export async function withFileLock<T>(lock: string, fn: () => Promise<T>, waitMs = 60_000): Promise<T> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    if (!ownerIsAlive(lock)) takeOver(lock);
    else if (Date.now() > deadline) throw new SessionBusy('another run is using this session; nothing was sent');
    else await new Promise((r) => setTimeout(r, 50));
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { force: true });
  }
}
