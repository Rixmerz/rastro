#!/usr/bin/env node
// A published package ships `dist/` and no `src/` (see the `files` field), and
// Node refuses to strip types under node_modules, so an installed copy has to
// reach the compiled entry point. A working clone has `src/` and must run it
// directly, or every edit would need a build to be visible.
import { existsSync } from 'node:fs';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';

// Before anything is loaded: an old Node fails on the first import with an
// error that says nothing about its age.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 5)) {
  process.stderr.write(`error: Rastro needs Node 22.5 or newer, this is ${process.version}\nhint: install a newer one, or put it first in PATH\n`);
  process.exit(1);
}

const source = new URL('../src/cli/main.ts', import.meta.url);
await import(existsSync(fileURLToPath(source)) ? source.href : new URL('../dist/cli/main.js', import.meta.url).href);
