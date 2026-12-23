#!/usr/bin/env node
// One version, everywhere: package.json is the source, and the plugin manifest,
// the changelog and the release tag have to agree with it.
//   node scripts/check-versions.mjs [--tag vX.Y.Z] [--notes file.md]
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { tag: { type: 'string' }, notes: { type: 'string' } } });
const root = new URL('..', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

const { version } = JSON.parse(read('package.json'));
const problems = [];

const plugin = JSON.parse(read('plugin/.claude-plugin/plugin.json')).version;
if (plugin !== version) problems.push(`plugin.json says ${plugin}, package.json ${version}`);
if (values.tag !== undefined && values.tag !== `v${version}`) problems.push(`tag ${values.tag} does not match package.json ${version}`);

const changelog = read('CHANGELOG.md');
const start = changelog.indexOf(`\n## [${version}]`);
const end = start === -1 ? -1 : changelog.slice(start + 1).search(/\n(?:## |\[[^\]]+\]: )/);
const section = start === -1 ? '' : changelog.slice(start + 1, end === -1 ? undefined : start + 1 + end);
if (section === '') problems.push(`CHANGELOG.md has no section for ${version}`);
if (!changelog.includes(`\n[${version}]: `)) problems.push(`CHANGELOG.md has no link for ${version}`);

if (problems.length > 0) {
  for (const p of problems) console.error(`error: ${p}`);
  process.exit(1);
}
if (values.notes !== undefined) writeFileSync(values.notes, `${section.split('\n').slice(1).join('\n').trim()}\n`);
console.log(`version ${version} is consistent`);
