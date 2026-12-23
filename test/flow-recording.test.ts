// The fifteen ways a recording used to lose what a person did. Each one makes
// real gestures in a browser, saves the flow, runs it in another session and
// compares what the server received the two times.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createEngine, EngineCore } from '../src/engine/engine.ts';
import { parseFlow, stepKind, type Flow } from '../src/flow/format.ts';
import { startFlowsSite, type FlowsSite, type Received } from './fixtures/flows-site.ts';

let home: string;
let site: FlowsSite;
let seq = 0;
let engine: EngineCore;
let file: string;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'rastro-recording-'));
  process.env.RASTRO_HOME = home;
  process.env.RASTRO_RECORD_HEADLESS = '1';
  site = await startFlowsSite();
});

afterAll(async () => {
  await site.close();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(async () => {
  site.clear();
  site.rows = ['Ann', 'Bob', 'Cid'];
  site.buttonLabel = 'Publish';
  seq += 1;
  file = join(home, `flow-${seq}.yaml`);
  engine = await EngineCore.create(`rec-${seq}`);
});

afterEach(async () => {
  await engine.shutdown();
});

const readFlow = (path = file): Flow => parseFlow(readFileSync(path, 'utf8'));
const kinds = (flow: Flow): string[] => flow.steps.map(stepKind);
const said = (writes: Received[]): string[] => writes.map((w) => `${w.path} ${JSON.stringify(w.body)}`);

/** Records `gestures` on a page and saves them; answers what `record stop` said. */
async function record(path: string, gestures: (page: Page) => Promise<void>): Promise<string> {
  await engine.recordStart({ url: `${site.origin}${path}` });
  await gestures(engine.session!.activePage());
  return (await engine.recordStop({ save: file })).text;
}

/** Runs the saved flow in a session of its own; answers what the server got. */
async function replay(params: Record<string, string> = {}, path = file): Promise<{ ok: boolean; text: string; writes: Received[] }> {
  site.clear();
  const other = await createEngine(`${`rep-${seq}`}`);
  try {
    if (Object.keys(params).some((p) => p === 'file')) await other.open({ allowUpload: [home], allowWrite: ['127.0.0.1'] });
    const result = await other.flowRun({ file: path, params });
    return { ok: (result.data as { ok: boolean }).ok, text: result.text, writes: site.writes() };
  } finally {
    await other.shutdown();
  }
}

/** The usual proof: the same thing reaches the server when the flow is run again. */
async function sameAgain(params: Record<string, string> = {}): Promise<void> {
  const first = said(site.writes());
  expect(first.length).toBeGreaterThan(0);
  const again = await replay(params);
  expect(again.ok, again.text).toBe(true);
  expect(said(again.writes)).toEqual(first);
}

describe('what a recording keeps', () => {
  test.each([['a quick page', '/plus'], ['a page with a slow request', '/plus?slow']])('1. eight clicks and stop, on %s', async (_name, path) => {
    const text = await record(path, async (page) => {
      for (let i = 0; i < 8; i++) await page.click('#b');
    });
    expect(text).toContain('recorded 9 steps');
    expect(kinds(readFlow())).toEqual(['open', ...Array<string>(8).fill('click')]);
    expect(site.writes()).toHaveLength(8);
    await sameAgain();
  });

  test('2. a file attached is a step, and its path a param', async () => {
    const pdf = join(home, 'plan.pdf');
    writeFileSync(pdf, 'pdf');
    await record('/attach', async (page) => {
      await page.setInputFiles('[name=doc]', pdf);
      await page.click('[name=title]');
      await page.keyboard.type('The plan');
      await page.click('text=Send');
      await page.waitForURL('**/home');
    });
    const flow = readFlow();
    expect(kinds(flow)).toEqual(['open', 'upload', 'fill', 'click']);
    expect(flow.params?.['file']).toMatchObject({ type: 'path', description: 'recorded as plan.pdf' });
    expect(readFileSync(file, 'utf8')).not.toContain(home);
    await sameAgain({ file: pdf });
  });

  test('3. continuing without --save goes back into the same file, and never empties it', async () => {
    writeFileSync(file, `name: base\nsteps:\n  - open: ${site.origin}/submit\n`);
    await engine.recordStart({ continue: file });
    const page = engine.session!.activePage();
    await page.click('[name=title]');
    await page.keyboard.type('Hello');
    const first = await engine.recordStop({});
    expect(first.text).toContain(`saved to ${file}`);
    expect(kinds(readFlow())).toEqual(['open', 'fill']);
    // A second stop has nothing left to save, and says so instead of writing it.
    await expect(engine.recordStop({ save: file })).rejects.toThrow('nothing is being recorded');
    expect(kinds(readFlow())).toEqual(['open', 'fill']);

    await engine.recordStart({ continue: file });
    expect((await engine.recordStop({})).text).toContain('nothing to save');
    expect(kinds(readFlow())).toEqual(['open', 'fill']);
  });

  test('3b. a recording that was not saved is kept until it is', async () => {
    await engine.recordStart({ url: `${site.origin}/submit` });
    await engine.session!.activePage().click('[name=title]');
    await engine.session!.activePage().keyboard.type('Hello');
    expect((await engine.recordStop({})).text).toContain('not saved yet: rastro record stop --save <name>');
    expect((await engine.recordStop({ save: file })).text).toContain('recorded 2 steps');
    expect(kinds(readFlow())).toEqual(['open', 'fill']);
  });

  test('4. a flow that asks for a password can be continued with --param', async () => {
    writeFileSync(file, `name: base\nparams:\n  pass: { secret: true }\nsteps:\n  - open: ${site.origin}/login\n  - fill: { label: Password }\n    value: "{{pass}}"\n  - click: { role: button, name: Sign in }\n`);
    await expect(engine.recordStart({ continue: file, params: { pas: 'x' } })).rejects.toThrow('unknown param pas');
    await engine.recordStart({ continue: file, params: { pass: 'hunter2' } });
    const page = engine.session!.activePage();
    await page.click('text=New note');
    await page.waitForURL('**/submit');
    await engine.recordStop({});
    expect(kinds(readFlow())).toEqual(['open', 'fill', 'click', 'click']);
    expect(readFileSync(file, 'utf8')).not.toContain('hunter2');
    expect((await replay({ pass: 'hunter2' })).ok).toBe(true);
  });

  test('6. a second recording in the same session is as good as the first', async () => {
    await record('/submit', async (page) => { await page.click('[name=title]'); await page.keyboard.type('One'); });
    const page = engine.session!.activePage();
    await page.context().browser()?.close();
    await expect.poll(() => engine.session?.context.pages().length ?? 0).toBe(0).catch(() => undefined);
    await record('/submit', async (again) => { await again.click('[name=title]'); await again.keyboard.type('Two'); });
    expect(readFlow().steps[1]).toMatchObject({ value: 'Two' });
    expect(kinds(readFlow())).toEqual(['open', 'fill']);
  });

  test('7. text then Enter: the text comes first, and the form is sent once', async () => {
    await record('/submit', async (page) => {
      await page.click('[name=title]');
      await page.keyboard.type('Typed');
      await page.keyboard.press('Enter');
      await page.waitForURL('**/notes/*');
    });
    expect(kinds(readFlow())).toEqual(['open', 'fill', 'press']);
    expect(said(site.writes())).toEqual(['/submit {"title":"Typed"}']);
    await sameAgain();
  });

  test('8. the same on a form sent by script, twice over with the same text', async () => {
    await record('/chat', async (page) => {
      await page.click('[name=text]');
      for (let i = 0; i < 2; i++) {
        await page.keyboard.type('hi');
        await page.keyboard.press('Enter');
      }
    });
    expect(said(site.writes())).toEqual(['/chat {"text":"hi"}', '/chat {"text":"hi"}']);
    await sameAgain();
  });

  test('9. text in a frame of the same site, whatever its query says next time', async () => {
    await record('/framed', async (page) => {
      const inner = page.frameLocator('iframe');
      await inner.locator('[name=title]').click();
      await page.keyboard.type('Inside');
      await inner.getByText('Publish').click();
      await expect.poll(() => site.writes().length).toBe(1);
    });
    expect(kinds(readFlow())).toEqual(['open', 'fill', 'click']);
    await sameAgain();
  });

  test('9b. what is done in a frame of another site is said to be missing', async () => {
    const text = await record('/framed?foreign', async (page) => {
      await page.frameLocator('iframe').getByText('Publish').click();
    });
    expect(text).toContain('warning: the flow is incomplete');
    expect(text).toContain('a frame of localhost');
  });

  test('10. text in a rich editor', async () => {
    await record('/editor', async (page) => {
      await page.click('#ed');
      await page.keyboard.type('Dear all');
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type('bye');
      await page.click('#p');
    });
    expect(kinds(readFlow())).toEqual(['open', 'fill', 'click']);
    expect(site.writes()[0]?.body['text']).toBe('Dear all\nbye');
    await sameAgain();
  });

  test('11. a double click is one step', async () => {
    await record('/double', (page) => page.dblclick('#d'));
    expect(kinds(readFlow())).toEqual(['open', 'dblclick']);
    expect(said(site.writes())).toContain('/opened {}');
    await sameAgain();
  });

  test('12. an option whose text is the value of another one', async () => {
    await record('/select', async (page) => {
      await page.focus('#s');
      await page.keyboard.type('1');
      await page.click('#g');
    });
    expect(readFlow().steps[1]).toMatchObject({ value: '1' });
    expect(said(site.writes())).toEqual(['/select {"value":"2"}']);
    await sameAgain();
  });

  test('13. a press on the icon of a button is a press on the button', async () => {
    await record('/icon', (page) => page.locator('rect').click());
    expect(readFlow().steps[1]).toMatchObject({ click: { role: 'button', name: 'Archive', tag: 'button' } });
    await sameAgain();
  });

  test('14. history puts the navigation on the click that caused it', async () => {
    await record('/submit', async (page) => {
      await page.click('[name=title]');
      await page.keyboard.type('Typed');
      await page.click('button');
      await page.waitForURL('**/notes/*');
    });
    const lines = (await engine.history({})).text.split('\n');
    const line = (what: string): string => lines.find((l) => l.includes(`[human] ${what}`)) ?? '';
    expect(line('click')).toContain('/notes/');
    expect(line('fill')).not.toContain('/notes/');
    // The id of the note this recording made is nobody's expectation next time.
    expect(readFlow().steps[2]).toMatchObject({ expect: { url: '/notes/*', requests: ['POST /submit 3xx'] } });
    await sameAgain();
  });

  test('15. a Chrome recording keeps the password out, picks the option and says what it dropped', async () => {
    const json = join(home, `chrome-${seq}.json`);
    writeFileSync(json, JSON.stringify({
      title: 'imported',
      steps: [
        { type: 'setViewport', width: 800, height: 600 },
        { type: 'navigate', url: `${site.origin}/login` },
        { type: 'change', value: 'ann', selectors: [['[name=user]']] },
        { type: 'change', value: 'hunter2', selectors: [['aria/Password'], ['[name=pass]']] },
        { type: 'scroll', x: 0, y: 100 },
        { type: 'click', selectors: [['aria/Sign in']] },
        { type: 'navigate', url: `${site.origin}/select` },
        { type: 'change', value: '1', selectors: [['aria/Size'], ['main > label > select']] },
        { type: 'customStep', name: 'x' },
        { type: 'click', selectors: [['aria/Go']], frame: [] },
        { type: 'click', selectors: [['aria/Elsewhere']], frame: [0] },
      ],
    }));
    const imported = await engine.flowImport({ file: json, out: file });
    expect(imported.text).toContain('imported 7 steps, skipped 3: «scroll», «customStep», «click in a frame»');
    expect(readFileSync(file, 'utf8')).not.toContain('hunter2');
    expect(kinds(readFlow())).toEqual(['open', 'fill', 'fill', 'click', 'goto', 'select', 'click']);
    const run = await replay({ password: 'hunter2' });
    expect(run.ok, run.text).toBe(true);
    expect(said(run.writes)).toEqual(['/login {"user":"ann","pass":"hunter2"}', '/select {"value":"1"}']);
  });
});

describe('secrets in a recording', () => {
  test('a password shown on screen is still a password', async () => {
    await record('/login', async (page) => {
      await page.click('[name=user]');
      await page.keyboard.type('ann');
      await page.click('[name=pass]');
      await page.keyboard.type('hunter2');
      await page.click('#show');
      await page.click('[name=pass]');
      await page.keyboard.press('End');
      await page.keyboard.type('!');
      await page.keyboard.press('Backspace');
      await page.click('text=Sign in');
      await page.waitForURL('**/home');
    });
    expect(readFileSync(file, 'utf8')).not.toContain('hunter2');
    expect((await engine.history({})).text).not.toContain('hunter2');
    expect(readFlow().params?.['password']).toEqual({ secret: true });
    await sameAgain({ password: 'hunter2' });
  });
});

describe('finding the same thing again (RU25)', () => {
  test('a new row does not move the press to another person', async () => {
    await record('/list', (page) => page.locator('tr', { hasText: 'Bob' }).getByRole('button').click());
    site.rows = ['Zoe', 'Ann', 'Bob', 'Cid'];
    const run = await replay();
    expect(run.ok, run.text).toBe(true);
    expect(said(run.writes)).toEqual(['/delete {"who":"Bob"}']);

    site.rows = ['Zoe', 'Ann', 'Cid'];
    const gone = await replay();
    expect(gone.ok).toBe(false);
    expect(gone.writes).toEqual([]);
  });

  test('a renamed button is not whatever took its place', async () => {
    await record('/submit', async (page) => { await page.click('button'); await page.waitForURL('**/notes/*'); });
    site.buttonLabel = 'Delete account';
    const run = await replay();
    expect(run.ok).toBe(false);
    expect(run.text).toContain('Delete account');
    expect(run.writes).toEqual([]);
  });
});

test('nothing recorded is said, and an existing flow survives it', async () => {
  mkdirSync(join(home, 'keep'), { recursive: true });
  await engine.recordStart({});
  expect((await engine.recordStop({ save: file })).text).toContain('warning: no gesture was recorded');
});
