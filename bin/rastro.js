#!/usr/bin/env node
// A published package ships `dist/` and no `src/` (see the `files` field), and
// Node refuses to strip types under node_modules, so an installed copy has to
// reach the compiled entry point. A working clone has `src/` and must run it
// directly, or every edit would need a build to be visible.
import { existsSync, mkdirSync } from 'node:fs';
import module from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';

// Every command is a new process: without a cache, each one parses the whole
// program again. Kept with Rastro's own files, not in the shared /tmp, where
// another user could plant code. The variable makes the daemon use it too.
if (!process.env.NODE_COMPILE_CACHE && !process.env.NODE_DISABLE_COMPILE_CACHE) {
  const dir = join(process.env.RASTRO_HOME ?? join(homedir(), '.local', 'share', 'rastro'), 'compile-cache');
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    module.enableCompileCache?.(dir);
    process.env.NODE_COMPILE_CACHE = dir;
  } catch {
    // Slower, nothing else: a read-only home must not stop `rastro --help`.
  }
}

const source = new URL('../src/cli/main.ts', import.meta.url);
const clone = existsSync(fileURLToPath(source));

// `node:sqlite` needs no flag since 22.13, and TypeScript runs as is since
// 22.18. Older versions used to install fine and then die in the daemon.
const [major, minor] = process.versions.node.split('.').map(Number);
const needed = clone ? 18 : 13;
if (major < 22 || (major === 22 && minor < needed)) {
  console.error(`error: rastro needs Node 22.${needed} or newer${clone ? ' to run from a clone' : ''}; this is ${process.versions.node}`);
  process.exit(1);
}

await import(clone ? source.href : new URL('../dist/cli/main.js', import.meta.url).href);
