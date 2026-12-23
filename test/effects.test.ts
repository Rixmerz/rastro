// What an action's line says: everything that happened, and what could not be
// seen. `no effects` is a claim each of these cases could make falsely.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { EngineCore } from '../src/engine/engine.ts';
import type { MinimalView } from '../src/perception/view.ts';
import { startEnginePages, type EnginePages } from './fixtures/engine-pages.ts';

let home: string;
let pages: EnginePages;
let engine: EngineCore;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'rastro-effects-'));
  process.env.RASTRO_HOME = home;
  pages = await startEnginePages();
  engine = await EngineCore.create('effects');
  await engine.open({ url: `${pages.origin}/blank`, allowWrite: ['127.0.0.1'] });
});

afterAll(async () => {
  await engine.shutdown();
  await pages.close();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  pages.hits.length = 0;
  engine.takeNotice();
});

async function ref(name: string): Promise<string> {
  const view = (await engine.view({ find: name })).data as MinimalView;
  const item = view.regions.flatMap((r) => r.items).find((i) => i.name.includes(name));
  if (!item) throw new Error(`no "${name}" on the page`);
  return item.ref;
}

async function on(path: string): Promise<void> {
  await engine.goto({ url: `${pages.origin}${path}` });
}

async function click(name: string): Promise<string> {
  return (await engine.act({ ref: await ref(name), kind: 'click' })).text;
}

async function until(what: string, check: () => boolean): Promise<void> {
  const end = Date.now() + 8000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`never happened: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const lastId = (): number => engine.store.lastAction()!.id;

describe('the page changed (EF2, EF8)', () => {
  test('a button that does nothing has no effects', async () => {
    await on('/nothing');
    expect(await click('Nothing')).toMatch(/^#\d+ · no effects$/);
  });

  test('an error shown by the page is said', async () => {
    await on('/declined');
    expect(await click('Pay')).toContain('says «Error: the card was declined»');
    expect((await engine.effects({ action: lastId() })).text).toContain('says «Error: the card was declined»');
  });

  test('a deleted row is said to be gone', async () => {
    await on('/rows');
    expect(await click('Delete milk')).toMatch(/gone «Buy milk»/);
  });

  test('a few new elements are named, with their refs', async () => {
    await on('/undo');
    const text = await click('Archive');
    expect(text).toMatch(/new: \[\w+\] button «Undo»/);
    const undo = /new: \[(\w+)\]/.exec(text)![1]!;
    expect((await engine.act({ ref: undo, kind: 'click' })).text).toContain('no effects');
  });

  test('a control that changed state is said', async () => {
    await on('/toggle');
    expect(await click('Accept')).toMatch(/checkbox «Accept» checked/);
  });

  test('a change nobody can see is still not "no effects"', async () => {
    await on('/silent');
    expect(await click('Mark')).toMatch(/· page changed \(1 attribute or text\)$/);
  });

  test('storage and fragment changes are said', async () => {
    await on('/storage');
    expect(await click('Save')).toContain('storage +cart');
    await on('/hash');
    expect(await click('Details')).toMatch(/^#\d+ → #details/);
  });
});

describe('requests (EF3, EF4, FI2)', () => {
  test('what arrives late belongs to the action that caused it, and the next one says so', async () => {
    await on('/autosave');
    await click('Edit');
    const edit = lastId();
    await until('the autosave', () => engine.store.requests({}).some((r) => r.url.endsWith('/draft') && r.status !== undefined));
    const seen = await ref('Edit'); // looking at the page is enough to be told
    expect(engine.takeNotice()).toBe(`late from #${String(edit)}: POST /api/ok/draft 200\n`);
    await engine.act({ ref: seen, kind: 'hover' });
    expect((await engine.effects({ action: edit })).text).toContain('POST /api/ok/draft 200');
    expect(engine.store.getAction(edit)!.summary!.writes).toHaveLength(1);
  });

  test('a click that times out still says which write left', async () => {
    await on('/stuck-order');
    const order = await ref('Place order');
    engine.setCall({ signal: new AbortController().signal, timeoutMs: 800 });
    try {
      await expect(engine.act({ ref: order, kind: 'click' })).rejects.toThrow(
        /^#\d+ ✗ timed out after .* · 1 write sent: POST \/api\/hang\/order \(no answer yet\).* · do not retry before checking$/s,
      );
    } finally {
      engine.setCall(undefined);
    }
    expect(pages.hits.filter((h) => h.path === '/api/hang/order')).toHaveLength(1);
    expect((await engine.history({ limit: 1 })).text).toContain('1 write sent: POST /api/hang/order (no answer yet)');
  });

  test('a click that fails before doing anything says that too', async () => {
    await on('/covered');
    engine.setCall({ signal: new AbortController().signal, timeoutMs: 300 });
    try {
      await expect(engine.act({ ref: await ref('Hidden'), kind: 'click' })).rejects.toThrow(/✗ .* · no effects$/s);
    } finally {
      engine.setCall(undefined);
    }
    expect(pages.hits.some((h) => h.path === '/api/ok/never')).toBe(false);
  });

  test('a write sent by a worker is said, traced and does not hold later actions', async () => {
    await on('/worker');
    const text = await click('Work');
    expect(text).toContain('1 write sent from another frame or worker (127.0.0.1:');
    expect(text).not.toContain('window cut');
    expect(pages.hits.some((h) => h.path === '/api/ok/from-worker' && h.method === 'POST')).toBe(true);
    const rec = engine.store.requests({}).find((r) => r.url.endsWith('/from-worker'))!;
    expect(rec.origin).toBe('worker');
    expect((await engine.request({ id: rec.id, body: true })).text).toContain('body not available: sent by a worker');
  });
});

describe('the trace (EF5, EF6, EF7, EF9, EF10, EF11)', () => {
  test('two origins do not share a storage diff', async () => {
    await on('/storage');
    await click('Save');
    const text = (await engine.goto({ url: `${pages.other}/storage` })).text;
    expect(text).not.toContain('storage +');
    expect(engine.store.events({ actionId: lastId(), types: ['storage_diff'] })).toHaveLength(0);
  });

  test('pushState is in the trace', async () => {
    await on('/push');
    expect(await click('Order')).toContain('→ /orders/42');
    expect((await engine.trace({ action: lastId(), type: ['navigation'] })).text).toMatch(/→ .*\/orders\/42 \(main, same document\)/);
  });

  test('the traffic can be searched by text, address, method and status', async () => {
    await on('/price');
    await click('Load');
    await click('Fail');
    const found = (await engine.trace({ find: '19,90' })).text;
    expect(found).toMatch(/^r\d+ GET \S+\/api\/price 200 · #\d+ · answer «.*19,90.*»$/m);
    expect((await engine.trace({ find: 'café' })).text).toContain('/api/price');
    expect((await engine.trace({ status: '404', url: 'api*miss' })).text).toMatch(/^r\d+ GET \S+\/api\/missing 404/m);
    // A masked value cannot be confirmed by looking for it.
    expect((await engine.trace({ find: 'tok-very-secret' })).text).toContain('no matching request');
    await expect(engine.trace({ status: 'broken' })).rejects.toThrow('cannot read the status');
  });

  test('the body of an error the page never read is kept', async () => {
    await on('/nostore');
    await click('Submit');
    const rec = engine.store.requests({}).findLast((r) => r.url.endsWith('/api/nostore'))!;
    expect((await engine.request({ id: rec.id, body: true })).text).toContain('the stock service is down');
  });

  test('replay says what the server answered, and is one more request', async () => {
    await on('/price');
    await click('Load');
    const source = engine.store.requests({}).findLast((r) => r.url.endsWith('/api/price'))!;
    for (const [path, said] of [['/api/echo', 'api/echo → 500'], ['/api/redirect', 'api/redirect → 307 · redirect to /api/ok/elsewhere not followed']] as const) {
      const id = engine.store.nextRequestId();
      engine.store.upsertRequest({ ...source, id, cdpId: id, method: 'POST', postData: 'again', url: `${pages.origin}${path}` });
      const text = (await engine.replay({ id, yes: true })).text;
      expect(text).toContain(said);
      expect(text).not.toContain('no effects');
      const mine = engine.store.requests({ actionId: lastId() });
      expect(mine).toHaveLength(1);
      expect(mine[0]!.method).toBe('POST');
    }
    expect(pages.hits.filter((h) => h.body === 'again').map((h) => h.path)).toEqual(['/api/echo', '/api/redirect']);
  });

  test('the HAR has versions, a page for each cited action, and nothing negative', async () => {
    const { data } = await engine.export({ format: 'har', bodies: true });
    const { log } = JSON.parse(readFileSync((data as { file: string }).file, 'utf8')) as {
      log: { pages: { id: string }[]; entries: { pageref?: string; time: number; timings: Record<string, number>; response: { status: number; httpVersion: string } }[] };
    };
    const ids = new Set(log.pages.map((p) => p.id));
    expect(log.entries.length).toBeGreaterThan(5);
    for (const e of log.entries) {
      if (e.pageref !== undefined) expect(ids).toContain(e.pageref);
      expect(Math.min(e.time, ...Object.values(e.timings))).toBeGreaterThanOrEqual(0);
    }
    expect(log.entries.some((e) => e.response.httpVersion === 'HTTP/1.1')).toBe(true);
    expect(JSON.stringify(log)).not.toContain('tok-very-secret');
  });
});
