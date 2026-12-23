import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { removeTree } from '../src/core/remove-tree.ts';

test('a directory another process is still writing to goes once that process ends', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'busy-'));
  const writer = spawn(process.execPath, ['-e', `
    const fs = require('node:fs');
    const end = Date.now() + 600;
    for (let i = 0; Date.now() < end; i++) {
      try { fs.mkdirSync(${JSON.stringify(join(dir, 'a'))}, { recursive: true }); fs.writeFileSync(${JSON.stringify(join(dir, 'a', 'f'))} + i % 500, 'x'); } catch {}
      if (i === 500) console.log('writing');
    }`]);
  const ended = once(writer, 'exit');
  await once(writer.stdout, 'data');
  // Blocks this process, not the writer. A pass that found it quiet may have
  // finished early, and then the writer made the directory again.
  removeTree(dir);
  await ended;
  removeTree(dir);
  expect(existsSync(dir)).toBe(false);
}, 20_000);
