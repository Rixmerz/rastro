// Builds and formats the "minimal view": the subset of the accessibility tree
// an agent needs to act on a page — interactive elements only, grouped by
// landmark region, collapsed when a region is too large to read at once.

import type { AriaNode, ViewParams } from '../core/types.ts';
import { RastroError } from '../core/types.ts';
import { quote, sanitize } from '../format/text.ts';
import type { ExtraControls } from './controls.ts';

export const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'link',
  'button',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'treeitem',
]);

export interface ViewItem {
  ref: string;
  role: string;
  name: string;
  region: string;
  url?: string;
  checked?: boolean | 'mixed';
  disabled?: boolean;
  expanded?: boolean;
  /** Selected option name for comboboxes. */
  selected?: string;
  /** What a text field contains right now. */
  value?: string;
  /** The current one of a set: the open tab, the chosen option. */
  current?: boolean;
  pressed?: boolean;
  invalid?: boolean;
  /** Why it is invalid, or what an element without a name looks like. */
  hint?: string;
  /** The table row, list item or card it belongs to. */
  row?: ViewRow;
}

/** What tells apart the fifty «Edit» of a table. */
export interface ViewRow {
  /** The row's text without its controls. */
  text: string;
  /** Set when the row itself can be pressed. */
  ref?: string;
}

export interface ViewRegion {
  name: string;
  items: ViewItem[];
  counts: Record<string, number>;
  collapsed: boolean;
  /** Some items of a collapsed region: fields and buttons before links, so there is always something to act on. */
  preview: ViewItem[];
  /** Of an expanded region too long for one answer: the items listed, counted
   * from 1, out of `total`. */
  page?: { from: number; to: number; total: number };
}

export interface MinimalView {
  url: string;
  title: string;
  regions: ViewRegion[];
  total: number;
  /** Set when nothing matched `find`. */
  notFound?: { find: string; inText: boolean };
}

/** Landmark roles that introduce a new region for their descendants. `form` is
 * deliberately absent: even a named form stays in whatever region it was
 * already in. */
export const LANDMARK_REGION: Readonly<Record<string, string>> = {
  dialog: 'dialog',
  alertdialog: 'dialog',
  banner: 'header',
  navigation: 'nav',
  main: 'main',
  complementary: 'aside',
  contentinfo: 'footer',
  search: 'search',
};

/** Output order for regions, independent of first-seen order in the tree. */
const REGION_ORDER = ['dialog', 'header', 'nav', 'search', 'main', 'aside', 'page', 'footer'];

function comboboxSelected(node: AriaNode): string | undefined {
  const option = node.children?.find((child) => child.role === 'option' && child.selected === true);
  return option?.name;
}

const TEXT_FIELDS = new Set(['textbox', 'searchbox', 'spinbutton']);

/** Longer names are cut, and a cut name finds nothing. */
export const MAX_NAME = 160;

/** Everything a node says, in order; `skip` leaves out whole subtrees. */
function textOf(node: AriaNode, skip?: (n: AriaNode) => boolean): string {
  const parts: string[] = [];
  const visit = (n: AriaNode | string): void => {
    if (typeof n === 'string') {
      parts.push(n);
      return;
    }
    if (n !== node) {
      if (skip?.(n)) return;
      if (n.name !== undefined && n.name !== '') {
        parts.push(n.name);
        return;
      }
    }
    if (typeof n.text === 'string') parts.push(n.text);
    for (const c of (n.children ?? []) as (AriaNode | string)[]) visit(c);
  };
  visit(node);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** The `ai` snapshot leaves `name` out when the children already say it
 * (`<a><img alt="Sign out"></a>`, `<button><h3>Delete</h3></button>`): read it
 * from them, or a named control looks nameless. */
export function nameOf(node: AriaNode): string {
  if (node.name !== undefined && node.name !== '') return node.name;
  // Their text is the value or the options, not a name.
  if (TEXT_FIELDS.has(node.role) || node.role === 'combobox' || node.role === 'listbox' || node.role === 'slider') return '';
  return textOf(node).slice(0, MAX_NAME);
}

/** Nodes that gather what belongs together. */
const ROW_ROLES = new Set(['row', 'listitem', 'article']);

interface WalkState {
  region: string;
  /** Nothing inside a home-made control is another one. */
  clickables: boolean;
  row?: ViewRow;
}

function walk(node: AriaNode, state: WalkState, out: ViewItem[], extra?: ExtraControls): void {
  const known = node.ref === undefined ? undefined : extra?.byRef.get(node.ref);
  const pointer = node.ref !== undefined && !INTERACTIVE_ROLES.has(node.role) && node.cursor === 'pointer';
  const holdsControls = hasControl(node, extra);
  // A pointer cursor on an element with no role is how most home-made controls look.
  // One that holds controls is a row or a card: shown as what groups them.
  const pressable = pointer || known?.role === 'clickable';
  const homemade = (known !== undefined && known.role !== 'clickable') || (state.clickables && pressable && !holdsControls);
  if (node.ref !== undefined && (INTERACTIVE_ROLES.has(node.role) || homemade)) {
    const item: ViewItem = { ref: node.ref, role: homemade ? (known?.role ?? 'clickable') : node.role, name: nameOf(node), region: state.region };
    if (node.url !== undefined) item.url = node.url;
    if (node.checked !== undefined) item.checked = node.checked;
    if (known?.checked !== undefined) item.checked = known.checked;
    if (node.disabled !== undefined) item.disabled = node.disabled;
    if (node.expanded !== undefined) item.expanded = node.expanded;
    if (known?.expanded !== undefined) item.expanded = known.expanded;
    if (node.role === 'combobox') {
      const selected = comboboxSelected(node);
      if (selected !== undefined) item.selected = selected;
    }
    if (node.selected === true) item.current = true;
    if (TEXT_FIELDS.has(node.role) && node.text) item.value = node.text;
    if (node.role === 'slider' && node.text) item.value = node.text;
    if (node.pressed === true || node.pressed === 'mixed') item.pressed = true;
    if (node.invalid === true || typeof node.invalid === 'string') item.invalid = true;
    if (state.row !== undefined) item.row = state.row;
    out.push(item);
  }
  const next: WalkState = { ...state, region: LANDMARK_REGION[node.role] ?? state.region, clickables: state.clickables && !homemade };
  if (LANDMARK_REGION[node.role] !== undefined) delete next.row;
  if (node.ref !== undefined && holdsControls && (ROW_ROLES.has(node.role) || (state.clickables && pressable))) {
    const text = textOf(node, (n) => (n.ref !== undefined && (INTERACTIVE_ROLES.has(n.role) || (extra?.byRef.has(n.ref) ?? false))));
    if (text !== '' || pressable) {
      next.row = { text };
      if (state.clickables && pressable) next.row.ref = node.ref;
    }
  }
  for (const child of node.children ?? []) {
    if (typeof child !== 'string') walk(child, next, out, extra);
  }
}

function hasControl(node: AriaNode, extra?: ExtraControls): boolean {
  return (node.children ?? []).some((c) => (c.ref !== undefined && (INTERACTIVE_ROLES.has(c.role) || (extra?.byRef.has(c.ref) ?? false))) || hasControl(c, extra));
}

/** Flattens the tree into every interactive element, each tagged with its
 * landmark region, in document order. `clickables` adds what only looks
 * interactive; `extra` is what the page itself added to the tree. */
export function interactiveItems(tree: AriaNode[], opts: { clickables?: boolean; extra?: ExtraControls } = {}): ViewItem[] {
  const out: ViewItem[] = [];
  for (const node of tree) {
    walk(node, { region: 'page', clickables: opts.clickables === true }, out, opts.extra);
  }
  if (opts.extra) out.push(...opts.extra.loose);
  return out;
}

function normalize(text: string): string {
  return text.normalize('NFC').toLowerCase();
}

function pluralizeRole(role: string): string {
  return /(?:x|ch|sh)$/.test(role) ? `${role}es` : `${role}s`;
}

/** Items of a region shown before it folds. */
const FOLD_OVER = 25;
const PREVIEW_SIZE = 8;
/** Items one answer lists when a region was asked for by name. */
export const PAGE_SIZE = 40;

/** What an agent may call a region: the ARIA role as well as our short name. */
export function regionName(name: string): string {
  const lower = name.trim().toLowerCase();
  return LANDMARK_REGION[lower] ?? lower;
}

export function buildView(
  input: { url: string; title: string; tree: AriaNode[] },
  opts: ViewParams & { collapseOver?: number; extra?: ExtraControls } = {},
): MinimalView {
  const collapseOver = opts.collapseOver ?? FOLD_OVER;
  const all = interactiveItems(input.tree, { clickables: true, ...(opts.extra ? { extra: opts.extra } : {}) });
  let items = all;

  const view: MinimalView = { url: input.url, title: input.title, regions: [], total: 0 };
  if (opts.region) {
    const wanted = regionName(opts.region);
    const names = REGION_ORDER.filter((r) => all.some((i) => i.region === r));
    if (!names.includes(wanted)) {
      throw new RastroError(`no ${REGION_ORDER.includes(wanted) ? '' : 'such '}region «${opts.region}» with controls on this page`, `it has: ${names.join(', ') || '(none)'}`);
    }
    items = items.filter((item) => item.region === wanted);
  }
  if (opts.find) {
    const needle = normalize(opts.find);
    items = items.filter((item) => [item.name, item.value, item.selected, item.row?.text].some((t) => t !== undefined && normalize(t).includes(needle)));
    if (items.length === 0) view.notFound = { find: opts.find, inText: input.tree.some((n) => normalize(textOf(n)).includes(needle)) };
  }
  view.total = items.length;
  const expanded = Boolean(opts.find) || Boolean(opts.region);

  const byRegion = new Map<string, ViewItem[]>();
  for (const item of items) {
    const bucket = byRegion.get(item.region);
    if (bucket) bucket.push(item);
    else byRegion.set(item.region, [item]);
  }

  for (const name of REGION_ORDER) {
    const regionItems = byRegion.get(name);
    if (!regionItems || regionItems.length === 0) continue;
    const collapsed = !expanded && regionItems.length > collapseOver;
    const preview = collapsed ? previewItems(regionItems, PREVIEW_SIZE) : [];
    const region: ViewRegion = { name, items: collapsed ? [] : regionItems, counts: countRoles(regionItems), collapsed, preview };
    if (expanded && (regionItems.length > PAGE_SIZE || (opts.from ?? 1) > 1)) {
      const from = opts.from ?? 1;
      if (from > regionItems.length && opts.region) throw new RastroError(`--from ${String(from)}: ${name} has ${String(regionItems.length)} items`);
      region.items = regionItems.slice(from - 1, from - 1 + PAGE_SIZE);
      if (region.items.length === 0) continue;
      region.page = { from, to: from - 1 + region.items.length, total: regionItems.length };
    }
    view.regions.push(region);
  }
  return view;
}

function countRoles(items: ViewItem[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) counts[item.role] = (counts[item.role] ?? 0) + 1;
  return counts;
}

const FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'editor']);
const BUTTON_ROLES = new Set(['button', 'summary', 'tab']);

/** Fields first, then what submits them, then the rest: on a long form the
 * main button comes last and is the one an agent needs most. */
function previewItems(items: ViewItem[], size: number): ViewItem[] {
  const fields = items.filter((i) => FIELD_ROLES.has(i.role));
  const buttons = items.filter((i) => BUTTON_ROLES.has(i.role));
  const others = items.filter((i) => !FIELD_ROLES.has(i.role) && !BUTTON_ROLES.has(i.role) && i.role !== 'link');
  const links = items.filter((i) => i.role === 'link');
  const forButtons = Math.min(buttons.length, Math.max(3, size - fields.length));
  // A long page's own actions («Save», «Load more») sit at its end, and the
  // same «Edit» fifty times says nothing: one of each name.
  const distinct = buttons.filter((b, i) => buttons.findIndex((o) => o.name === b.name) === i);
  const chosenButtons = distinct.length <= forButtons ? distinct : [...distinct.slice(0, forButtons - 1), distinct.at(-1)!];
  const chosen = new Set([...fields.slice(0, size - chosenButtons.length), ...chosenButtons]);
  for (const item of [...others, ...links]) if (chosen.size < size) chosen.add(item);
  return [...chosen];
}

function formatCounts(counts: Record<string, number>): string {
  return Object.entries(counts)
    .sort(([roleA, a], [roleB, b]) => b - a || roleA.localeCompare(roleB))
    .map(([role, count]) => `${count} ${count === 1 ? role : pluralizeRole(role)}`)
    .join(' · ');
}

const short = (text: string, max: number): string => quote(text, max);

function formatItem(item: ViewItem, opts: { urls?: boolean }): string {
  let text = `[${item.ref}] ${item.role} ${quote(item.name)}`;
  if (item.checked === true) text += ' [x]';
  else if (item.checked === 'mixed') text += ' [-]';
  if (item.disabled) text += ' (disabled)';
  if (item.expanded) text += ' (expanded)';
  if (item.current) text += ' (selected)';
  if (item.selected !== undefined) text += ` =${quote(item.selected)}`;
  if (item.value !== undefined) text += ` =${short(item.value, 40)}`;
  if (item.pressed) text += ' (pressed)';
  if (item.invalid) text += item.hint ? ` (invalid: ${short(item.hint, 100)})` : ' (invalid)';
  else if (item.hint) text += ` looks like ${short(item.hint, 40)}`;
  if (opts.urls && item.url) text += ` → ${sanitize(item.url, 2000)}`;
  return text;
}

/** Rows worth naming: the ones whose controls cannot be told apart without
 * it, or that can be pressed themselves. `always` when a search asked. */
function rowsToName(items: ViewItem[], always: boolean): Set<ViewRow> {
  const times = new Map<string, number>();
  for (const i of items) times.set(`${i.role}|${i.name}`, (times.get(`${i.role}|${i.name}`) ?? 0) + 1);
  const rows = new Set<ViewRow>();
  for (const i of items) {
    if (i.row === undefined || (i.row.text === '' && i.row.ref === undefined)) continue;
    if (always || i.row.ref !== undefined || i.name === '' || (times.get(`${i.role}|${i.name}`) ?? 0) > 1) rows.add(i.row);
  }
  return rows;
}

/** One line of loose items, and one per row that has to be named. */
function formatItems(items: ViewItem[], named: Set<ViewRow>, opts: { urls?: boolean }): string[] {
  const lines: string[] = [];
  let loose: string[] = [];
  const flush = (): void => {
    // Short lists stay on the region's own line; long ones wrap by whole items.
    const width = loose.length > 12 ? 10 : loose.length;
    for (let i = 0; i < loose.length; i += width) lines.push(loose.slice(i, i + width).join(' · '));
    loose = [];
  };
  for (let i = 0; i < items.length; ) {
    const row = items[i]!.row;
    if (row === undefined || !named.has(row)) {
      loose.push(formatItem(items[i]!, opts));
      i += 1;
      continue;
    }
    flush();
    const mine: string[] = [];
    for (; i < items.length && items[i]!.row === row; i++) mine.push(formatItem(items[i]!, opts));
    lines.push(`${row.ref === undefined ? '' : `[${row.ref}] row `}${quote(row.text)}: ${mine.join(' · ')}`);
  }
  flush();
  return lines;
}

export function formatView(view: MinimalView, opts: { urls?: boolean; find?: string } = {}): string {
  const lines = [`${sanitize(view.url, 2000)} · ${quote(view.title)}`];

  if (view.regions.length === 0) {
    const miss = view.notFound;
    if (miss === undefined) lines.push('(no interactive elements)');
    else lines.push(`(no control matches ${quote(miss.find)}${miss.inText ? `; the page's text does: rastro read --find, or rastro click --text` : ''})`);
    return lines.join('\n');
  }

  for (const region of view.regions) {
    const items = region.collapsed ? region.preview : region.items;
    const body = formatItems(items, rowsToName(items, opts.find !== undefined), opts);
    let tail = '';
    if (region.collapsed) {
      const hidden = { ...region.counts };
      for (const item of region.preview) hidden[item.role]! -= 1;
      const left = Object.fromEntries(Object.entries(hidden).filter(([, n]) => n > 0));
      const more = Object.values(left).reduce((a, b) => a + b, 0);
      tail = `+${more} more (${formatCounts(left)}; rastro view --region ${region.name} or --find <text>)`;
    } else if (region.page && region.page.to < region.page.total) {
      tail = `${region.page.from}-${region.page.to} of ${region.page.total} (next: --from ${region.page.to + 1}, or --find <text>)`;
    }
    if (body.length === 1) {
      lines.push(`${region.name}: ${body[0]!}${tail === '' ? '' : ` · ${tail}`}`);
      continue;
    }
    lines.push(`${region.name}:`, ...body.map((l) => `  ${l}`));
    if (tail !== '') lines.push(`  ${tail}`);
  }

  return lines.join('\n');
}

export function findRef(tree: AriaNode[], ref: string): AriaNode | null {
  for (const node of tree) {
    if (node.ref === ref) return node;
    const found = findRef(node.children ?? [], ref);
    if (found) return found;
  }
  return null;
}

export function newInteractiveCount(before: AriaNode[] | null, after: AriaNode[]): number {
  const afterRefs = interactiveItems(after, { clickables: true });
  if (before === null) return afterRefs.length;
  const beforeRefs = new Set(interactiveItems(before, { clickables: true }).map((item) => item.ref));
  return afterRefs.filter((item) => !beforeRefs.has(item.ref)).length;
}
