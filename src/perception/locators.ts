// In-page locator bundle capture and resolution: turns a live Playwright
// Locator into the durable `LocatorBundle` stored with an action, and turns a
// stored bundle back into a fresh Locator (used for flow replay and as the
// fallback when a ref no longer resolves).

import type { Frame, Locator, Page } from 'playwright-core';
import type { AriaNode, LocatorBundle } from '../core/types.ts';
import { RastroError } from '../core/types.ts';
import { quote } from '../format/text.ts';
import { describeElement, frameAddress } from './describe-element.ts';
import { MAX_NAME, nameOf } from './view.ts';

type Locatable = Page | Frame;

/** Captures a durable bundle for `locator`. `node` supplies role/name from the
 * accessibility snapshot the caller already has; everything else comes from
 * a single in-page evaluation. */
export async function captureBundle(locator: Locator, node?: AriaNode): Promise<LocatorBundle> {
  const bundle: LocatorBundle = await locator.evaluate(describeElement);
  // `generic` is no role to look an element up by, and its name is only text.
  const name = node === undefined ? '' : nameOf(node);
  if (node?.role && node.role !== 'generic') {
    bundle.role = node.role;
    if (name !== '' && name.length < MAX_NAME) bundle.name = name;
  }

  const handle = await locator.elementHandle();
  const frame = await handle?.ownerFrame();
  if (frame && frame !== frame.page().mainFrame()) bundle.frame = frameAddress(frame.url());
  await handle?.dispose();

  return bundle;
}

interface ElementFacts {
  /** Everything the element can be called. */
  names: string[];
  /** Text of the element and of everything around it, innermost first. */
  around: string[];
  /** One of several alike in a list: its position proves nothing. */
  repeated: boolean;
}

/** Runs in the page. */
function factsInPage(el: Element): ElementFacts {
  const squash = (t: string | null | undefined): string => (t ?? '').replace(/\s+/g, ' ').trim();
  const labels = 'labels' in el ? Array.from((el as HTMLInputElement).labels ?? []) : [];
  const labelTexts = labels.map((l) => {
    const copy = l.cloneNode(true) as Element;
    copy.querySelectorAll('select, textarea, script, style').forEach((n) => n.remove());
    return copy.textContent;
  });
  const by = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).map((id) => (id ? document.getElementById(id)?.textContent : null)).join(' ');
  const names = [
    el.tagName === 'SELECT' ? null : el.textContent,
    el.getAttribute('aria-label'), by, ...labels.map((l) => l.textContent), ...labelTexts,
    el.getAttribute('title'), el.getAttribute('alt'), el.getAttribute('placeholder'),
    /^(?:submit|button|reset)$/.test((el as HTMLInputElement).type) ? (el as HTMLInputElement).value : null,
    el.querySelector('img')?.getAttribute('alt'), el.querySelector('svg title')?.textContent,
  ].map(squash).filter((t) => t !== '');

  const around: string[] = [];
  for (let node: Element | null = el; node && node !== document.body; node = node.parentElement) around.push(squash((node as HTMLElement).innerText ?? node.textContent).slice(0, 120));

  const called = (n: Element): string => squash(n.getAttribute('aria-label') || n.textContent || (n as HTMLInputElement).value);
  const mine = called(el);
  const twins = Array.from(document.querySelectorAll(el.tagName)).filter((o) => o !== el && called(o) === mine);
  let top = el;
  while (twins.length > 0 && top.parentElement && !twins.some((t) => top.parentElement!.contains(t))) top = top.parentElement;
  const repeated = twins.length > 0 && Array.from(top.parentElement?.children ?? []).some((s) => s !== top && s.tagName === top.tagName && twins.some((t) => s.contains(t)));
  return { names, around, repeated };
}

/** Without digits: a counter in the text ("Alerts (3)") is not a change of element. */
const plain = (text: string): string => text.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();

const NAMED_ROLES = ['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'menuitem', 'option', 'tab'] as const;

/** Scopes a bundle can live in: its frame, or the page. Several frames can share an address (`about:srcdoc`). */
function scopesOf(page: Page, b: LocatorBundle): Locatable[] {
  if (b.frame === undefined) return [page];
  const wanted = frameAddress(b.frame);
  const frames = page.frames().filter((f) => f !== page.mainFrame() && frameAddress(f.url()) === wanted);
  if (frames.length === 0) throw new RastroError(`the frame ${wanted} is not on the page`, 'run rastro view');
  return frames;
}

/** The candidates on the recorded row, if the bundle names one. */
async function onRow(found: Locator, row: string): Promise<Locator[]> {
  const all = await found.all();
  const facts = await Promise.all(all.map((l) => l.evaluate(factsInPage)));
  const exact = all.filter((_, i) => facts[i]!.around.includes(row));
  if (exact.length > 0) return exact;
  // The same row with another count or date in it, if only one can be it.
  const alike = all.filter((_, i) => facts[i]!.around.some((t) => plain(t) === plain(row)));
  return alike.length === 1 ? alike : [];
}

async function resolveIn(scope: Locatable, b: LocatorBundle): Promise<Locator> {
  const identity = b.name ?? b.label ?? b.text ?? b.placeholder;
  // A role alone describes nothing: it counts only when it is all there is.
  const roleAlone = b.role !== undefined && identity === undefined && b.testId === undefined && b.id === undefined && b.css === undefined;

  const attempts: (() => Locator)[] = [];
  if (b.role && (b.name !== undefined || roleAlone)) {
    const role = b.role as Parameters<Locatable['getByRole']>[0];
    attempts.push(() => scope.getByRole(role, b.name !== undefined ? { name: b.name, exact: true } : undefined));
  }
  if (b.testId) for (const name of ['data-testid', 'data-test', 'data-qa']) attempts.push(() => scope.locator(`[${name}=${JSON.stringify(b.testId)}]`));
  if (b.name !== undefined && !b.role) for (const role of NAMED_ROLES) attempts.push(() => scope.getByRole(role, { name: b.name!, exact: true }));
  if (b.label) attempts.push(() => scope.getByLabel(b.label!, { exact: true }));
  if (b.placeholder) attempts.push(() => scope.getByPlaceholder(b.placeholder!, { exact: true }));
  if (b.text) attempts.push(() => scope.getByText(b.text!, { exact: true }));

  // A label that wraps its dropdown also holds the text of every option.
  const wrapping = async (): Promise<Locator | undefined> => {
    const own = await Promise.all((await scope.getByLabel(b.label!).all()).map(async (l) => ((await l.evaluate(factsInPage)).names.includes(b.label!) ? l : undefined)));
    const named = own.filter((l) => l !== undefined);
    return named.length === 1 ? named[0] : undefined;
  };

  let twins = 0;
  for (const attempt of attempts) {
    const found = attempt();
    const count = await found.count();
    if (count === 0) continue;
    if (b.row !== undefined) {
      const here = await onRow(found, b.row);
      if (here.length === 1) return here[0]!;
      if (here.length === 0) throw new RastroError(`no ${quote(identity)} on the row ${quote(b.row)}`, 'that row is not on the page any more: run rastro view');
      twins = here.length;
      break;
    }
    if (count === 1) return found;
    twins = Math.max(twins, count);
  }

  if (twins === 0 && b.label !== undefined && b.row === undefined) {
    const found = await wrapping();
    if (found) return found;
  }

  // An id or a position says where, not what: with the page changed, it can be
  // another element. It counts only if that element still goes by a recorded name.
  const wanted = [b.name, b.label, b.text].filter((t): t is string => Boolean(t)).map(plain);
  for (const css of [b.id ? `[id=${JSON.stringify(b.id)}]` : undefined, b.css]) {
    if (css === undefined) continue;
    const byPlace = scope.locator(css);
    if ((await byPlace.count()) !== 1) continue;
    const { names, repeated } = await byPlace.evaluate(factsInPage);
    // `tag` marks a recorded target: it had no name then, so one that has a name now is not it.
    if (wanted.length === 0 && (b.tag === undefined || names.length === 0 || b.placeholder !== undefined)) return byPlace;
    const same = names.some((n) => wanted.includes(plain(n)) || wanted.includes(plain(n.slice(0, 80))));
    if (!same) throw new RastroError(`the element at ${css} is called ${quote(names[0], 60)}, not ${quote(identity, 60)}`, 'the page changed: run rastro view and record the step again');
    if (repeated && b.row === undefined && twins > 1 && css.includes(':nth-of-type(')) {
      throw new RastroError(`${twins} elements are called ${quote(identity)} and the step does not say on which row`, 'add row: with the text of the row to the target, or record the step again');
    }
    return byPlace;
  }

  if (twins > 1) throw new RastroError(`${twins} elements are called ${quote(identity)}`, 'add row: with the text around the right one, or a css: to the target');
  throw new RastroError(`element not found: ${describeBundle(b)}${await similar(scope, b)}`, 'run rastro view');
}

export function describeBundle(b: LocatorBundle): string {
  return `${b.role ?? b.tag ?? 'element'} ${quote(b.name ?? b.label ?? b.text ?? b.placeholder ?? b.testId ?? b.id ?? b.css)}`;
}

/** What is there instead, closest first: usually the thing was renamed. */
async function similar(scope: Locatable, b: LocatorBundle): Promise<string> {
  const wanted = b.name ?? b.label ?? b.text;
  if (!wanted || !b.role) return '';
  const role = b.role as Parameters<Locatable['getByRole']>[0];
  const names = await scope.getByRole(role).evaluateAll((els) =>
    els.slice(0, 200).map((el) => (el.getAttribute('aria-label') ?? (el as HTMLInputElement).labels?.[0]?.textContent ?? el.textContent ?? '').replace(/\s+/g, ' ').trim()),
  ).catch(() => []);
  const words = new Set(wanted.toLowerCase().split(/\s+/));
  const score = (n: string): number => n.toLowerCase().split(/\s+/).filter((w) => words.has(w)).length;
  const best = [...new Set(names)].filter((n) => n !== '').sort((x, y) => score(y) - score(x)).slice(0, 3);
  return best.length === 0 ? '' : ` · there is ${best.map((n) => quote(n, 40)).join(', ')}`;
}

/** Resolves a stored bundle back into a Locator, trying the most specific
 * strategy first and accepting the first one that matches exactly one
 * element. */
export async function resolveBundle(page: Page, b: LocatorBundle): Promise<Locator> {
  let first: unknown;
  for (const scope of scopesOf(page, b)) {
    try {
      return await resolveIn(scope, b);
    } catch (err) {
      first ??= err;
    }
  }
  throw first;
}
