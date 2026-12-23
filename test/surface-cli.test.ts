// What the command line understands: what each form becomes, and what it
// refuses instead of guessing. The engine is a fake that repeats its call.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { call } from '../src/daemon/client.ts';
import { USAGE } from '../src/cli/args.ts';
import { splitWords } from '../src/cli/surface.ts';

const BIN = new URL('../bin/rastro.js', import.meta.url).pathname;
const SESSION = 'surface-cli';
const ENV = ['RASTRO_HOME', 'XDG_RUNTIME_DIR', 'RASTRO_ENGINE_MODULE'] as const;
let dirs: string[];

beforeAll(() => {
  dirs = ['home', 'run'].map((n) => mkdtempSync(join(tmpdir(), `rastro-scli-${n}-`)));
  process.env.RASTRO_HOME = dirs[0];
  process.env.XDG_RUNTIME_DIR = dirs[1];
  process.env.RASTRO_ENGINE_MODULE = new URL('./helpers/fake-engine.ts', import.meta.url).pathname;
});

afterAll(async () => {
  await call(SESSION, 'close', {}, { spawn: false, timeoutMs: 2000 }).catch(() => undefined);
  for (const name of ENV) delete process.env[name];
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function cli(args: string[], env: NodeJS.ProcessEnv = {}, input?: string): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, '-s', SESSION, ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end(input);
    let [stdout, stderr] = ['', ''];
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ stdout, stderr, code }));
  });
}

const UNDERSTOOD: [string[], string, Record<string, unknown>][] = [
  [['fill', 'e12', 'Ana María'], 'act', { kind: 'fill', ref: 'e12', value: 'Ana María' }],
  [['fill', '--text', 'City', 'Lima'], 'act', { kind: 'fill', text: 'City', value: 'Lima' }],
  [['fill', 'e1=Ana', 'e2=a=b', '--submit', 'e9'], 'fillForm', { fields: [{ ref: 'e1', value: 'Ana' }, { ref: 'e2', value: 'a=b' }], submit: 'e9' }],
  [['fill', 'e3=Spa', 'e3=Crib', '--press', 'Enter'], 'fillForm', { fields: [{ ref: 'e3', values: ['Spa', 'Crib'] }], press: 'Enter' }],
  [['fill', 'e1', 'x', '--press', 'Enter'], 'fillForm', { fields: [{ ref: 'e1', value: 'x' }], press: 'Enter' }],
  [['fill', 'e12', '--from', 'secret:shop'], 'act', { kind: 'fill', ref: 'e12', from: 'secret:shop' }],
  [['type', '--text', 'Code', '--from', 'secret:shop'], 'act', { kind: 'type', text: 'Code', from: 'secret:shop' }],
  [['fill', 'e12', '--from', 'secret:shop', '--submit', 'e9'], 'fillForm', { fields: [{ ref: 'e12', from: 'secret:shop' }], submit: 'e9' }],
  [['fill', 'e12', '-5'], 'act', { kind: 'fill', ref: 'e12', value: '-5' }],
  [['clear', 'x3'], 'act', { kind: 'clear', ref: 'x3' }],
  [['press', 'Control+k'], 'act', { kind: 'press', value: 'Control+k' }],
  [['press', '-', 'Escape'], 'act', { kind: 'press', value: 'Escape' }],
  [['press', 'f1e2', 'Enter'], 'act', { kind: 'press', ref: 'f1e2', value: 'Enter' }],
  [['act', 'e5', 'press', 'Enter'], 'act', { kind: 'press', ref: 'e5', value: 'Enter' }],
  [['select', 'e4', 'Spa', 'Crib'], 'act', { kind: 'select', ref: 'e4', values: ['Spa', 'Crib'] }],
  [['click', 'e5', '--button', 'right', '--modifiers', 'Control,Shift'], 'act', { kind: 'click', ref: 'e5', button: 'right', modifiers: ['Control', 'Shift'] }],
  [['click', 'e5', '--dialog', 'accept', '--dialog-text', 'Luis'], 'act', { ref: 'e5', dialog: 'accept', dialogText: 'Luis' }],
  [['drag', 'e5', 'Column done'], 'act', { kind: 'drag', ref: 'e5', to: 'Column done' }],
  [['scroll', 'down'], 'act', { kind: 'scroll', value: 'down' }],
  [['scroll', 'e7', 'bottom'], 'act', { kind: 'scroll', ref: 'e7', value: 'bottom' }],
  [['scroll', '--until', 'Post 90'], 'act', { kind: 'scroll', until: 'Post 90' }],
  [['view', 'main', '--from', '41'], 'view', { region: 'main', from: 41 }],
  [['read', 'e12'], 'read', { ref: 'e12' }],
  [['wait', 'Saved'], 'wait', { text: 'Saved' }],
  [['wait', 'e5'], 'wait', { ref: 'e5' }],
  [['wait', '--gone', 'Loading', '--timeout-ms', '900'], 'wait', { gone: 'Loading', timeoutMs: 900 }],
  [['wait', '--download'], 'wait', { download: true }],
  [['dialog', 'accept', 'Luis'], 'dialog', { answer: 'accept', text: 'Luis' }],
  [['dialog'], 'dialog', {}],
  [['tabs', 'select', 't2'], 'tabs', { select: 't2' }],
  [['tabs', 'close', 't2'], 'tabs', { close: 't2' }],
  [['console', '--all'], 'console', { all: true }],
  [['steps', 'click e5', 'wait "All done"', 'read main'], 'steps', { steps: [{ do: 'act', kind: 'click', ref: 'e5' }, { do: 'wait', text: 'All done' }, { do: 'read', region: 'main' }] }],
];

const REFUSED: [string[], RegExp][] = [
  [['fill', 'e12', 'Ana', 'María'], /fill takes one value \(got 2\): quote it/],
  [['fill', 'e12'], /fill needs a value; to empty the field: rastro clear e12/],
  [['fill', 'e1=Ana', 'María'], /expected ref=value, got "María"/],
  [['fill', 'e12', 'x', '--from', 'secret:shop'], /only one of them/],
  [['fill', 'e1=x', '--from', 'secret:shop'], /fill one field/],
  [['type', 'e12', '--from', 'secret:shop', '--stdin'], /not both/],
  [['click'], /missing ref/],
  [['click', 'e5', 'e6'], /click takes one ref \(got "e6" too\)/],
  [['press', 'e5'], /missing key/],
  [['drag', 'e5'], /drag takes two arguments/],
  [['view', 'main', 'nav'], /view takes .* \(got 2\)/],
  [['wait'], /one thing to wait for \(got 0\)/],
  [['wait', 'Saved', '--gone', 'Loading'], /one thing to wait for \(got 2\)/],
  [['dialog', 'yes'], /accept or dismiss \(got "yes"\)/],
  [['tabs', 'use', 't2'], /tabs takes select or close/],
  [['back', 'now'], /back takes no positional argument \(got "now"\)/],
  [['steps', 'cookies'], /step 1: cookies cannot be a step/],
  [['steps', 'click e5', 'fill e6'], /step 2 \(fill e6\): fill needs a value/],
];

describe('command line', () => {
  test.each(UNDERSTOOD)('%j', async (args, method, params) => {
    const { stdout, stderr, code } = await cli([...args, '--json']);
    expect(code, stderr).toBe(0);
    const { data } = JSON.parse(stdout) as { data: { method: string; params: Record<string, unknown> } };
    expect(data.method).toBe(method);
    expect(data.params).toMatchObject(params);
  });

  test.each(REFUSED)('refuses %j', async (args, message) => {
    const { stdout, stderr, code } = await cli(args);
    expect(stderr).toMatch(message);
    expect(stdout).toBe('');
    expect(code).toBe(2);
  });

  test('a secret comes through a pipe, and one on the command line gets a warning', async () => {
    const { stdout, stderr } = await cli(['fill', 'e12', '--stdin', '--json'], {}, 'p4ss word\n');
    expect((JSON.parse(stdout) as { data: { params: unknown } }).data.params).toMatchObject({ ref: 'e12', value: 'p4ss word', secret: true });
    expect(stderr).toBe('');
    expect((await cli(['fill', 'e12', 'p4ss', '--secret'])).stderr).toContain('warning: a value on the command line');
  });

  test('a geolocation and a user reach open as they were given', async () => {
    const { stdout } = await cli(['open', '--geolocation', '-12.05,-77.04', '--http-auth', 'ann:secret:site', '--json']);
    expect((JSON.parse(stdout) as { data: { params: unknown } }).data.params).toMatchObject({ settings: { geolocation: '-12.05,-77.04', httpAuth: 'ann:secret:site' } });
  });

  test('help knows the commands of two words', async () => {
    for (const command of ['record start', 'flow link', 'flood show', 'routine run']) {
      const { stdout, code } = await cli([...command.split(' '), '--help']);
      expect(code).toBe(0);
      expect(stdout).toContain(USAGE[command]);
    }
  });

  test('commands that only read what is on disk', async () => {
    expect((await cli(['routine', 'list'])).code).toBe(0);
    expect((await cli(['routine', 'show', 'nope'])).stderr).toMatch(/nope/);
    expect((await cli(['flood', 'list'])).stdout).toContain('no floods yet');
    expect((await cli(['flood', 'status'])).stdout).toContain('no floods yet');
    expect((await cli(['flood', 'show', 'nope'])).stderr).toMatch(/nope/);
    expect((await cli(['flood', 'stop', 'nope'])).stdout).toContain('flood nope is not running');
  });

  test('secret set says there is no keyring before it asks for the value', async () => {
    const { stdout, stderr, code } = await cli(['secret', 'set', 'site'], { RASTRO_SECRET_TOOL: '/nonexistent/secret-tool', DISPLAY: '', WAYLAND_DISPLAY: '' });
    expect(code).not.toBe(0);
    expect(stdout + stderr).not.toMatch(/value for site/);
    expect(stderr).toMatch(/secret-tool|keyring|keychain/i);
  });
});

test('a step is split like a shell would', () => {
  expect(splitWords(`fill e1 "San José" 'it''s' ""`)).toEqual(['fill', 'e1', 'San José', 'its', '']);
  expect(splitWords('fill e1 "say \\"hi\\""')).toEqual(['fill', 'e1', 'say "hi"']);
  expect(() => splitWords('fill e1 "open')).toThrow(/unclosed "/);
});
