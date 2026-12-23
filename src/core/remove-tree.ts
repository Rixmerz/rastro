import { rmSync } from 'node:fs';

const TRIES = 20;
const PAUSE_MS = 100;

/**
 * Deletes a directory that a process on its way out may still be writing to.
 * `maxRetries` is not enough: Node 22 repeats only the last `rmdir`, so a file
 * written after the first pass makes every one of its retries fail.
 */
export function removeTree(dir: string): void {
  for (let i = 1; ; i++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (i === TRIES || !['ENOTEMPTY', 'EBUSY', 'EPERM', 'EEXIST'].includes(code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PAUSE_MS);
    }
  }
}
