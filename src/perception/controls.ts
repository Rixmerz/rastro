// Controls the accessibility tree does not show as such: a `<div>` with a click
// handler, a `<summary>`, a rich editor, a checkbox hidden behind its label.
// The tree still has most of them as plain text, so they are found in the DOM
// and matched back to their ref; the ones it merged into the text around them
// (the two arrows of a calendar header) get a ref of our own, `x1`, `x2`…

import type { Frame, Locator, Page } from 'playwright-core';
import type { AriaNode } from '../core/types.ts';
import { interactiveItems, INTERACTIVE_ROLES, LANDMARK_REGION, nameOf, type ViewItem } from './view.ts';

/** Most a page may add to a view; past this it is content, not controls. */
const MAX_CONTROLS = 80;
const MAX_FRAMES = 8;

export type FoundRole = 'clickable' | 'summary' | 'editor' | 'draggable' | 'checkbox' | 'radio';

interface FoundInPage {
  /** CSS path from its document, or from its shadow root after each ` >> `. */
  path: string;
  text: string;
  role: FoundRole;
  region: string;
  checked?: boolean;
  expanded?: boolean;
}

/** An element known by a path instead of a Playwright ref. */
export interface ExtraRef {
  id: string;
  frame: Frame;
  path: string;
  text: string;
  role: FoundRole;
}

/** The `x…` refs of a session. A number is never given to a second element, so
 * a stale ref fails instead of pressing something else. */
export class ExtraRefs {
  private readonly byId = new Map<string, ExtraRef>();
  private next = 0;

  idFor(frame: Frame, found: { path: string; text: string; role: FoundRole }): string {
    for (const e of this.byId.values()) {
      if (e.frame === frame && e.path === found.path && e.text === found.text) return e.id;
    }
    const id = `x${String(++this.next)}`;
    this.byId.set(id, { id, frame, ...found });
    if (this.byId.size > 1000) this.byId.delete(this.byId.keys().next().value!);
    return id;
  }

  get(id: string): ExtraRef | undefined {
    return this.byId.get(id);
  }

  /** The element, or null when it is gone or now says something else. */
  async resolve(id: string): Promise<Locator | null> {
    const extra = this.byId.get(id);
    if (extra === undefined || extra.frame.isDetached()) return null;
    const locator = extra.frame.locator(extra.path);
    if ((await locator.count()) !== 1) return null;
    const text = await locator.evaluate((el) => el.getAttribute('aria-label')?.trim() || ((el as HTMLElement).innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim());
    return squash(text) === squash(extra.text) || extra.role === 'editor' ? locator : null;
  }
}

/** Runs in the page: no reference to anything outside it. */
function scanInPage(max: number): FoundInPage[] {
  const NATIVE = 'a[href],button,input,select,textarea,[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=option],[role^=menuitem],[role=treeitem],[role=combobox],[role=textbox],[role=searchbox],[role=slider],[role=spinbutton]';
  const LANDMARKS: [string, string][] = [
    ['dialog,[role=dialog],[role=alertdialog]', 'dialog'],
    ['nav,[role=navigation]', 'nav'],
    ['main,[role=main]', 'main'],
    ['aside,[role=complementary]', 'aside'],
    ['[role=banner],body > header', 'header'],
    ['[role=contentinfo],body > footer', 'footer'],
    ['[role=search]', 'search'],
  ];
  const out: FoundInPage[] = [];
  const parentOf = (el: Element): Element | null => el.parentElement ?? ((el.getRootNode() as ShadowRoot).host ?? null);
  const pathOf = (el: Element): string => {
    const steps: string[] = [];
    let node: Element = el;
    for (;;) {
      const parent = node.parentNode;
      if (parent instanceof Element || parent instanceof ShadowRoot) {
        steps.unshift(`${CSS.escape(node.localName)}:nth-child(${Array.from(parent.children).indexOf(node) + 1})`);
      } else {
        steps.unshift('html');
      }
      if (parent instanceof ShadowRoot) return `${pathOf(parent.host)} >> css=${steps.join(' > ')}`;
      if (!(parent instanceof Element)) return `css=${steps.join(' > ')}`;
      node = parent;
    }
  };
  const regionOf = (el: Element): string => {
    for (let node: Element | null = el; node !== null; node = parentOf(node)) {
      for (const [selector, name] of LANDMARKS) if (node.matches(selector)) return name;
    }
    return 'page';
  };
  const textOf = (el: Element): string => el.getAttribute('aria-label')?.trim() || ((el as HTMLElement).innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim();
  const visible = (el: Element): boolean => {
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  };
  const add = (el: Element, role: FoundRole, more: Partial<FoundInPage> = {}): void => {
    if (out.length < max) out.push({ path: pathOf(el), text: textOf(el).slice(0, 160), role, region: regionOf(el), ...more });
  };
  /** Inside something clickable, what has its own look of a button. */
  const looksPressable = (el: Element): boolean => {
    const cls = typeof el.className === 'string' ? el.className : '';
    if (/(?:^|[-_\s])(?:btn|button|add|close|remove|delete|toggle|action|icon)(?:$|[-_\s])/i.test(cls)) return true;
    if (el.hasAttribute('onclick') || el.hasAttribute('data-action')) return true;
    const own = getComputedStyle(el);
    const text = textOf(el);
    return text !== '' && text.length <= 40 && el.children.length === 0 && own.display !== 'inline' && !own.display.startsWith('table') && own.borderTopStyle !== 'none' && own.borderTopWidth !== '0px';
  };
  const visit = (root: Document | ShadowRoot): void => {
    for (const el of Array.from(root.querySelectorAll('*'))) {
      if (el.shadowRoot) visit(el.shadowRoot);
      const tag = el.localName;
      if (tag === 'script' || tag === 'style' || tag === 'html' || tag === 'body') continue;
      if (tag === 'summary' && visible(el)) {
        add(el, 'summary', { expanded: (el.parentElement as HTMLDetailsElement | null)?.open === true });
        continue;
      }
      const editable = el.getAttribute('contenteditable');
      if (editable !== null && editable !== 'false' && !el.hasAttribute('role') && visible(el)) {
        add(el, 'editor');
        continue;
      }
      if (tag === 'label') {
        const control = (el as HTMLLabelElement).control;
        if (control instanceof HTMLInputElement && (control.type === 'checkbox' || control.type === 'radio') && getComputedStyle(control).display === 'none' && visible(el)) {
          add(el, control.type, { checked: control.checked });
          continue;
        }
      }
      if (el.getAttribute('draggable') === 'true' && !el.matches(NATIVE) && visible(el)) {
        add(el, 'draggable');
        continue;
      }
      if (getComputedStyle(el).cursor !== 'pointer' || el.matches(NATIVE) || el.closest(NATIVE) !== null) continue;
      if (tag === 'label' && (el as HTMLLabelElement).control !== null && (el as HTMLLabelElement).control!.checkVisibility()) continue;
      if (el instanceof SVGElement && el.localName !== 'svg') continue;
      const parent = parentOf(el);
      const inherited = parent !== null && getComputedStyle(parent).cursor === 'pointer';
      if (inherited && !looksPressable(el)) continue;
      // A whole page with a pointer cursor is a style, not a button.
      const box = el.getBoundingClientRect();
      if (!visible(el) || box.width * box.height > innerWidth * innerHeight * 0.6) continue;
      add(el, 'clickable');
    }
  };
  visit(document);
  return out;
}

const squash = (s: string): string => s.replace(/\s+/g, '').toLowerCase().slice(0, 120);

/** What to add to the controls the tree already shows. */
export interface ExtraControls {
  /** Refs the tree has as plain content, with the role to show them under. */
  byRef: Map<string, { role: FoundRole; checked?: boolean; expanded?: boolean }>;
  /** Controls with no node of their own in the tree. */
  loose: ViewItem[];
}

export async function findExtraControls(page: Page, tree: AriaNode[], refs: ExtraRefs): Promise<ExtraControls> {
  const result: ExtraControls = { byRef: new Map(), loose: [] };
  const frames = page.frames().slice(0, MAX_FRAMES);
  const found = await Promise.all(
    frames.map(async (frame) => (await frame.evaluate(scanInPage, MAX_CONTROLS).catch(() => [])).map((f) => ({ ...f, frame }))),
  );
  const all = found.flat();
  if (all.length === 0) return result;

  // Nodes with a ref, by the text they show. The k-th control saying «Add» is
  // the k-th node saying «Add», and only when there are as many of each.
  const shown = new Set(interactiveItems(tree, { clickables: true }).map((i) => i.ref));
  const nodes = new Map<string, AriaNode[]>();
  const collect = (node: AriaNode): void => {
    if (node.ref !== undefined && !(node.role in LANDMARK_REGION)) {
      const key = squash(nameOf(node));
      // The innermost of the nodes that say the same is the one to press.
      const wrapper = (node.children ?? []).some((c) => typeof c !== 'string' && c.ref !== undefined && squash(nameOf(c)) === key);
      const list = wrapper ? [] : nodes.get(key);
      if (list) list.push(node);
      else nodes.set(key, [node]);
    }
    for (const c of node.children ?? []) if (typeof c !== 'string') collect(c);
  };
  tree.forEach(collect);

  const groups = new Map<string, typeof all>();
  for (const f of all) {
    const key = squash(f.text);
    const list = groups.get(key);
    if (list) list.push(f);
    else groups.set(key, [f]);
  }
  for (const [key, group] of groups) {
    const same = nodes.get(key) ?? [];
    // A clickable the tree shows already (a cursor of its own, or a real role).
    if (key !== '' && same.filter((n) => shown.has(n.ref!)).length >= group.length) continue;
    const plain = same.filter((n) => !INTERACTIVE_ROLES.has(n.role));
    group.forEach((f, i) => {
      const state = { ...(f.checked === undefined ? {} : { checked: f.checked }), ...(f.expanded === undefined ? {} : { expanded: f.expanded }) };
      const node = key !== '' && f.role !== 'editor' && plain.length === group.length ? plain[i] : undefined;
      if (node !== undefined) {
        result.byRef.set(node.ref!, { role: f.role, ...state });
        return;
      }
      result.loose.push({ ref: refs.idFor(f.frame, f), role: f.role, name: f.text, region: f.region, ...state });
    });
  }
  return result;
}

/** Runs in the page. */
function hintInPage(el: Element, invalid: boolean): string {
  const said = (ids: string | null): string =>
    (ids ?? '').split(/\s+/).map((id) => (id === '' ? '' : (document.getElementById(id)?.textContent ?? ''))).join(' ').replace(/\s+/g, ' ').trim();
  if (invalid) {
    return said(el.getAttribute('aria-errormessage')) || said(el.getAttribute('aria-describedby')) || ((el as HTMLInputElement).validationMessage ?? '');
  }
  const title = el.getAttribute('title') ?? el.getAttribute('placeholder') ?? el.getAttribute('name');
  if (title) return title;
  const look = (n: Element): string => {
    const cls = (n.getAttribute('class') ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 3);
    return `${n.id ? `#${n.id}` : ''}${cls.map((c) => `.${c}`).join('')}`;
  };
  // An icon font or a sprite says what it is in its class or its address.
  const icon = el.querySelector('i,svg,use,img,span');
  const src = icon?.querySelector('use')?.getAttribute('href') ?? icon?.getAttribute('href') ?? icon?.getAttribute('src')?.split('/').at(-1);
  return look(el) || (icon ? look(icon) : '') || (src && !src.startsWith('data:') ? src : '');
}

/** A clue for a control the page gave no name, or why a field is invalid. */
export async function hintFor(locator: Locator, invalid: boolean): Promise<string | undefined> {
  const hint = await locator.evaluate(hintInPage, invalid, { timeout: 1000 });
  return hint === '' ? undefined : hint;
}
