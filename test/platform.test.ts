// What differs between systems, as far as it can be checked on one of them:
// the pure parts, and the macOS keychain against a stand-in for `security`
// that keeps its entries in a file and prints what the real one is documented
// to print. Nothing here has met a real Mac or Windows.

import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { checkBrowserVersion, checkNode, checkPlatform, doctorPassed, formatDoctor, sandboxAdvice } from '../src/cli/doctor.ts';
import { assertSocketPathFits, socketPath } from '../src/core/paths.ts';
import { commandLineOf, pidAlive } from '../src/core/process.ts';
import { Keychain, keychainVault, parseDump, parsePassword } from '../src/security/keychain.ts';
import { secretGet, secretList, secretRemove, secretSet } from '../src/security/vault.ts';

describe('where a daemon listens', () => {
  test('a socket file, or a pipe of this user on Windows', () => {
    expect(socketPath('work', 'linux')).toMatch(/\/rastro\/work\.sock$|\/run\/work\.sock$/);
    const pipe = socketPath('work', 'win32');
    expect(pipe).toMatch(/^\\\\\.\\pipe\\rastro-[0-9a-f]{16}-work$/);
    expect(socketPath('other', 'win32')).not.toBe(pipe);
  });

  test('macOS allows four bytes less than Linux', () => {
    const at = (n: number): string => `/${'x'.repeat(n - 1)}`;
    expect(() => assertSocketPathFits(at(107), 'linux')).not.toThrow();
    expect(() => assertSocketPathFits(at(108), 'linux')).toThrow(/limit 107/);
    expect(() => assertSocketPathFits(at(103), 'darwin')).not.toThrow();
    expect(() => assertSocketPathFits(at(104), 'darwin')).toThrow(/limit 103/);
  });
});

test('the systems it installs on are the ones doctor calls supported', () => {
  const { os } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { os: string[] };
  for (const platform of ['linux', 'darwin', 'win32', 'freebsd'] as const) {
    expect(checkPlatform(platform).state, platform).toBe(os.includes(platform) ? 'ok' : 'warn');
  }
  expect(checkPlatform('win32').detail).toContain('nobody has tested it');
});

test('a process is found by its pid, with its command line', () => {
  expect(pidAlive(process.pid)).toBe(true);
  expect(commandLineOf(process.pid)).toMatch(/node|vitest/);
  expect(pidAlive(999_999_999)).toBe(false);
});

const FAKE_SECURITY = `#!/usr/bin/env node
const { readFileSync, writeFileSync, existsSync } = require('node:fs');
const db = process.argv[1] + '.json';
const load = () => (existsSync(db) ? JSON.parse(readFileSync(db, 'utf8')) : {});
writeFileSync(process.argv[1] + '.argv', JSON.stringify(process.argv.slice(2)));
const [command, ...args] = process.argv.slice(2);
const opt = (list, name) => list[list.indexOf(name) + 1];
if (command === '-i') {
  const line = readFileSync(0, 'utf8').trim().split(' ');
  const items = load();
  items[opt(line, '-a')] = opt(line, '-X');
  writeFileSync(db, JSON.stringify(items));
} else if (command === 'find-generic-password') {
  const hex = load()[opt(args, '-a')];
  if (hex === undefined) { console.error('security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.'); process.exit(44); }
  const text = Buffer.from(hex, 'hex').toString('latin1');
  console.error(/^[\\x20-\\x7e]*$/.test(text) ? 'password: "' + text + '"' : 'password: 0x' + hex.toUpperCase() + '  "..."');
} else if (command === 'dump-keychain') {
  console.log('keychain: "/Users/x/login.keychain-db"\\nclass: "genp"\\nattributes:\\n    "acct"<blob>="someone"\\n    "svce"<blob>="Other"');
  for (const name of Object.keys(load())) console.log('keychain: "/Users/x/login.keychain-db"\\nclass: "genp"\\nattributes:\\n    0x00000007 <blob>="rastro: ' + name + '"\\n    "acct"<blob>="' + name + '"\\n    "svce"<blob>="rastro"');
} else if (command === 'delete-generic-password') {
  const items = load();
  if (!(opt(args, '-a') in items)) process.exit(44);
  delete items[opt(args, '-a')];
  writeFileSync(db, JSON.stringify(items));
}
`;

describe('the macOS keychain', () => {
  let dir: string;
  let tool: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rastro-keychain-'));
    // CommonJS whatever directory it lands in.
    tool = join(dir, 'security.cjs');
    writeFileSync(tool, FAKE_SECURITY);
    chmodSync(tool, 0o755);
    process.env.RASTRO_SECURITY_TOOL = tool;
  });

  afterEach(() => {
    delete process.env.RASTRO_SECURITY_TOOL;
    rmSync(dir, { recursive: true, force: true });
  });

  test.each(['hunter2', 'contraseña ñandú', 'with "quotes" and \\ and $x', '0xdeadbeef', 'two\nlines'])('keeps %j as it is', (value) => {
    secretSet('shop.password', value);
    expect(secretGet('shop.password')).toBe(value);
    expect(secretList()).toEqual(['shop.password']);
    expect(secretRemove('shop.password')).toBe(true);
    expect(secretGet('shop.password')).toBeNull();
  });

  test('never puts a value on a command line', () => {
    secretSet('a.b', 'hunter2');
    expect(readFileSync(`${tool}.argv`, 'utf8')).not.toContain('hunter2');
    expect(readFileSync(`${tool}.argv`, 'utf8')).not.toContain(Buffer.from('hunter2').toString('hex'));
  });

  test('is used on macOS only, unless libsecret was chosen', () => {
    expect(keychainVault({}, 'linux')).toBeUndefined();
    expect(keychainVault({}, 'darwin')).toBeInstanceOf(Keychain);
    expect(keychainVault({ RASTRO_SECRET_TOOL: 'secret-tool' }, 'darwin')).toBeUndefined();
  });

  test('what it prints is read strictly', () => {
    expect(parsePassword('keychain: "x"\npassword: \n')).toBe('');
    expect(parsePassword('nothing here')).toBeUndefined();
    expect(parseDump('')).toEqual([]);
  });
});

describe('rastro doctor', () => {
  test('knows an old Node from a new one', () => {
    for (const v of ['v22.13.0', 'v22.24.0', 'v26.0.0']) expect(checkNode(v).state).toBe('ok');
    for (const v of ['v18.20.0', 'v20.11.1', 'v22.12.9']) expect(checkNode(v)).toMatchObject({ state: 'fail', fix: expect.stringContaining('22.13') as string });
  });

  test('warns about a browser far older than the one Playwright is made for', () => {
    expect(checkBrowserVersion('159.0.8154.112', '161.0.8219.4').state).toBe('ok');
    expect(checkBrowserVersion('140.0.1.1', '161.0.8219.4').state).toBe('warn');
    expect(checkBrowserVersion('who knows', '161.0.8219.4').state).toBe('warn');
  });

  test('tells the reasons for a missing sandbox apart', () => {
    const facts = { platform: 'linux' as const, root: false, apparmor: undefined, userns: undefined };
    expect(sandboxAdvice({ ...facts, root: true })).toContain('normal user');
    expect(sandboxAdvice({ ...facts, apparmor: '1' })).toContain('AppArmor');
    expect(sandboxAdvice({ ...facts, userns: '0' })).toContain('unprivileged_userns_clone=1');
  });

  test('says how to fix what fails, and a warning is not a failure', () => {
    const checks = [checkNode('v22.13.0'), { name: 'keyring', state: 'warn' as const, detail: 'locked', fix: 'unlock it' }];
    expect(formatDoctor(checks)).toBe('✓ node: v22.13.0\n! keyring: locked\n    unlock it');
    expect(doctorPassed(checks)).toBe(true);
    expect(doctorPassed([checkNode('v18.0.0')])).toBe(false);
  });

  test('an old Node is told apart before anything is loaded', () => {
    const bin = new URL('../bin/rastro.js', import.meta.url).pathname;
    // Node lets process.versions.node be redefined, which is as old as this machine gets.
    const pretend = `data:text/javascript,Object.defineProperty(process.versions,'node',{value:'18.20.0'})`;
    const { status, stderr } = spawnSync(process.execPath, ['--import', pretend, bin, 'status'], { encoding: 'utf8' });
    expect(stderr).toMatch(/^error: rastro needs Node 22\.\d+ or newer/);
    expect(status).toBe(1);
  });
});
