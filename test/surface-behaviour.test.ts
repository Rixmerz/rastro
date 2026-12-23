// What the agent is told: names, values, rows, walls, questions, files and
// errors. Every case here once gave a wrong or an empty answer.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { EngineCore } from '../src/engine/engine.ts';
import { detectBlocked } from '../src/engine/blocked.ts';
import { NAMES, startSurfaceServer, WALLS, type SurfaceServer } from './fixtures/surface-pages.ts';

let home: string;
let server: SurfaceServer;
let e: EngineCore;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'rastro-behaviour-'));
  process.env.RASTRO_HOME = home;
  server = await startSurfaceServer();
  e = await EngineCore.create('behaviour');
  await e.open({ timeoutMs: 6000, quietMs: 400 });
}, 60_000);

afterAll(async () => {
  await e.close();
  await server.close();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  server.reset();
});

const at = (path: string): Promise<{ text: string }> => e.goto({ url: `${server.origin}${path}` });
const view = async (params: Record<string, unknown> = {}): Promise<string> => (await e.view(params)).text;
async function ref(role: string, name: string, nth = 0): Promise<string> {
  const text = await view({ find: name });
  const found = [...text.matchAll(/\[(\S+)\] (\S+) «([^»]*)»/g)].filter((m) => m[2] === role && m[3] === name);
  if (!found[nth]) throw new Error(`no ${role} «${name}» in:\n${text}`);
  return found[nth][1]!;
}
const click = async (role: string, name: string, more: Record<string, unknown> = {}): Promise<string> => (await e.act({ kind: 'click', ref: await ref(role, name), ...more })).text;
const logged = (entry: string): Promise<void> => expect.poll(() => server.log(), { timeout: 5000 }).toContain(entry);
/** The message and the hint, as the CLI prints them. */
const failure = (run: Promise<unknown>): Promise<string> =>
  run.then(
    (r) => {
      throw new Error(`expected a failure, got ${JSON.stringify(r)}`);
    },
    // Without the number of the action and what it did, told in effects.test.ts.
    (err: Error & { hint?: string }) => `${err.message.replace(/^#\d+ ✗ /, '').replace(/ · no effects(?= ·|$)/, '')} | ${err.hint ?? ''}`,
  );

describe('view', () => {
  test('a table says which button belongs to which row, and finds by the row', async () => {
    await at('/table');
    const text = await view({ find: 'Customer 7' });
    expect(text).toMatch(/«1047 Customer 7 \$49\.00»: \[(\S+)\] button «Edit» · \[\S+\] button «Archive»/);
    await e.act({ kind: 'click', ref: /\[(\S+)\] button «Edit»/.exec(text)![1]! });
    await logged('edit 1047');
  });

  test('a row that can be pressed has a ref of its own, apart from its button', async () => {
    await at('/rows');
    const text = await view();
    const row = /\[(\S+)\] row «1041 Luis Paz»: \[(\S+)\] button «Delete»/.exec(text)!;
    expect(row, text).not.toBeNull();
    await e.act({ kind: 'click', ref: row[1]! });
    await logged('open 1');
    expect(server.log()).not.toContain('del 1');
  });

  test('shows what is pressed without being a button, and what the page left without a name', async () => {
    await at('/cards');
    const text = await view();
    expect(text).toMatch(/row «Mug»: \[\S+\] clickable «Add to cart»/);
    expect(text).toMatch(/summary «Cancellation terms»/);
    expect(text).toMatch(/checkbox «Send me news»/);
    expect(text).toMatch(/\[x\d+\] editor «»/);
    expect(text).toContain('button «» looks like «.icon.del»');
    expect(text).toContain('button «Remove all»');
    expect(text).toContain('link «Leave»');
    expect(text).toContain('tab «Summary» (selected)');
    expect(text).toContain('button «Bold» (pressed)');

    await e.act({ kind: 'click', ref: await ref('clickable', 'Add to cart', 1) });
    await logged('add cap');
    await click('summary', 'Cancellation terms');
    await logged('toggle true');
    expect(await view({ find: 'Cancellation' })).toContain('(expanded)');
    const editor = /\[(x\d+)\] editor/.exec(await view())![1]!;
    expect((await e.act({ kind: 'fill', ref: editor, value: 'Hello all' })).text).toContain('= «Hello all»');
    await logged('typed Hello all');
  });

  test('a ref of ours fails when its element is gone, instead of pressing another', async () => {
    await at('/calendar');
    const next = /\[(x\d+)\] clickable «›»/.exec(await view())![1]!;
    await at('/cards');
    expect(await failure(e.act({ kind: 'click', ref: next }))).toBe(`ref ${next} not found | run rastro view`);
  });

  test('the arrow of a calendar is not its title', async () => {
    await at('/calendar');
    await e.act({ kind: 'click', text: '›' });
    await e.act({ kind: 'click', text: '15' });
    await logged('booked 4 15');
  });

  test('fields show their value and why they are invalid; a password never', async () => {
    await at('/invalid');
    expect(await view()).toContain('textbox «Email» =«nope» (invalid: «That is not an email»)');
    await at('/report');
    expect(await view()).toMatch(/textbox .*=«•••»/);
    expect(JSON.stringify(await e.view({}))).not.toContain('hunter2hunter2');
    expect(JSON.stringify(e.store.getSnapshot(e.store.lastAction()!.snapshotAfter!))).not.toContain('hunter2hunter2');
  });

  test('a long form keeps its main button in sight, and the rest is reached by pages', async () => {
    await at('/many');
    const text = await view();
    expect(text).toContain('button «Save changes»');
    expect(text).toMatch(/\+24 more \(24 textboxes; rastro view --region main/);
    expect(await view({ region: 'navigation' })).toContain('1-40 of 90 (next: --from 41');
    expect(await view({ region: 'nav', from: 81 })).toMatch(/«Item 80».*«Item 89»/);
    expect(await failure(e.view({ region: 'aside' }))).toMatch(/no region «aside» .* \| it has: nav, main/);
  });

  test('says when what was looked for is text and not a control', async () => {
    await at('/late');
    expect(await view({ find: 'Late nowhere' })).toContain('(no control matches «Late nowhere»)');
    await at('/keys');
    expect(await view({ find: 'Slide 1' })).toContain("the page's text does: rastro read --find");
  });

  test('detail gives the whole name', async () => {
    await at('/');
    const long = 'A name that goes on '.repeat(8).trim();
    await e.eval({ expr: `document.querySelector('main').innerHTML = '<button>${long}</button>'` });
    const id = /\[(\S+)\] button/.exec(await view())![1]!;
    expect((await e.detail({ ref: id })).text).toContain(`«${long}»`);
  });
});

describe('names that are in the children', () => {
  test.each(NAMES.map(([html, shown], n) => ({ n, html, shown })))('$html', async ({ n, shown }) => {
    await at(`/names?n=${String(n)}`);
    expect(await view()).toContain(shown);
  });
});

test('a PDF is not an empty page: read says where the file is', async () => {
  await at('/doc.pdf');
  const { text } = await e.read({});
  expect(text).toMatch(/PDF/);
  const path = /(\/\S+\.pdf)(?=[\s»]|$)/m.exec(text.replaceAll(server.origin, ''))?.[1];
  expect(readFileSync(path!, 'utf8').startsWith('%PDF-1.4'), text).toBe(true);
});

test('read keeps empty cells, images, frames and shadow roots, and says what it cannot read', async () => {
  await at('/report');
  const { text, data } = await e.read({});
  expect(text).toContain('Clinic | Jan | Feb | Mar\n');
  expect(text).toContain('North | — | 340 | 410');
  expect(text).toContain('[image: 4 of 5 stars]');
  expect(text).toMatch(/\[frame: Contract\]\n+Clause 7: thirty days notice\n+\[end of frame\]/);
  expect(text).toContain('Total due: $99');
  expect(text).not.toContain('Never shown');
  expect(text).not.toContain('hunter2');
  expect(text.split('\n')[0]).toContain('not read: canvas Sales chart');
  expect(data).toMatchObject({ notRead: ['canvas Sales chart'] });
});

describe('walls', () => {
  test.each(WALLS)('$name', async ({ path, expected }) => {
    const res = await at(path);
    if (expected === undefined) expect(res.text).not.toContain('blocked');
    else expect(res.text).toContain(`blocked: ${expected}`);
  });

  test('without the header, the Cloudflare page has nothing to go by', async () => {
    await at('/w/cf');
    expect(await detectBlocked(e.session!.activePage())).toBeUndefined();
  });
});

describe('questions', () => {
  test('a confirm is dismissed and told; accept answers the next action only', async () => {
    await at('/dialogs');
    expect(await click('button', 'Delete account')).toContain('confirm «Delete the account forever?» dismissed · to say yes: rastro dialog accept, then repeat');
    await logged('delete false');
    await e.dialog({ answer: 'accept' });
    expect(await click('button', 'Delete account')).toContain('confirm «Delete the account forever?» accepted');
    await logged('delete true');
    expect(e.store.lastAction()!.dialog).toEqual({ action: 'accept' });
    server.reset();
    expect(await click('button', 'Delete account')).toContain('dismissed');
  });

  test('a prompt can be answered with a text', async () => {
    await at('/dialogs');
    expect(await click('button', 'Rename', { dialog: 'accept', dialogText: 'Luis' })).toContain('prompt «New name?» answered «Luis»');
    await logged('name Luis');
    await click('button', 'Rename');
    // A page gets null for it, which the log writes as nothing.
    await logged('name ');
  });

  test('an alert has nothing to answer', async () => {
    await at('/dialogs');
    const text = await click('button', 'Notify');
    expect(text).toContain('alert «Saved»');
    expect(text).not.toContain('rastro dialog');
    await logged('alerted');
  });

  test('a draft survives a link and a goto, until told otherwise', async () => {
    await at('/draft');
    await e.act({ kind: 'fill', ref: await ref('textbox', 'Text'), value: 'my draft' });
    expect(await click('link', 'Leave')).toContain('leave-page warning dismissed: still on the page');
    expect(await failure(at('/form'))).toMatch(/^the page asked before leaving, and nobody said yes: still on it \| .*rastro dialog accept/);
    expect(await view()).toContain('=«my draft»');
    await e.dialog({ answer: 'accept' });
    expect((await at('/form')).text).toContain('→ /form');
  });
});

describe('downloads', () => {
  /** What was said of a download by its end: a line that came before says
   * `downloading`, and the news follows. */
  const finished = async (text: string): Promise<string> => {
    if (/download «/.test(text)) return text;
    expect(text).toMatch(/downloading «[^»]+» \(rastro wait --download\)/);
    await e.wait({ download: true });
    return text + String(e.takeNotice());
  };

  test('two of the same name are two files, and neither counts as a failure', async () => {
    await at('/files');
    const first = await finished(await click('link', 'January'));
    const second = await finished(await click('link', 'February'));
    expect(first).toMatch(/download «\/.*\/invoice\.txt» 18 B/);
    expect(second).toMatch(/download «\/.*\/invoice \(2\)\.txt» 19 B/);
    expect(first + second).not.toContain('failed');
    expect(readFileSync(/«(\/[^»]*)»/.exec(first)![1]!, 'utf8')).toBe('invoice of january');
    expect(readFileSync(/«(\/[^»]*)»/.exec(second)![1]!, 'utf8')).toBe('invoice of february');
  });

  test('a slow one is announced when it ends, as part of what started it', async () => {
    await at('/files');
    expect(await click('link', 'Full copy')).toContain('downloading «big.bin» (rastro wait --download)');
    const id = e.store.lastAction()!.id;
    const { text } = await e.wait({ download: true });
    const news = e.takeNotice();
    expect(text).toContain('download finished');
    expect(news).toMatch(new RegExp(`from #${String(id)}: download «/.*/big\\.bin» 2\\.9 KB\\n`));
    expect((await e.effects({ action: id })).text).toMatch(/dl {3}«\/.*big\.bin»/);
  });

  test('one that starts after its click still belongs to it', async () => {
    await at('/files');
    await click('link', 'Late copy');
    const id = e.store.lastAction()!.id;
    await e.wait({ download: true });
    expect(e.takeNotice()).toMatch(new RegExp(`from #${String(id)}: download «/.*/big[^»]*\\.bin» 2\\.9 KB`));
  });

  test('going to an address that downloads is not an error', async () => {
    await at('/files');
    const text = await finished((await at('/file/invoice.txt?m=direct')).text);
    expect(text).toContain('the address is a file, not a page');
    const path = /download «(\/[^»]*)»/.exec(text)![1]!;
    expect(basename(path)).toMatch(/^invoice/);
    expect(existsSync(path)).toBe(true);
  });
});

test('a sign-in window that closes itself leaves the agent where it came from', async () => {
  await at('/signin');
  const before = e.session!.activeTabId;
  await click('button', 'Continue with ID');
  await expect.poll(() => e.session!.allTabs().length, { timeout: 5000 }).toBe(2);
  const tab = e.session!.allTabs().at(-1)!.id;
  await e.tabs({ select: tab });
  const clicked = await click('button', 'Authorize');
  await expect.poll(() => e.session!.activeTabId, { timeout: 5000 }).toBe(before);
  // Told by the click, or by the next command when the window took its time.
  const read = (await e.read({})).text;
  expect(clicked + e.takeNotice()).toContain(`tab ${tab} closed, back on ${before}`);
  expect(read).toContain('Signed in');
}, 60_000);

describe('errors in one line, with the way out', () => {
  test('covered, disabled, wrong kind of field, wrong format', async () => {
    await at('/errors');
    const pay = await ref('button', 'Pay');
    expect(await failure(e.act({ kind: 'click', ref: pay }))).toBe(`${pay} is covered by «<div#veil>» | close what covers it (rastro view), or try rastro press ${pay} Enter`);
    expect(e.store.lastAction()!.error).not.toContain('\n');
    await e.act({ kind: 'press', ref: pay, value: 'Enter' });
    await logged('under');

    await at('/form');
    const say = async (role: string, name: string, value: string): Promise<string> => {
      const id = await ref(role, name);
      return (await failure(e.act({ kind: 'fill', ref: id, value }))).replaceAll(id, 'REF');
    };
    expect(await say('combobox', 'Country', 'Chile')).toBe('REF is a dropdown | rastro select REF <option>: «Choose», «Argentina», «Chile»');
    expect(await say('textbox', 'Day', '15/04/2027')).toBe('REF does not take «15/04/2027» | dates take YYYY-MM-DD, like 2027-04-15');
    expect(await say('textbox', 'Hour', '5pm')).toContain('times take HH:MM');
    expect(await say('checkbox', 'I accept', 'yes')).toContain('REF is a checkbox | rastro check REF');
    expect(await say('textbox', 'Read only', 'x')).toContain('REF is read-only');
    expect(await say('textbox', 'Off', 'x')).toContain('REF is disabled');
    const country = await ref('combobox', 'Country');
    expect(await failure(e.act({ kind: 'select', ref: country, value: 'Peru' }))).toContain('no option «Peru»');
    expect(await failure(e.act({ kind: 'select', ref: country, values: ['Chile', 'Argentina'] }))).toContain('takes one option (got 2)');
  }, 60_000);

  test('missing and spare parameters', async () => {
    await at('/form');
    const name = await ref('textbox', 'Name');
    expect(await failure(e.act({ kind: 'fill', ref: name }))).toBe(`fill needs a value | to empty the field: rastro clear ${name}`);
    expect(await failure(e.act({ kind: 'click' }))).toContain('click needs a target');
    expect(await failure(e.act({ kind: 'click', text: 'Nothing like it' }))).toContain('nothing on the page says «Nothing like it»');
    expect(await failure(e.act({ kind: 'scroll', value: 'sideways' }))).toContain('scroll does not understand «sideways»');
    expect(await failure(e.act({ kind: 'press', value: 'Entr' }))).toContain('unknown key «Entr»');
    await at('/table');
    expect(await failure(e.act({ kind: 'click', text: 'Edit' }))).toContain('elements say «Edit»');
  });

  test('a navigation that fails says why, and history keeps where it was going', async () => {
    const dead = 'http://127.0.0.1:9/x';
    expect(await failure(e.goto({ url: dead }))).toMatch(/^[^\n]*(?:connection refused|ERR_UNSAFE_PORT)[^\n]*127\.0\.0\.1:9/);
    expect((await e.history({ limit: 1 })).text).toContain(dead);
  });
});

describe('forms and steps', () => {
  test('a field that fails stops the form: nothing is sent, and it says how far it got', async () => {
    await at('/form');
    const [name, country, send] = [await ref('textbox', 'Name'), await ref('combobox', 'Country'), await ref('button', 'Send order')];
    const why = await failure(e.fillForm({ fields: [{ ref: name, value: 'Ana' }, { ref: country, value: 'Peru' }], submit: send }));
    expect(why).toContain(`no option «Peru» in ${country}`);
    expect(why).toContain(`filled in before it: ${name}; not submitted`);
    expect(server.log().some((l) => l.startsWith('order'))).toBe(false);
  });

  test('a value the page changed is told, and one that stays is not', async () => {
    await at('/form');
    const [name, amount] = [await ref('textbox', 'Name'), await ref('textbox', 'Amount')];
    const { text } = await e.fillForm({ fields: [{ ref: name, value: 'Ana' }, { ref: amount, value: '1.250,50' }] });
    expect(text).toMatch(new RegExp(`^#\\d+-#\\d+ · 2 fields set · ${amount} field now holds «125050», not «1\\.250,50»$`));
  });

  test('a password is never repeated, but a cut one is told', async () => {
    await at('/form');
    const res = await e.act({ kind: 'fill', ref: await ref('textbox', 'Password'), value: 'open-sesame-123' });
    expect(res.text).toContain('the field kept 8 of 15 characters');
    expect(JSON.stringify([res, await e.view({}), await e.history({ limit: 3 })])).not.toContain('open-ses');
  });

  test('steps stop at the first thing nobody expected', async () => {
    await at('/dialogs');
    const [del, note] = [await ref('button', 'Delete account'), await ref('button', 'Notify')];
    const steps = [{ do: 'act', kind: 'click', ref: del }, { do: 'act', kind: 'click', ref: note }];
    const res = await e.steps({ steps });
    expect(res.text.split('\n').at(-1)).toBe('stopped after 1 of 2 steps: a question was dismissed');
    expect(server.log()).not.toContain('alerted');
    expect((await e.steps({ steps, keepGoing: true })).data).toMatchObject({ ran: 2 });
    const failed = await e.steps({ steps: [{ do: 'act', kind: 'click', ref: 'e9999' }, { do: 'read' }] });
    expect(failed.data).toMatchObject({ ok: false, ran: 0 });
    expect(failed.text).toMatch(/step 1 failed: #\d+ ✗ ref e9999 not found .*\(run rastro view\)/);
  });
});

test('wait: gone, address, element, and an error when it never comes', async () => {
  await at('/late');
  const go = await ref('button', 'Go on');
  expect((await e.wait({ ref: go })).text).toContain(`${go} is ready`);
  await at('/late');
  expect((await e.wait({ gone: 'Loading data' })).text).toContain('is gone');
  expect((await e.wait({ url: '/late/*' })).text).toContain('/late/done');
  expect(await failure(e.wait({ text: 'Never', timeoutMs: 200 }))).toContain('«Never» did not appear in 0.2s');
  expect(await failure(e.wait({ text: 'a', gone: 'b' }))).toContain('one thing to wait for (got 2)');
});

test('small truths: attributes are not nodes, an inline picture is not a request', async () => {
  await at('/attrs');
  await click('button', 'Mark');
  const id = e.store.lastAction()!.id;
  expect((await e.effects({ action: id })).text).toMatch(/^dom {2}~\d+ attrs$/m);
  expect((await e.trace({ action: id })).text).toMatch(/page {5}~\d+ attrs/);
  expect(await click('button', 'Picture')).not.toMatch(/\d req/);
});

test('a site with basic authentication, and one that asks where we are', async () => {
  const { text } = await e.open({ url: `${server.origin}/private`, settings: { httpAuth: 'ann:open-sesame' } });
  expect(text).not.toContain('open-sesame');
  expect((await e.read({})).text).toContain('Code K-77');
  await e.open({ url: `${server.origin}/geo`, settings: { geolocation: '-12.05,-77.04' } });
  await click('button', 'Near me');
  await logged('at -12.05 -77.04');
  expect(await failure(e.open({ settings: { geolocation: 'Lima' } }))).toContain('bad geolocation "Lima"');
});

test('while a person records, the question is left to them and their answer is learned', async () => {
  await at('/dialogs');
  const session = e.session!;
  session.personAnswers = true;
  try {
    const page = session.activePage();
    const client = await page.context().newCDPSession(page);
    await client.send('Page.enable');
    // Someone at the window takes a moment to read and answer.
    client.once('Page.javascriptDialogOpening', () => setTimeout(() => void client.send('Page.handleJavaScriptDialog', { accept: true, promptText: 'Eva' }), 700));
    expect(await click('button', 'Rename')).toContain('prompt «New name?» answered «Eva»');
    await logged('name Eva');
    expect(e.store.lastAction()!.dialog).toEqual({ action: 'accept', text: 'Eva' });
  } finally {
    session.personAnswers = false;
  }
});
