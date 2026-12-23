// The person's limits: how a policy file is read, how layers add up, and what
// is refused. Files live in a temporary directory; no browser.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  assertMethodAllowed,
  assertProfileAllowed,
  assertWithin,
  clipWrites,
  loadPolicy,
  mergePolicies,
  NO_POLICY,
  parsePolicy,
  userPolicyFile,
} from '../src/security/policy.ts';
import { RastroError } from '../src/core/types.ts';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'rastro-policy-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const none = '/nonexistent/policy.yaml';

describe('reading a policy', () => {
  test('no file, no limits', () => {
    expect(loadPolicy({ XDG_CONFIG_HOME: join(dir, 'empty') }, none)).toEqual(NO_POLICY);
  });

  test('every key', () => {
    const p = parsePolicy(
      'allowWrite: [shop.test, "POST bank.test/pay/**"]\nallowHosts: [shop.test]\nallowFiles: [/srv/site]\nallowUpload: [~/out]\nprofiles: [brave]\neval: false\nreveal: false\nreplay: false\nroutines: trusted\napproveWrites: true\n',
      'p.yaml',
    );
    expect(p).toMatchObject({ allowWrite: ['shop.test', 'POST bank.test/pay/**'], eval: false, reveal: false, replay: false, routines: 'trusted', approveWrites: true });
    expect(p.allowUpload?.[0]).toMatch(/^\/.*\/out$/);
  });

  test.each([
    ['a typo in a key', 'alowWrite: [shop.test]\n', /alowWrite/],
    ['broken YAML', 'allowWrite: [shop.test\n', /unusable policy/],
    ['a string where a list goes', 'allowWrite: shop.test\n', /allowWrite/],
    ['a rule nobody can match', 'allowWrite: [com]\n', /shared by unrelated sites/],
    ['a relative directory', 'allowUpload: [out]\n', /absolute path/],
    ['an unknown routines value', 'routines: vetted\n', /routines/],
  ])('%s stops everything instead of meaning "no limits"', (_what, text, message) => {
    expect(() => parsePolicy(text, 'p.yaml')).toThrow(message);
  });

  test('RASTRO_POLICY adds a layer and cannot lift the one in the config directory', () => {
    const env = { XDG_CONFIG_HOME: join(dir, 'cfg'), RASTRO_POLICY: join(dir, 'extra.yaml') };
    mkdirSync(join(dir, 'cfg', 'rastro'), { recursive: true });
    writeFileSync(userPolicyFile(env), 'allowWrite: [shop.test]\neval: false\n');
    writeFileSync(env.RASTRO_POLICY, 'allowWrite: ["*"]\neval: true\nreplay: false\n');
    const p = loadPolicy(env, none);
    expect(p).toMatchObject({ allowWrite: ['shop.test'], eval: false, replay: false });
    expect(p.sources).toHaveLength(2);
  });

  test('a RASTRO_POLICY that is not there is an error, not an absence of limits', () => {
    expect(() => loadPolicy({ XDG_CONFIG_HOME: join(dir, 'empty'), RASTRO_POLICY: join(dir, 'gone.yaml') }, none)).toThrow(/ENOENT/);
  });
});

describe('two layers', () => {
  test('lists keep what both allow', () => {
    const a = parsePolicy('allowWrite: [shop.test, bank.test]\n', 'a');
    const b = parsePolicy('allowWrite: [api.shop.test, other.test]\n', 'b');
    expect(mergePolicies(a, b).allowWrite).toEqual(['api.shop.test']);
    expect(mergePolicies(b, a).allowWrite).toEqual(['api.shop.test']);
  });

  test('disjoint lists allow nothing, which is not the same as no list', () => {
    expect(mergePolicies(parsePolicy('allowWrite: [a.test]\n', 'a'), parsePolicy('allowWrite: [b.test]\n', 'b')).allowWrite).toEqual([]);
  });
});

describe('what is refused', () => {
  test('writes past the ceiling, naming the place and the file to edit', () => {
    const p = parsePolicy('allowWrite: [shop.test]\n', '/cfg/policy.yaml');
    expect(() => assertWithin(p, { allowWrite: ['api.shop.test'] })).not.toThrow();
    let err: unknown;
    try {
      assertWithin(p, { allowWrite: ['*'] });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RastroError);
    expect((err as RastroError).message).toBe('writes to *: not allowed by the policy');
    expect((err as RastroError).hint).toContain('/cfg/policy.yaml');
  });

  test('a malformed entry is refused with or without a policy', () => {
    expect(() => assertWithin(NO_POLICY, { allowWrite: ['com'] })).toThrow(/--allow-write: cannot use «com»/);
  });

  test('a directory outside the ceiling, links resolved', () => {
    const allowed = join(dir, 'allowed');
    const outside = join(dir, 'outside');
    mkdirSync(join(allowed, 'sub'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(allowed, 'link'));
    const p = parsePolicy(`allowUpload: [${allowed}]\n`, 'p');
    expect(() => assertWithin(p, { allowUpload: [join(allowed, 'sub')] })).not.toThrow();
    expect(() => assertWithin(p, { allowUpload: [outside] })).toThrow(/uploading from/);
    expect(() => assertWithin(p, { allowUpload: [join(allowed, 'link')] })).toThrow(/uploading from/);
    expect(() => assertWithin(p, { allowUpload: [`${allowed}-other`] })).toThrow(/uploading from/);
  });

  test('what Rastro would allow on its own is trimmed, not refused', () => {
    expect(clipWrites(parsePolicy('allowWrite: [shop.test]\n', 'p'), ['shop.test', 'evil.test'])).toEqual(['shop.test']);
  });

  test('profiles: a browser covers all of its profiles, an empty list none', () => {
    const p = parsePolicy('profiles: [brave, "chrome:Work"]\n', 'p');
    expect(() => assertProfileAllowed(p, 'brave:Default')).not.toThrow();
    expect(() => assertProfileAllowed(p, 'chrome:Work')).not.toThrow();
    expect(() => assertProfileAllowed(p, 'chrome:Default')).toThrow(/borrowing the profile chrome:Default/);
    expect(() => assertProfileAllowed(p, 'brave-origin:Default')).toThrow(/not allowed/);
    expect(() => assertProfileAllowed(parsePolicy('profiles: []\n', 'p'), 'brave:Default')).toThrow(/not allowed/);
  });

  test('eval, replay and --reveal', () => {
    const p = parsePolicy('eval: false\nreplay: false\nreveal: false\n', 'p');
    expect(() => assertMethodAllowed(p, 'eval', {})).toThrow(/eval/);
    expect(() => assertMethodAllowed(p, 'replay', { yes: true })).toThrow(/replay/);
    expect(() => assertMethodAllowed(p, 'cookies', { reveal: true })).toThrow(/--reveal/);
    expect(() => assertMethodAllowed(p, 'cookies', {})).not.toThrow();
    expect(() => assertMethodAllowed(NO_POLICY, 'eval', { reveal: true })).not.toThrow();
  });
});
