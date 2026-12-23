// What each `act` kind does to the page. The engine resolves the target and
// owns the pipeline around it (window, trace, summary); this module presses.

import { statSync } from 'node:fs';
import { basename } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { z } from 'zod';
import { ACT_KINDS, type ActKind } from '../core/act-kinds.ts';
import { cancelled } from './deadline.ts';
import { RastroError, type LocatorBundle } from '../core/types.ts';
import { quote } from '../format/text.ts';
import { parseSecretRef } from '../security/vault.ts';
import { captureBundle } from '../perception/locators.ts';
import { blockerOf, wasPerformed } from './action-error.ts';
import { pageShows } from './wait.ts';

export const DialogParams = {
  dialog: z.enum(['accept', 'dismiss']).optional(),
  dialogText: z.string().optional(),
};

export const ActParamsSchema = z.object({
  ref: z.string().optional(),
  /** Exact visible text of the target, when it has no ref or shares one. */
  text: z.string().min(1).optional(),
  kind: z.enum(ACT_KINDS),
  value: z.string().optional(),
  /** Several options of a multiple select, or several files. */
  values: z.array(z.string()).min(1).optional(),
  /** Where a drag ends: a ref, or the exact text of something there. */
  to: z.string().optional(),
  /** Scroll until this text is on the page. */
  until: z.string().min(1).optional(),
  button: z.enum(['left', 'right', 'middle']).optional(),
  modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).optional(),
  secret: z.boolean().optional(),
  /** `secret:<name>`: what to type comes from the keyring, and the agent never sees it. */
  from: z.string().optional(),
  ...DialogParams,
});
export type ActParams = z.infer<typeof ActParamsSchema>;

/** The entry `from` names. A plain text there would be a password in the clear. */
export function storedEntry(from: string): string {
  const entry = parseSecretRef(from);
  if (entry === null) throw new RastroError('`from` takes secret:<name>', 'rastro secret list says which there are');
  return entry;
}

/** `fill e6 secret:<name>`, the short way to say `from`: the name is a reference
 * wherever it is typed, never the text a password field gets. */
export function withStored(p: ActParams): ActParams {
  if ((p.kind !== 'fill' && p.kind !== 'type') || p.value === undefined || p.from !== undefined || parseSecretRef(p.value) === null) return p;
  const { value, ...rest } = p;
  return { ...rest, from: value };
}

const NEEDS_VALUE: Partial<Record<ActKind, string>> = {
  fill: 'a value',
  type: 'a text',
  press: 'a key',
  select: 'an option',
  upload: 'a file',
};

/** What the schema cannot say: which parameter goes with which kind. Silence
 * is the one wrong answer: `fill` without a value used to empty the field. */
export function checkActParams(p: ActParams): void {
  const fail = (what: string, hint?: string): never => {
    throw new RastroError(`${p.kind} ${what}`, hint);
  };
  if (p.ref !== undefined && p.text !== undefined) fail('takes a ref or a text, not both');
  if (p.ref === undefined && p.text === undefined && p.kind !== 'press' && p.kind !== 'scroll') fail('needs a target', 'a ref from rastro view, or the exact text on it');
  const value = NEEDS_VALUE[p.kind];
  if (p.from !== undefined) {
    if (p.kind !== 'fill' && p.kind !== 'type') fail('takes no stored secret', 'fill and type do');
    if (p.value !== undefined || p.values !== undefined) fail('takes a value or `from`, not both');
    storedEntry(p.from);
    return;
  }
  if (value !== undefined && p.value === undefined && p.values === undefined) {
    fail(`needs ${value}`, p.kind === 'fill' ? `to empty the field: rastro clear ${p.ref ?? '<ref>'}` : undefined);
  }
  if (p.values !== undefined && p.kind !== 'select' && p.kind !== 'upload') fail(`takes one value (got ${String(p.values.length)})`);
  if (p.values !== undefined && p.value !== undefined) fail('takes `value` or `values`, not both');
  if (value === undefined && p.value !== undefined && p.kind !== 'scroll') fail('takes no value');
  if (p.kind === 'drag' ? p.to === undefined : p.to !== undefined) fail(p.kind === 'drag' ? 'needs a place to drop it' : 'has no drop target', 'rastro drag <ref> <target ref>');
  if (p.until !== undefined && p.kind !== 'scroll') fail('has no `until`', 'that is for scroll; to wait for a text: rastro wait <text>');
  if ((p.button !== undefined || p.modifiers !== undefined) && p.kind !== 'click' && p.kind !== 'dblclick') fail('takes no mouse button or modifiers');
  if (p.kind === 'scroll' && p.value !== undefined) parseScroll(p.value);
}

// --- fields ----------------------------------------------------------------

export interface Field {
  tag: string;
  /** `type` of an input; '' for anything else. */
  type: string;
  role: string;
  editable: boolean;
  readOnly: boolean;
  disabled: boolean;
  multiple: boolean;
  options: { value: string; label: string }[];
}

/** Runs in the page. A label stands for its control, as it does for a click. */
function fieldInPage(node: Element): Field {
  const el = node instanceof HTMLLabelElement && node.control ? node.control : node;
  const input = el as HTMLInputElement;
  return {
    tag: el.localName,
    type: el instanceof HTMLInputElement ? el.type : '',
    role: el.getAttribute('role') ?? '',
    editable: (el as HTMLElement).isContentEditable || el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !/^(?:button|submit|reset|image|checkbox|radio|file|hidden)$/.test(el.type)),
    readOnly: input.readOnly === true,
    disabled: input.disabled === true || el.getAttribute('aria-disabled') === 'true',
    multiple: input.multiple === true,
    options: el instanceof HTMLSelectElement ? Array.from(el.options, (o) => ({ value: o.value, label: o.label.trim() })) : [],
  };
}

export function describeField(locator: Locator, timeout = 5000): Promise<Field> {
  return locator.evaluate(fieldInPage, undefined, { timeout });
}

function listOptions(field: Field): string {
  const labels = field.options.map((o) => o.label || o.value).filter((l) => l !== '');
  const shown = labels.slice(0, 12).map((l) => quote(l, 40)).join(', ');
  return labels.length > 12 ? `${shown} and ${String(labels.length - 12)} more` : shown || '(none)';
}

const DATE_FORMATS: Record<string, { ok: RegExp; say: string }> = {
  date: { ok: /^\d{4,6}-\d{2}-\d{2}$/, say: 'dates take YYYY-MM-DD, like 2027-04-15' },
  time: { ok: /^\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/, say: 'times take HH:MM in 24 hours, like 17:30' },
  'datetime-local': { ok: /^\d{4,6}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/, say: 'takes YYYY-MM-DDTHH:MM, like 2027-04-15T17:30' },
  month: { ok: /^\d{4,6}-\d{2}$/, say: 'months take YYYY-MM, like 2027-04' },
  week: { ok: /^\d{4,6}-W\d{2}$/, say: 'weeks take YYYY-Www, like 2027-W15' },
  color: { ok: /^#[0-9a-f]{6}$/i, say: 'colours take #rrggbb, like #ff8800' },
  number: { ok: /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?$/i, say: 'takes a plain number with a dot, like 1250.50' },
  range: { ok: /^-?\d+(?:\.\d+)?$/, say: 'takes a plain number, like 40' },
};

/** Refuses at once, naming the right command, what would otherwise wait for the
 * whole timeout and fail with a message about HTML elements. */
function assertFillable(field: Field, who: string, ref: string, value: string): void {
  if (field.tag === 'select') throw new RastroError(`${who} is a dropdown`, `rastro select ${ref} <option>: ${listOptions(field)}`);
  if (field.type === 'checkbox' || field.type === 'radio') throw new RastroError(`${who} is a ${field.type}`, `rastro check ${ref}${field.type === 'checkbox' ? ` or rastro uncheck ${ref}` : ''}`);
  if (field.type === 'file') throw new RastroError(`${who} is a file field`, `rastro upload ${ref} <file>`);
  if (field.disabled) throw new RastroError(`${who} is disabled`, 'something else has to be filled in or accepted first: rastro view, rastro read');
  if (field.readOnly) throw new RastroError(`${who} is read-only`, `click it and choose in what opens: rastro click ${ref}`);
  if (!field.editable) throw new RastroError(`${who} is not a text field`, `rastro click ${ref}, then rastro view for what opens`);
  const format = DATE_FORMATS[field.type];
  if (format && value !== '' && !format.ok.test(value.trim())) throw new RastroError(`${who} does not take ${quote(value, 40)}`, format.say);
}

async function selectOptions(locator: Locator, values: string[], who: string, ref: string, timeout: number): Promise<void> {
  const field = await describeField(locator, timeout);
  if (field.tag !== 'select') {
    throw new RastroError(`${who} is not a native dropdown`, `rastro click ${ref}, then rastro click --text <option>`);
  }
  if (field.disabled) throw new RastroError(`${who} is disabled`, 'something else has to be chosen or accepted first');
  if (values.length > 1 && !field.multiple) throw new RastroError(`${who} takes one option (got ${String(values.length)})`, `one of: ${listOptions(field)}`);
  // Playwright waits the whole timeout for an option that will never appear and
  // then only says that it timed out: check first, and say what there is. The
  // visible text wins, since that is what an agent has read.
  const chosen = values.map((v) => {
    const byLabel = field.options.findIndex((o) => o.label === v.trim());
    const index = byLabel !== -1 ? byLabel : field.options.findIndex((o) => o.value === v);
    if (index === -1) throw new RastroError(`no option ${quote(v)} in ${who}`, `available: ${listOptions(field)}`);
    return { index };
  });
  await locator.selectOption(chosen, { timeout });
}

// --- waiting less for what will not come -------------------------------------

/** How long to insist before looking at why it does not work. */
const PROBE_MS = 4000;

/** How long, and the signal that stops it when the client goes away. */
interface Limits {
  timeout: number;
  signal?: AbortSignal;
}

/**
 * Runs `press` for a while and, if something is plainly in the way, gives up
 * then: a layer that has been covering the button for four seconds is not an
 * animation. Never repeats an action that may have gone through.
 */
async function insist(press: (limits: Limits) => Promise<unknown>, { timeout, signal }: Limits): Promise<void> {
  const probe = Math.min(PROBE_MS, timeout);
  const within = (ms: number): Limits => ({ timeout: ms, ...(signal === undefined ? {} : { signal }) });
  try {
    await press(within(probe));
  } catch (err) {
    if (probe >= timeout || !/Timeout \d+ms exceeded/.test(err instanceof Error ? err.message : '')) throw err;
    if (blockerOf(err) !== undefined || wasPerformed(err)) throw err;
    await press(within(timeout - probe));
  }
}

/** The label to press for a box that cannot be pressed itself (hidden, or
 * drawn over by its own label). */
async function pressLabel(locator: Locator, timeout: number): Promise<boolean> {
  const handle = await locator.evaluateHandle((node: Element) => (node instanceof HTMLLabelElement ? node : ((node as HTMLInputElement).labels?.[0] ?? null)));
  try {
    const label = handle.asElement();
    if (label === null) return false;
    await label.click({ timeout });
    return true;
  } finally {
    await handle.dispose();
  }
}

const isChecked = (locator: Locator): Promise<boolean | undefined> =>
  locator.evaluate((node: Element) => {
    const el = node instanceof HTMLLabelElement && node.control ? node.control : node;
    if (el instanceof HTMLInputElement) return el.checked;
    const aria = el.getAttribute('aria-checked');
    return aria === null ? undefined : aria === 'true';
  });

async function setChecked(locator: Locator, want: boolean, who: string, ref: string, timeout: number): Promise<void> {
  const field = await describeField(locator, timeout);
  const box = field.type === 'checkbox' || field.type === 'radio' || /^(?:checkbox|radio|switch|menuitemcheckbox|menuitemradio|option|treeitem)$/.test(field.role);
  if (!box) throw new RastroError(`${who} is not a checkbox`, `rastro click ${ref}`);
  if (field.disabled) throw new RastroError(`${who} is disabled`, 'something else has to be filled in or accepted first');
  if (field.type === 'radio' && !want) throw new RastroError(`${who} is a radio button: it cannot be unchecked`, 'check another one of its group');
  if ((await isChecked(locator)) === want) return;
  try {
    await locator.setChecked(want, { timeout: Math.min(1500, timeout) });
  } catch (err) {
    if ((await isChecked(locator)) === want) return;
    if (!(await pressLabel(locator, timeout))) throw err;
    if ((await isChecked(locator)) !== want) throw new RastroError(`${who} stays ${want ? 'unchecked' : 'checked'} after pressing its label`, 'rastro read may say why');
  }
}

// --- scroll ------------------------------------------------------------------

const DIRECTIONS = ['up', 'down', 'left', 'right', 'top', 'bottom'] as const;
type ScrollStep = { to: (typeof DIRECTIONS)[number] } | { percent: number };

export function parseScroll(value: string): ScrollStep {
  const v = value.trim().toLowerCase();
  if ((DIRECTIONS as readonly string[]).includes(v)) return { to: v as (typeof DIRECTIONS)[number] };
  const percent = /^(\d{1,3}(?:\.\d+)?)%$/.exec(v)?.[1];
  if (percent !== undefined && Number(percent) <= 100) return { percent: Number(percent) };
  throw new RastroError(`scroll does not understand ${quote(value, 30)}`, 'up, down, left, right, top, bottom, or a place like 50%');
}

interface ScrollOutcome {
  what: 'page' | 'panel';
  moved: number;
  at: number;
  max: number;
  view: number;
}

/** Runs in the page. `el` is null for «whatever scrolls here». */
function scrollInPage(el: Element | null, step: { to?: string; percent?: number }): ScrollOutcome | null {
  const across = step.to === 'left' || step.to === 'right';
  const root = document.scrollingElement ?? document.documentElement;
  const room = (n: Element): number => (across ? n.scrollWidth - n.clientWidth : n.scrollHeight - n.clientHeight);
  const scrolls = (n: Element): boolean => {
    if (room(n) <= 1) return false;
    if (n === root) return true;
    const style = getComputedStyle(n);
    return /auto|scroll|overlay/.test(across ? style.overflowX : style.overflowY);
  };
  let target: Element | null = null;
  // The panel the element is in (or is), then the biggest one inside it.
  for (let n: Element | null = el; n !== null && target === null; n = n.parentElement ?? ((n.getRootNode() as ShadowRoot).host ?? null)) {
    if (n !== root && n !== document.body && scrolls(n)) target = n;
  }
  if (target === null) {
    const inside = Array.from((el ?? document).querySelectorAll('*'))
      .filter((n) => n !== root && scrolls(n) && n.clientHeight > 0)
      .sort((a, b) => b.clientHeight * b.clientWidth - a.clientHeight * a.clientWidth);
    target = el !== null && inside[0] ? inside[0] : scrolls(root) ? root : (inside[0] ?? null);
  }
  if (target === null) return null;
  const view = across ? target.clientWidth : target.clientHeight;
  const max = room(target);
  const before = across ? target.scrollLeft : target.scrollTop;
  const page = Math.max(40, Math.round(view * 0.9));
  const next =
    step.percent !== undefined ? (max * step.percent) / 100
    : step.to === 'top' ? 0
    : step.to === 'bottom' ? max
    : step.to === 'up' || step.to === 'left' ? before - page
    : before + page;
  target.scrollTo({ [across ? 'left' : 'top']: next, behavior: 'instant' });
  const at = across ? target.scrollLeft : target.scrollTop;
  return { what: target === root ? 'page' : 'panel', moved: Math.round(at - before), at: Math.round(at), max: Math.round(max), view: Math.round(view) };
}

function sayScroll(out: ScrollOutcome, step: ScrollStep): string {
  const place = out.max === 0 ? '' : ` (${String(Math.round((out.at / out.max) * 100))}% of ${String(out.max)}px)`;
  if (out.moved !== 0) return `${out.what} moved ${String(Math.abs(out.moved))}px${place}`;
  const end = 'percent' in step ? 'there already' : /^(?:down|bottom|right)$/.test(step.to) ? 'already at the end' : 'already at the start';
  return `did not move: ${out.what} ${end}${place}`;
}

const SCROLL_UNTIL_MS = 40_000;

async function scroll(page: Page, locator: Locator | undefined, params: ActParams, { timeout, signal }: Limits): Promise<string> {
  if (params.value === undefined && params.until === undefined && locator !== undefined) {
    const before = await locator.evaluate((el: Element) => el.getBoundingClientRect().top);
    await locator.scrollIntoViewIfNeeded({ timeout });
    const after = await locator.evaluate((el: Element) => el.getBoundingClientRect().top);
    return Math.abs(after - before) < 1 ? 'it was in view already: nothing moved' : 'now in view';
  }
  const step = parseScroll(params.value ?? 'down');
  const once = (): Promise<ScrollOutcome | null> =>
    locator ? locator.evaluate(scrollInPage, step, { timeout }) : page.evaluate(([fn, s]) => (new Function(`return (${fn})`)() as typeof scrollInPage)(null, s), [scrollInPage.toString(), step] as const);

  if (params.until === undefined) {
    const out = await once();
    if (out === null) throw new RastroError('nothing scrolls here', locator ? 'scroll the page itself: rastro scroll down' : 'everything there is fits on the screen');
    return sayScroll(out, step);
  }

  // Each turn makes progress, so this is not the session's time for a page that
  // does not answer: a list of thousands takes its while.
  const budget = Math.max(timeout, SCROLL_UNTIL_MS);
  const deadline = Date.now() + budget;
  let turns = 0;
  let stuck = 0;
  for (;;) {
    if (signal?.aborted) throw cancelled();
    if (await pageShows(page, params.until)) {
      await page.getByText(params.until).filter({ visible: true }).first().scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => undefined);
      return `${quote(params.until)} is there after ${String(turns)} ${turns === 1 ? 'screen' : 'screens'}`;
    }
    if (Date.now() >= deadline) throw new RastroError(`scrolled ${String(turns)} screens in ${String(Math.round(budget / 1000))}s without finding ${quote(params.until)}`, 'go on with the same command, or jump: rastro scroll 50%');
    const out = await once();
    if (out === null) throw new RastroError(`nothing scrolls here, and ${quote(params.until)} is not on the page`);
    turns += 1;
    // At the end, a feed needs time to bring more: insist a little, then say so.
    if (out.moved === 0) {
      stuck += 1;
      if (stuck > 12) throw new RastroError(`${quote(params.until)} is not there: reached the end of the ${out.what} after ${String(turns - stuck)} screens`);
      await page.waitForTimeout(150);
    } else {
      stuck = 0;
      await page.waitForTimeout(30);
    }
  }
}

// --- upload --------------------------------------------------------------------

/** How long a button may take to open the file chooser. */
const CHOOSER_MS = 3000;

async function upload(page: Page, locator: Locator, files: string[], who: string, limits: Limits): Promise<void> {
  const { timeout } = limits;
  for (const file of files) {
    let isFile = false;
    try {
      isFile = statSync(file).isFile();
    } catch {
      // reported below, like a directory.
    }
    if (!isFile) throw new RastroError(`no such file: ${file}`);
  }
  const several = (): never => {
    throw new RastroError(`${who} takes one file (got ${String(files.length)})`, 'upload them one by one, if the page allows it');
  };
  const field = await describeField(locator, timeout);
  if (field.type === 'file') {
    if (files.length > 1 && !field.multiple) several();
    await locator.setInputFiles(files, { timeout });
    return;
  }
  const chooserOpened = page.waitForEvent('filechooser', { timeout: CHOOSER_MS + timeout }).catch(() => null);
  await insist((t) => locator.click(t), limits);
  const chooser = await Promise.race([chooserOpened, new Promise<null>((r) => setTimeout(() => r(null), CHOOSER_MS))]);
  if (chooser === null) throw new RastroError(`${who} is not a file field and pressing it opened no file chooser`, 'rastro view --find file, or upload to the field itself');
  if (files.length > 1 && !chooser.isMultiple()) several();
  await chooser.setFiles(files, { timeout });
}

// --- the kinds -------------------------------------------------------------------

export interface PerformInput {
  page: Page;
  params: ActParams;
  locator: Locator | undefined;
  /** Resolves another ref on the same page, for the end of a drag. */
  resolve: (ref: string) => Promise<Locator>;
  assertUploadAllowed: (path: string) => void;
  secret: boolean;
  /** Types a stored secret instead of a value, once it has checked where. */
  enter?: (kind: 'fill' | 'type', limits: Limits) => Promise<void>;
  timeout: number;
  signal?: AbortSignal;
}

export interface Performed {
  /** Said after the effects, as is. */
  note?: string;
  /** Read once the page has settled: what the field holds, whether it moved. */
  after?: () => Promise<string | undefined>;
  /** Where a drag ended, to repeat it. */
  to?: LocatorBundle;
}

/** How the target is called in a message, as the agent named it. */
export function targetLabel(params: Pick<ActParams, 'ref' | 'text'>): string {
  return params.ref ?? `--text ${JSON.stringify(params.text ?? '')}`;
}

export async function performAct(input: PerformInput): Promise<Performed> {
  const { page, params, timeout } = input;
  const limits: Limits = { timeout, ...(input.signal === undefined ? {} : { signal: input.signal }) };
  const locator = input.locator as Locator;
  const ref = targetLabel(params);
  const values = params.values ?? (params.value === undefined ? [] : [params.value]);
  const first = values[0] ?? '';

  switch (params.kind) {
    case 'click':
    case 'dblclick': {
      const options = { ...(params.button ? { button: params.button } : {}), ...(params.modifiers ? { modifiers: params.modifiers } : {}) };
      const plain = params.kind === 'click' && Object.keys(options).length === 0;
      let chooser = false;
      const opened = (): void => {
        chooser = true;
      };
      page.on('filechooser', opened);
      const after = (): Promise<string | undefined> => {
        page.off('filechooser', opened);
        return Promise.resolve(chooser ? `it opens a file chooser: rastro upload ${ref} <file>` : undefined);
      };
      try {
        await insist((t) => (params.kind === 'click' ? locator.click({ ...options, ...t }) : locator.dblclick({ ...options, ...t })), limits);
      } catch (err) {
        const field = plain && /covered|hidden|offscreen/.test(blockerOf(err) ?? '') ? await describeField(locator).catch(() => undefined) : undefined;
        if (!(field && (field.type === 'checkbox' || field.type === 'radio') && (await pressLabel(locator, 2000)))) {
          page.off('filechooser', opened);
          throw err;
        }
      }
      return { after };
    }
    case 'fill':
    case 'clear': {
      const value = params.kind === 'clear' ? '' : first;
      assertFillable(await describeField(locator, timeout), ref, ref, value);
      if (input.enter) await input.enter('fill', limits);
      else await insist((t) => locator.fill(value, t), limits);
      return { after: () => echo(locator, value, input.secret) };
    }
    case 'type':
      // A field focused by code has its caret at the start: typing goes on
      // after what it holds, unless somebody is already writing in it.
      await locator.evaluate((el) => {
        if (el === el.ownerDocument.activeElement || !('value' in el)) return;
        const field = el as HTMLInputElement;
        field.focus();
        try {
          field.setSelectionRange(field.value.length, field.value.length);
        } catch {
          // Number, email and date fields have no caret to move.
        }
      }, undefined, { timeout });
      if (input.enter) await input.enter('type', limits);
      else await insist((t) => locator.pressSequentially(first, t), limits);
      return { after: () => echo(locator, undefined, input.secret, first) };
    case 'press':
      if (input.locator === undefined) await page.keyboard.press(first);
      else await insist((t) => locator.press(first, t), limits);
      return {};
    case 'select':
      await selectOptions(locator, values, ref, ref, timeout);
      return { after: () => echo(locator, undefined, input.secret) };
    case 'check':
    case 'uncheck': {
      const want = params.kind === 'check';
      await setChecked(locator, want, ref, ref, timeout);
      return {
        after: async () => ((await isChecked(locator).catch(() => want)) === want ? undefined : `${ref} is ${want ? 'unchecked' : 'checked'} again: the page undid it`),
      };
    }
    case 'hover':
      await insist((t) => locator.hover(t), limits);
      return {};
    case 'scroll':
      return { note: await scroll(page, input.locator, params, limits) };
    case 'upload':
      for (const file of values) input.assertUploadAllowed(file);
      await upload(page, locator, values, ref, limits);
      return { note: `attached ${values.map((f) => quote(basename(f), 60)).join(', ')}` };
    case 'drag': {
      const target = /^(?:(?:f\d+)?e|x)\d+$/.test(params.to!) ? await input.resolve(params.to!) : await locateByText(page, params.to!, 'drag');
      const to = await captureBundle(target).catch(() => undefined);
      const where = (): Promise<string> =>
        locator.evaluate((el: Element) => {
          const box = el.getBoundingClientRect();
          return `${String(Math.round(box.x + scrollX))},${String(Math.round(box.y + scrollY))}`;
        }, undefined, { timeout: 1000 }).catch(() => '');
      const before = await where();
      await insist((t) => locator.dragTo(target, t), limits);
      return { ...(to ? { to } : {}), after: async () => ((await where()) === before ? `${ref} did not move` : 'moved') };
    }
  }
}

/** What the field holds after the page had its say, against what was typed. */
async function echo(locator: Locator, wanted: string | undefined, secret: boolean, typed?: string): Promise<string | undefined> {
  const now = await locator
    .evaluate((node: Element) => {
      const el = node instanceof HTMLLabelElement && node.control ? node.control : node;
      if (el instanceof HTMLSelectElement) return Array.from(el.selectedOptions, (o) => o.label.trim()).join(', ');
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return el.value;
      return (el as HTMLElement).isContentEditable ? (el as HTMLElement).innerText.trim() : null;
    }, undefined, { timeout: 1000 })
    .catch(() => null);
  if (now === null) return undefined;
  if (secret) {
    const length = (wanted ?? typed ?? '').length;
    const kept = wanted === undefined ? now.length >= length : now.length === length;
    return kept ? undefined : `the field kept ${String(now.length)} of ${String(length)} characters`;
  }
  const same = wanted === undefined || now === wanted || now.replace(/\s+/g, ' ').trim() === wanted.replace(/\s+/g, ' ').trim();
  return same ? `= ${quote(now, 60)}` : `field now holds ${quote(now, 60)}, not ${quote(wanted, 60)}`;
}

// --- targets by text -----------------------------------------------------------------

/** Finds the one visible element that says `text`. More than one is an error:
 * pressing the first of three «Edit» edits somebody else's record. */
export async function locateByText(page: Page, text: string, kind: ActKind): Promise<Locator> {
  const field = /^(?:fill|clear|type|select|check|uncheck|upload)$/.test(kind);
  const button = (scope: ReturnType<Page['mainFrame']>): Locator =>
    scope.getByRole('button', { name: text, exact: true }).or(scope.getByRole('link', { name: text, exact: true }));
  const label = (scope: ReturnType<Page['mainFrame']>): Locator => scope.getByLabel(text, { exact: true }).or(scope.getByPlaceholder(text, { exact: true }));
  const attempts: ((scope: ReturnType<Page['mainFrame']>) => Locator)[] = [
    ...(field ? [label] : []),
    (s) => s.getByText(text, { exact: true }),
    button,
    ...(field ? [] : [label]),
    (s) => s.getByTitle(text, { exact: true }).or(s.getByAltText(text, { exact: true })),
    (s) => s.getByText(text),
  ];
  for (const attempt of attempts) {
    for (const frame of page.frames()) {
      const found = attempt(frame).filter({ visible: true });
      const count = await found.count().catch(() => 0);
      if (count === 0) continue;
      if (count === 1) return found;
      // A heading and a button that say the same: the one that can be pressed.
      const pressable = await found.evaluateAll((els) =>
        els.map((el, i) => (el.closest('a[href],button,input,select,textarea,summary,label,[role]') !== null || getComputedStyle(el).cursor === 'pointer' ? i : -1)).filter((i) => i !== -1),
      );
      if (pressable.length === 1) return found.nth(pressable[0]!);
      throw new RastroError(`${String(count)} elements say ${quote(text)}`, `use a ref: rastro view --find ${JSON.stringify(text)}`);
    }
  }
  throw new RastroError(`nothing on the page says ${quote(text)}`, 'rastro view, or rastro scroll --until to look further down');
}
