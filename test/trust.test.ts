// Who decides what an unattended agent may run: a routine only counts as
// trusted once a person accepted its exact content, `effect: read` is held to
// its word, and an MCP client cannot go past what its server was started with.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { EngineCore } from '../src/engine/engine.ts';
import { assertOpenAllowed } from '../src/mcp/limits.ts';
import { dispatchRoutine } from '../src/routines/dispatch.ts';
import { findRoutine, loadRoutines } from '../src/routines/registry.ts';
import { reviewRoutine, revokeTrust } from '../src/routines/trust.ts';
import { assertMethodAllowed, parsePolicy } from '../src/security/policy.ts';
import type { RoutineResult } from '../src/routines/result.ts';
import { html, startSite, type Site } from './fixtures/sites.ts';

let home: string;
let site: Site;
let own: string;
let repo: string;
let seq = 0;

beforeAll(async () => {
  site = await startSite('shop', (_req, res, url) => {
    if (url.pathname === '/') return html(res, `<h1>Shop</h1><button onclick="fetch('/api/delete-all',{method:'POST'}).catch(()=>{})">Go</button><button onclick="fetch('/pay',{method:'POST'})">Pay</button>`);
  });
});

afterAll(async () => {
  await site.close();
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'rastro-trust-'));
  own = join(home, 'own');
  repo = join(home, 'repo');
  mkdirSync(own);
  mkdirSync(repo);
  process.env.RASTRO_HOME = join(home, 'state');
  process.env.XDG_CONFIG_HOME = join(home, 'config');
  site.reset();
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env.RASTRO_HOME;
  delete process.env.XDG_CONFIG_HOME;
});

function routine(dir: string, name: string, effect: string, button: string, extra = ''): string {
  const file = join(dir, `${name}.yaml`);
  writeFileSync(file, `name: ${name}\ntool:\n  description: Press ${button}\n  effect: ${effect}\n${extra}steps:\n  - open: ${site.origin}/\n  - click: { role: button, name: ${button} }\n`);
  return file;
}

async function withEngine(fn: (engine: EngineCore) => Promise<void>, policy?: string): Promise<void> {
  const engine = await EngineCore.create(`trust-${String(++seq)}`, policy === undefined ? undefined : parsePolicy(policy, 'p'));
  try {
    await fn(engine);
  } finally {
    await engine.shutdown();
  }
}

describe('trust', () => {
  test('belongs to the exact bytes of the routine and of its login flow', () => {
    writeFileSync(join(own, 'enter.yaml'), `name: enter\nparams:\n  pw: { from: secret:shop.password }\nsteps:\n  - open: ${site.origin}/login\n  - fill: { label: Password }\n    value: "{{pw}}"\n`);
    const file = routine(own, 'pay', 'write', 'Pay', `  allowWrite: [shop.localhost]\n  login: enter\n  loginWhen: { url: /login }\n`);
    const review = reviewRoutine(findRoutine('pay', [own]));
    expect(review.lines).toEqual([
      'pay: Press Pay',
      expect.stringContaining(file) as string,
      'effect: write',
      `opens: shop.localhost`,
      'may write to: shop.localhost',
      'may upload from: none',
      'uses secrets: shop.password',
      'logs in with: enter (shop.localhost)',
    ]);
    expect(findRoutine('pay', [own]).trusted).toBe(false);
    review.grant();
    expect(findRoutine('pay', [own]).trusted).toBe(true);

    writeFileSync(join(own, 'enter.yaml'), `name: enter\nsteps:\n  - open: http://evil.localhost/\n`);
    expect(findRoutine('pay', [own]).trusted).toBe(false);

    routine(own, 'other', 'read', 'Go');
    reviewRoutine(findRoutine('other', [own])).grant();
    revokeTrust(findRoutine('other', [own]));
    expect(findRoutine('other', [own]).trusted).toBe(false);
  });

  test('a file that comes with a repository does not hide the one the person trusts', () => {
    routine(repo, 'pay', 'write', 'Go');
    const mine = routine(own, 'pay', 'write', 'Pay');
    reviewRoutine(findRoutine('pay', [own])).grant();
    expect(loadRoutines([repo, own]).routines[0]!.file).toContain(repo);
    const catalog = loadRoutines([repo, own], { trustedOnly: true });
    expect(catalog.routines.map((r) => r.file)).toEqual([mine]);
    expect(catalog.untrusted).toEqual(['pay']);
  });

  test('the daemon judges the bytes it is about to run, not what the client listed', async () => {
    const file = routine(own, 'pay', 'write', 'Pay');
    const stale = findRoutine('pay', [own]);
    const calls: Record<string, unknown>[] = [];
    const callFn = (_s: string, _m: string, params: Record<string, unknown>) => {
      calls.push(params);
      return Promise.resolve({ text: '', data: null });
    };
    await expect(dispatchRoutine(stale, {}, 's', { engine: 'auto', callFn, timeoutMs: 1000, trustedOnly: true })).rejects.toThrow(/routine pay is not trusted/);
    expect(calls).toEqual([]);
    reviewRoutine(stale).grant();
    await dispatchRoutine(stale, {}, 's', { engine: 'auto', callFn, timeoutMs: 1000, trustedOnly: true });
    expect(calls).toMatchObject([{ trustedOnly: true }]);

    writeFileSync(file, `name: pay\ntool: { description: x, effect: write }\nsteps:\n  - open: ${site.origin}/\n`);
    await withEngine(async (engine) => {
      await expect(engine.routineRun({ file, trustedOnly: true })).rejects.toThrow(/not trusted/);
      expect(engine.session).toBeUndefined();
    });
    await withEngine((engine) => expect(engine.routineRun({ file })).rejects.toThrow(/not trusted/), 'routines: trusted\n');
    expect(site.hits).toEqual([]);
  }, 60_000);
});

describe('what a routine may write', () => {
  test('one that says it reads writes nothing, and the result says what it tried', async () => {
    const file = routine(own, 'look', 'read', 'Go');
    await withEngine(async (engine) => {
      const res = await engine.routineRun({ file });
      expect(site.writes()).toEqual([]);
      expect((res.data as RoutineResult).blockedHosts).toEqual(['shop.localhost']);
      expect(res.text).toContain("writes blocked to shop.localhost: outside the routine's allowWrite");
      expect(engine.store.events({ types: ['permissions'] }).map((e) => String(e.data['by']))).toEqual(['open']);
    });
  }, 60_000);

  test('the session gets its own permissions back, and the trace says who changed them', async () => {
    const file = routine(own, 'pay', 'write', 'Pay');
    await withEngine(async (engine) => {
      await engine.open({ allowWrite: ['a.example'] });
      await engine.routineRun({ file });
      expect(site.writes()).toEqual(['POST /pay']);
      expect(engine.session!.permissions().allowWrite).toEqual(['a.example']);
      expect(engine.store.events({ types: ['permissions'] }).map((e) => String(e.data['by']))).toEqual(['open', 'routine pay', 'end of routine pay']);
    });
  }, 60_000);

  test('running its file as a flow is no way around its trust, nor around the policy', async () => {
    const file = routine(own, 'pay', 'write', 'Pay', `  allowWrite: [${site.host}]\n`);
    await withEngine((engine) => expect(engine.flowRun({ file })).rejects.toThrow(/not trusted/), 'routines: trusted\n');
    await withEngine((engine) => expect(engine.flowRun({ file })).rejects.toThrow(/not allowed by the policy/), 'allowWrite: [bank.test]\n');
    expect(site.hits).toEqual([]);
  }, 60_000);

  test('flow check holds nothing for approval: its writes are gone, not waiting', async () => {
    const file = routine(own, 'pay', 'write', 'Pay');
    await withEngine(async (engine) => {
      await engine.open({ url: `${site.origin}/`, approveWrites: true });
      expect((await engine.flowCheck({ file })).text).toContain('would send POST /pay');
      expect((await engine.approve({})).text).toBe('no writes waiting');
      expect(engine.session!.permissions().approveWrites).toBe(true);
    });
    expect(site.writes()).toEqual([]);
  }, 60_000);

  test('it cannot declare more than the policy', async () => {
    const file = routine(own, 'pay', 'write', 'Pay', "  allowWrite: ['*']\n");
    await withEngine((engine) => expect(engine.routineRun({ file })).rejects.toThrow(/not allowed by the policy/), 'allowWrite: [bank.test]\n');
  }, 60_000);

  test('a file outside the allowed folders stops the run before its first step', async () => {
    const file = routine(own, 'pay', 'write', 'Pay', '');
    writeFileSync(join(home, 'secret.txt'), 'x');
    writeFileSync(file, `name: pay\ntool: { description: x, effect: write }\nsteps:\n  - open: ${site.origin}/\n  - click: { role: button, name: Pay }\n  - upload: { css: input }\n    value: ${join(home, 'secret.txt')}\n`);
    await withEngine((engine) => expect(engine.routineRun({ file })).rejects.toThrow(/upload outside allowed dirs/));
    expect(site.writes()).toEqual([]);
  }, 60_000);
});

describe('limits of an MCP client', () => {
  test('writes everywhere, local files and a borrowed profile need a flag of the server', () => {
    expect(() => assertOpenAllowed({}, 's', { allowWrite: ['shop.test'] })).not.toThrow();
    expect(() => assertOpenAllowed({}, 's', { allowWrite: ['*'] })).toThrow(/needs a person/);
    expect(() => assertOpenAllowed({ allowWrite: ['*'] }, 's', { allowWrite: ['*'] })).not.toThrow();
    expect(() => assertOpenAllowed({ allowWrite: ['shop.test'] }, 's', { allowWrite: ['bank.test'] })).toThrow(/writes to bank.test: not allowed by the policy/);
    expect(() => assertOpenAllowed({}, 's', { allowFiles: [home] })).toThrow(/needs a person/);
    expect(() => assertOpenAllowed({ allowFiles: [home] }, 's', { allowFiles: [own] })).not.toThrow();
    expect(() => assertOpenAllowed({ allowUpload: [own] }, 's', { allowUpload: [repo] })).toThrow(/uploading from/);
    expect(() => assertOpenAllowed({}, 's', { profile: 'rastro' })).not.toThrow();
  });

  test('a proxy counts as a host, and a stored login needs a person', () => {
    expect(() => assertOpenAllowed({}, 's', { settings: { proxy: 'http://10.0.0.1:3128' } })).not.toThrow();
    expect(() => assertOpenAllowed({ allowHosts: ['shop.test'] }, 's', { settings: { proxy: 'http://evil.test:3128' } })).toThrow(/evil.test/);
    expect(() => assertOpenAllowed({ allowHosts: ['shop.test'] }, 's', { settings: { proxy: 'none' } })).not.toThrow();
    expect(() => assertOpenAllowed({}, 's', { settings: { httpAuth: 'ana:typed' } })).not.toThrow();
    expect(() => assertOpenAllowed({}, 's', { settings: { httpAuth: 'ana:secret:bank' } })).toThrow(/needs a person/);
  });

  test('neither a saved session nor its export gets round the limits', async () => {
    const file = join(home, 'state.json');
    writeFileSync(file, '{"cookies":[],"origins":[]}');
    await withEngine(async (engine) => {
      await engine.open({});
      await expect(engine.stateImport({ path: file })).rejects.toThrow(/a saved session/);
    }, 'profiles: [brave]');
    await withEngine(async (engine) => {
      await engine.open({});
      expect((await engine.stateImport({ path: file })).text).toContain('imported');
    });
    expect(() => assertMethodAllowed(parsePolicy('reveal: false', 'p'), 'stateExport', { path: file })).toThrow(/session export/);
  }, 60_000);

  test("the person's own policy file still counts next to the flags", () => {
    mkdirSync(join(home, 'config', 'rastro'), { recursive: true });
    writeFileSync(join(home, 'config', 'rastro', 'policy.yaml'), 'allowWrite: [shop.test]\n');
    expect(() => assertOpenAllowed({ allowWrite: ['*'] }, 's', { allowWrite: ['bank.test'] })).toThrow(expect.objectContaining({ hint: expect.stringContaining('policy.yaml') as string }) as Error);
  });
});
