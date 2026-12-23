// Builds and formats the "minimal view": the subset of the accessibility tree
// an agent needs to act on a page — interactive elements only, grouped by
// landmark region, collapsed when a region is too large to read at once.

import type { AriaNode, ViewParams } from '../core/types.ts';
import { quote, sanitize } from '../format/text.ts';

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
  pressed?: boolean;
  invalid?: boolean;
}

export interface ViewRegion {
  name: string;
  items: ViewItem[];
  counts: Record<string, number>;
  collapsed: boolean;
  /** First items of a collapsed region, controls before links, so there is always something to act on. */
  preview: ViewItem[];
}

export interface MinimalView {
  url: string;
  title: string;
  regions: ViewRegion[];
  total: number;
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

/** The `ai` snapshot leaves `name` out when the children already say it
 * (`<a><img alt="Sign out"></a>`, `<button><h3>Delete</h3></button>`): read it
 * from them, or a named control looks nameless. */
export function nameOf(node: AriaNode): string {
  if (node.name !== undefined && node.name !== '') return node.name;
  if (TEXT_FIELDS.has(node.role)) return ''; // its text is the value, not a name
  const parts: string[] = [];
  const visit = (n: AriaNode): void => {
    if (n !== node && n.name !== undefined && n.name !== '') parts.push(n.name);
    else if (typeof n.text === 'string') parts.push(n.text);
    if (n !== node && n.name !== undefined && n.name !== '') return;
    for (const c of n.children ?? []) visit(c);
  };
  visit(node);
  return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 160);
}

function walk(node: AriaNode, region: string, out: ViewItem[], clickables = false): void {
  // A pointer cursor on an element with no role is how most home-made controls look.
  const homemade = clickables && node.ref && !INTERACTIVE_ROLES.has(node.role) && node.cursor === 'pointer' && !hasControl(node);
  if (node.ref && (INTERACTIVE_ROLES.has(node.role) || homemade)) {
    const item: ViewItem = { ref: node.ref, role: homemade ? 'clickable' : node.role, name: nameOf(node), region };
    if (node.url !== undefined) item.url = node.url;
    if (node.checked !== undefined) item.checked = node.checked;
    if (node.disabled !== undefined) item.disabled = node.disabled;
    if (node.expanded !== undefined) item.expanded = node.expanded;
    if (node.role === 'combobox') {
      const selected = comboboxSelected(node);
      if (selected !== undefined) item.selected = selected;
    }
    const extra = node as AriaNode & { text?: string; pressed?: boolean; invalid?: boolean };
    if (TEXT_FIELDS.has(node.role) && extra.text) item.value = extra.text;
    if (extra.pressed) item.pressed = true;
    if (extra.invalid) item.invalid = true;
    out.push(item);
  }
  const childRegion = LANDMARK_REGION[node.role] ?? region;
  for (const child of node.children ?? []) {
    walk(child, childRegion, out, clickables && !homemade);
  }
}

function hasControl(node: AriaNode): boolean {
  return (node.children ?? []).some((c) => (c.ref !== undefined && INTERACTIVE_ROLES.has(c.role)) || hasControl(c));
}

/** Flattens the tree into every interactive element, each tagged with its
 * landmark region, in document order. */
export function interactiveItems(tree: AriaNode[], opts: { clickables?: boolean } = {}): ViewItem[] {
  const out: ViewItem[] = [];
  for (const node of tree) {
    walk(node, 'page', out, opts.clickables === true);
  }
  return out;
}

function normalize(text: string): string {
  return text.normalize('NFC').toLowerCase();
}

function pluralizeRole(role: string): string {
  return /(?:x|ch|sh)$/.test(role) ? `${role}es` : `${role}s`;
}

export function buildView(
  input: { url: string; title: string; tree: AriaNode[] },
  opts: ViewParams & { collapseOver?: number } = {},
): MinimalView {
  const collapseOver = opts.collapseOver ?? 8;
  let items = interactiveItems(input.tree);

  if (opts.find) {
    const needle = normalize(opts.find);
    items = items.filter((item) => normalize(item.name).includes(needle));
  }
  if (opts.region) {
    items = items.filter((item) => item.region === opts.region);
  }
  const neverCollapse = Boolean(opts.find) || Boolean(opts.region);

  const byRegion = new Map<string, ViewItem[]>();
  for (const item of items) {
    const bucket = byRegion.get(item.region);
    if (bucket) bucket.push(item);
    else byRegion.set(item.region, [item]);
  }

  const regions: ViewRegion[] = [];
  for (const name of REGION_ORDER) {
    const regionItems = byRegion.get(name);
    if (!regionItems || regionItems.length === 0) continue;
    const counts: Record<string, number> = {};
    for (const item of regionItems) counts[item.role] = (counts[item.role] ?? 0) + 1;
    const collapsed = !neverCollapse && regionItems.length > collapseOver;
    const preview = collapsed ? previewItems(regionItems, PREVIEW_SIZE) : [];
    regions.push({ name, items: collapsed ? [] : regionItems, counts, collapsed, preview });
  }

  return { url: input.url, title: input.title, regions, total: items.length };
}

const PREVIEW_SIZE = 5;

// Form controls are what an agent most often needs on a crowded page (search
// boxes, submit buttons); links follow in document order.
function previewItems(items: ViewItem[], size: number): ViewItem[] {
  const controls = items.filter((item) => item.role !== 'link');
  const links = items.filter((item) => item.role === 'link');
  return [...controls, ...links].slice(0, size);
}

function formatCounts(counts: Record<string, number>): string {
  return Object.entries(counts)
    .sort(([roleA, a], [roleB, b]) => b - a || roleA.localeCompare(roleB))
    .map(([role, count]) => `${count} ${count === 1 ? role : pluralizeRole(role)}`)
    .join(' · ');
}

function formatItem(item: ViewItem, opts: { urls?: boolean }): string {
  let text = `[${item.ref}] ${item.role} ${quote(item.name)}`;
  if (item.checked === true) text += ' [x]';
  else if (item.checked === 'mixed') text += ' [-]';
  if (item.disabled) text += ' (disabled)';
  if (item.expanded) text += ' (expanded)';
  if (item.selected !== undefined) text += ` =${quote(item.selected)}`;
  if (item.value !== undefined) text += ` =${quote(item.value.length > 40 ? `${item.value.slice(0, 39)}…` : item.value)}`;
  if (item.pressed) text += ' (pressed)';
  if (item.invalid) text += ' (invalid)';
  if (opts.urls && item.url) text += ` → ${sanitize(item.url, 2000)}`;
  return text;
}

export function formatView(view: MinimalView, opts: { urls?: boolean; expanded?: boolean } = {}): string {
  const lines = [`${sanitize(view.url, 2000)} · ${quote(view.title)}`];

  if (view.regions.length === 0) {
    lines.push('(no interactive elements)');
    return lines.join('\n');
  }

  for (const region of view.regions) {
    if (region.collapsed) {
      const total = Object.values(region.counts).reduce((a, b) => a + b, 0);
      const shown = region.preview.map((item) => formatItem(item, opts)).join(' · ');
      const more = total - region.preview.length;
      lines.push(
        `${region.name}: ${shown} · +${more} more (${formatCounts(region.counts)}; rastro view --region ${region.name} or --find <text>)`,
      );
      continue;
    }
    if (opts.expanded) {
      lines.push(`${region.name}:`);
      for (const item of region.items) lines.push(`  ${formatItem(item, opts)}`);
    } else {
      lines.push(`${region.name}: ${region.items.map((item) => formatItem(item, opts)).join(' · ')}`);
    }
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
  const afterRefs = interactiveItems(after);
  if (before === null) return afterRefs.length;
  const beforeRefs = new Set(interactiveItems(before).map((item) => item.ref));
  return afterRefs.filter((item) => !beforeRefs.has(item.ref)).length;
}
