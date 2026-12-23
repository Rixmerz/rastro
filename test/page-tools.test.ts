import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createEngine } from '../src/engine/engine.ts';
import { toReport } from '../src/export/report.ts';
import { startAgentSite, type AgentSite } from './fixtures/agent-site.ts';

type TestEngine = Awaited<ReturnType<typeof createEngine>>;

let home: string;
let site: AgentSite;
let engine: TestEngine;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'rastro-page-tools-'));
  process.env.RASTRO_HOME = home;
  site = await startAgentSite();
  engine = await createEngine('page-tools');
  await engine.open({ url: `${site.url}/tools` });
});

afterAll(async () => {
  await engine.shutdown();
  await site.close();
  rmSync(home, { recursive: true, force: true });
});

describe('tools a page declares (WebMCP)', () => {
  test('view lists them with their parameters, the page\'s words in «» on one line', async () => {
    const { text } = await engine.view({});
    expect(text).toContain('tools this page offers');
    expect(text).toContain('  add_to_cart(product: string, qty?: integer) «Adds a product to the cart ‹now› #99 ok»');
    expect(text).toContain('  price_of() «Price of a product» [says it only reads]');
  });

  test('a page with none adds nothing to view', async () => {
    const other = await createEngine('page-tools-none');
    try {
      await other.open({ url: `${site.url}/plain` });
      expect((await other.view({})).text).not.toContain('tools');
      expect((await other.pageTool({})).text).toBe('this page offers no tools');
    } finally {
      await other.shutdown();
    }
  });

  test('calling one is an action whose write is held like a click\'s', async () => {
    const result = await engine.pageTool({ name: 'add_to_cart', input: { product: 'lamp' } });
    expect(site.writes()).toEqual([]);
    expect(result.text).toMatch(/^#\d+ .*blocked/);
    expect(result.text).toContain('the tool failed: «could not add it»');
    expect((result.data as { ok?: boolean }).ok).toBe(false);
    expect((await engine.history({})).text).toContain('add_to_cart');
  });

  test('with the host allowed it goes through, and is counted', async () => {
    await engine.allow({ write: [new URL(site.url).hostname] });
    const result = await engine.pageTool({ name: 'add_to_cart', input: { product: 'lamp', qty: 2 } });
    expect(site.writes().map((w) => [w.path, w.body])).toEqual([['/cart', '{"product":"lamp","qty":2}']]);
    expect(result.text).toMatch(/1 req\b/);
    expect(result.text).toContain('the tool answered: «added lamp»');
  });

  test('a wrong name suggests the right one', async () => {
    await expect(engine.pageTool({ name: 'add_to_card' })).rejects.toThrow(/no tool "add_to_card", did you mean add_to_cart\?/);
    expect((await engine.history({})).text).not.toContain('add_to_card');
  });
});

describe('what a site offers agents to read', () => {
  test('its Markdown when it answers to Accept', async () => {
    await engine.goto({ url: `${site.url}/negotiated` });
    const { text } = await engine.read({ as: 'markdown' });
    expect(text).toContain('· markdown ·');
    expect(text).toContain('Short and to the point.');
  });

  test('its linked Markdown, which view mentions', async () => {
    await engine.goto({ url: `${site.url}/article` });
    expect((await engine.view({})).text).toContain('this page has a Markdown version');
    expect((await engine.read({ as: 'markdown' })).text).toContain('Linked version.');
  });

  test('the page itself when there is none, and says so', async () => {
    await engine.goto({ url: `${site.url}/plain` });
    const { text } = await engine.read({ as: 'markdown' });
    expect(text).toContain('the site has no Markdown of it');
    expect(text).toContain('Hello');
  });

  test('its llms.txt, with find', async () => {
    const { text } = await engine.read({ as: 'llms', find: 'Article' });
    expect(text).toContain('· llms.txt ·');
    expect(text).toContain('[Article](/article)');
  });
});

describe('report', () => {
  test('is one private file without scripts, written after the browser is gone too', async () => {
    const { files } = await engine.report({});
    expect(statSync(files![0]!).mode & 0o077).toBe(0);
    const html = readFileSync(files![0]!, 'utf8');
    expect(html).toContain("default-src 'none'");
    expect(html).toMatch(/not sent: POST \/cart/);
    expect(html).toMatch(/1 write sent to 127\.0\.0\.1/);
    expect(html).not.toMatch(/<script|<img|https?:\/\/[^"<]*\.(?:js|css)/);
    await engine.shutdown();
    engine = await createEngine('page-tools');
    expect((await engine.report({})).files).toHaveLength(1);
  });

  test('escapes what a page chose', () => {
    const summary = { requests: 0, failed: [], cookies: { added: 0, changed: 0, removed: 0 }, newElements: 0, consoleErrors: 0, dialogs: [], tabsOpened: [], downloads: [], blockedWrites: [], hiddenBackground: 0, hiddenUnattributed: 0 };
    const html = toReport({
      session: 's"><script>1</script>',
      startedAt: '',
      version: '0',
      actions: [{ id: 1, source: 'agent', kind: 'click', tabId: 't1', targetName: '<img src=x onerror=alert(1)>', secret: false, t0: 0, urlBefore: 'http://a.test/', summary }],
      requests: [],
      events: [],
    });
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});
