// What an action made the page say: the difference between the two
// accessibility trees taken around it. Pure; the caller quotes and masks.

import type { AriaNode } from '../core/types.ts';
import { INTERACTIVE_ROLES, interactiveItems, nameOf } from './view.ts';

/** Announcements first, then headings, then the rest of the text. */
const RANK: Record<string, number> = { alert: 0, alertdialog: 0, status: 1, dialog: 1, log: 1, heading: 2 };
const PLAIN = 9;
/** Text of a live region: what the page itself flags as worth announcing. */
const ANNOUNCED = 1;

export interface PageDiff {
  /** Text only the new page has, most important first. */
  says: string[];
  /** The part of `says` that sits in an alert, a status or a dialog. */
  announced: string[];
  /** Text only the old page had. */
  gone: string[];
  /** Interactive elements that appeared. */
  appeared: { ref: string; role: string; name: string }[];
  /** How many interactive elements went away. */
  removed: number;
  /** Controls that changed in place: `{ …, state: 'checked' }`, or with `text`
   * the new label (`state: 'now'`) or value (`state: '='`), chosen by the page. */
  states: { ref: string; role: string; name: string; state: string; text?: string }[];
}

function clean(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Every string of the tree that is not a control's own label, with its rank. */
function strings(nodes: (AriaNode | string)[], rank: number, out: Map<string, number>): void {
  const add = (raw: string, r: number): void => {
    const text = clean(raw);
    if (text !== '') out.set(text, Math.min(r, out.get(text) ?? PLAIN));
  };
  for (const node of nodes) {
    if (typeof node === 'string') {
      add(node, rank);
      continue;
    }
    // A field's text is its value, reported as such; a button's is its name.
    if (INTERACTIVE_ROLES.has(node.role)) continue;
    const r = Math.min(rank, RANK[node.role] ?? PLAIN);
    if (node.name) add(node.name, r);
    if (node.text) add(node.text, r);
    strings(node.children ?? [], r, out);
  }
}

const STATES: { key: 'checked' | 'pressed' | 'selected' | 'expanded' | 'disabled'; on: string; off: string }[] = [
  { key: 'checked', on: 'checked', off: 'unchecked' },
  { key: 'pressed', on: 'pressed', off: 'not pressed' },
  { key: 'selected', on: 'selected', off: 'not selected' },
  { key: 'expanded', on: 'expanded', off: 'collapsed' },
  { key: 'disabled', on: 'disabled', off: 'enabled' },
];

const VALUE_ROLES = new Set(['textbox', 'searchbox', 'spinbutton']);

function byRef(nodes: AriaNode[], out = new Map<string, AriaNode>()): Map<string, AriaNode> {
  for (const node of nodes) {
    if (typeof node === 'string') continue;
    if (node.ref) out.set(node.ref, node);
    byRef(node.children ?? [], out);
  }
  return out;
}

function stateChanges(before: AriaNode[], after: AriaNode[]): PageDiff['states'] {
  const old = byRef(before);
  const out: PageDiff['states'] = [];
  for (const [ref, node] of byRef(after)) {
    const was = old.get(ref);
    if (!was) continue;
    for (const { key, on, off } of STATES) {
      const a = was[key] ?? false;
      const b = node[key] ?? false;
      if (a !== b) out.push({ ref, role: node.role, name: nameOf(node), state: b === 'mixed' ? 'partly checked' : b ? on : off });
    }
    if (!INTERACTIVE_ROLES.has(node.role)) continue;
    const oldName = nameOf(was);
    const name = nameOf(node);
    if (oldName !== name) out.push({ ref, role: node.role, name: oldName, state: 'now', text: name });
    if (VALUE_ROLES.has(node.role) && (was.text ?? '') !== (node.text ?? '')) out.push({ ref, role: node.role, name, state: '=', text: node.text ?? '' });
  }
  return out;
}

export function diffPages(before: AriaNode[], after: AriaNode[]): PageDiff {
  const a = new Map<string, number>();
  const b = new Map<string, number>();
  strings(before, PLAIN, a);
  strings(after, PLAIN, b);
  const fresh = [...b].filter(([text]) => !a.has(text)).sort((x, y) => x[1] - y[1]);

  const oldItems = interactiveItems(before);
  const newItems = interactiveItems(after);
  const oldRefs = new Set(oldItems.map((i) => i.ref));
  const newRefs = new Set(newItems.map((i) => i.ref));
  return {
    says: fresh.map(([text]) => text),
    announced: fresh.filter(([, rank]) => rank <= ANNOUNCED).map(([text]) => text),
    gone: [...a.keys()].filter((text) => !b.has(text)),
    appeared: newItems.filter((i) => !oldRefs.has(i.ref)).map(({ ref, role, name }) => ({ ref, role, name })),
    removed: oldItems.filter((i) => !newRefs.has(i.ref)).length,
    states: stateChanges(before, after),
  };
}
