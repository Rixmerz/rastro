// What the documentation tells a person or a model to type has to exist: a
// model copies an example to the letter. Every `rastro …` in the README, the
// guides and the plugin is checked against the usage of the command, and every
// environment variable against the code.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';
import { USAGE } from '../src/cli/args.ts';
import { parseFlow } from '../src/flow/format.ts';

const ROOT = new URL('..', import.meta.url).pathname;

function filesUnder(dir: string, ext: RegExp): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return filesUnder(path, ext);
    return ext.test(name) ? [path] : [];
  });
}

const DOCS = [
  ...['README.md', 'CONTRIBUTING.md', 'SECURITY.md'].map((f) => join(ROOT, f)),
  ...filesUnder(join(ROOT, 'docs'), /\.md$/),
  ...filesUnder(join(ROOT, 'plugin'), /\.md$/),
];

/** Flags every command takes, and those that only make sense before one. */
const GLOBAL = new Set(['--json', '--help', '--version', '--session', '--timeout-ms', '--reveal']);
const COMMANDS = Object.keys(USAGE).sort((a, b) => b.length - a.length);

/** The commands in the code of a page: its blocks, line by line, and its inline code. */
function commandsIn(markdown: string): string[] {
  const found: string[] = [];
  const add = (code: string) => {
    for (const m of code.matchAll(/(?:^|\$ |`|\(|-- )rastro ([a-z][^\n]*)/g)) found.push(m[1]!);
  };
  const prose = markdown.replace(/^---\n[^]*?\n---\n/, '').replace(/^```(\w*)\n([^]*?)^```/gm, (_all, lang: string, code: string) => {
    if (['bash', 'console', 'sh'].includes(lang)) {
      for (const line of code.replace(/\\\n\s*/g, '').split('\n')) add(line);
    }
    return '';
  });
  for (const m of prose.matchAll(/`([^`]+)`/g)) add(m[1]!.replace(/\s+/g, ' '));
  return found;
}

/** Words of a command line, without what is quoted, commented or piped. */
function words(line: string): string[] {
  return line
    .replace(/"[^"]*"|'[^']*'/g, 'x')
    .replace(/\s+#.*$/, '')
    .split(/\s+/)
    .filter((w) => w !== '');
}

describe('commands in the documentation', () => {
  test.each(DOCS.map((f) => [relative(ROOT, f), f] as const))('%s', (_name, file) => {
    const wrong: string[] = [];
    for (const line of commandsIn(readFileSync(file, 'utf8'))) {
      const args = words(line);
      const bare = args.join(' ');
      const command = COMMANDS.find((c) => bare === c || bare.startsWith(`${c} `));
      if (command === undefined) {
        wrong.push(`${line}: no such command`);
        continue;
      }
      // A command with subcommands lists their flags in its own usage too.
      const usage = Object.entries(USAGE).filter(([c]) => c === command || c === command.split(' ')[0]).map(([, u]) => u).join(' ');
      const known = new Set(usage.match(/--[a-z][a-z-]*/g));
      for (const flag of bare.match(/(?<=\s)--[a-z][a-z-]*/g) ?? []) {
        if (!known.has(flag) && !GLOBAL.has(flag)) wrong.push(`${line}: ${command} has no ${flag}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test('the check sees the commands', () => {
    const readme = commandsIn(readFileSync(join(ROOT, 'README.md'), 'utf8'));
    expect(readme.length).toBeGreaterThan(20);
    expect(commandsIn('```bash\nrastro nope --x\n```')).toEqual(['nope --x']);
  });
});

test('every variable the code reads is documented, and the other way round', () => {
  const read = new Set(filesUnder(join(ROOT, 'src'), /\.ts$/).flatMap((f) => readFileSync(f, 'utf8').match(/\bRASTRO_[A-Z_]+\b/g) ?? []));
  // Stand-ins for the tests, not for people.
  for (const own of ['RASTRO_ENGINE_MODULE', 'RASTRO_RECORD_HEADLESS', 'RASTRO_SECRET_TOOL', 'RASTRO_SECURITY_TOOL']) read.delete(own);
  const table = readFileSync(join(ROOT, 'docs/configuration.md'), 'utf8');
  const documented = new Set([...table.matchAll(/^\| `(RASTRO_[A-Z_]+)`/gm)].map((m) => m[1]!));
  expect([...documented].sort()).toEqual([...read].sort());
});

test('links between documents lead somewhere', () => {
  const broken: string[] = [];
  const slug = (title: string) => title.toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s/g, '-');
  for (const file of DOCS) {
    for (const [, target] of readFileSync(file, 'utf8').matchAll(/\]\((?!https?:)([^)\s]+)\)/g)) {
      const [path, anchor] = target!.split('#');
      const dest = path === '' ? file : join(file, '..', path!);
      const text = statSync(dest, { throwIfNoEntry: false });
      if (text === undefined) broken.push(`${relative(ROOT, file)}: ${target}`);
      else if (anchor !== undefined) {
        const titles = [...readFileSync(dest, 'utf8').matchAll(/^#+ (.*)$/gm)].map((m) => slug(m[1]!));
        if (!titles.includes(anchor)) broken.push(`${relative(ROOT, file)}: ${target}`);
      }
    }
  }
  expect(broken).toEqual([]);
});

test('the skill stays short: it is loaded whole', () => {
  const skill = readFileSync(join(ROOT, 'plugin/skills/rastro/SKILL.md'), 'utf8');
  // Four characters to a token, the measure of the agent-integration spec.
  expect(Math.ceil(skill.length / 4)).toBeLessThanOrEqual(1500);
});

test('every flow written in the documentation is a valid flow', () => {
  const flows = DOCS.flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((yaml) => /^name: /m.test(yaml) && /^steps:/m.test(yaml)));
  expect(flows.length).toBeGreaterThan(2);
  for (const yaml of flows) expect(() => parseFlow(yaml), yaml).not.toThrow();
});
