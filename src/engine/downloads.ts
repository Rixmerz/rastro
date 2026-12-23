// Where a download lands. The name is the page's: it is reduced to a bare file
// name, and a file that is already there is never replaced.

import { closeSync, openSync } from 'node:fs';
import { extname, join } from 'node:path';

/** A single path segment out of whatever the page suggested. */
export function safeFileName(suggested: string): string {
  const base = suggested
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .split(/[/\\]/)
    .at(-1)!
    .replace(/\s+/g, ' ')
    .trim();
  return base === '' || base === '.' || base === '..' ? 'download' : base.slice(-200);
}

/** Creates an empty file under a free name (`invoice.pdf`, `invoice (2).pdf`, …)
 * and returns its path. Created, not only looked up: two downloads that start
 * together must not pick the same one. */
export function reserveFile(dir: string, suggested: string): string {
  const name = safeFileName(suggested);
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n++) {
    const path = join(dir, n === 1 ? name : `${stem} (${String(n)})${ext}`);
    try {
      closeSync(openSync(path, 'wx', 0o600));
      return path;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || n >= 10_000) throw err;
    }
  }
}

export function formatSize(bytes: number | undefined): string {
  if (bytes === undefined) return '';
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
