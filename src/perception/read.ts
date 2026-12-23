// Reads the text a person sees, which the minimal view deliberately leaves
// out: `view` lists what can be acted on, and a mail body or a paragraph is
// not. Regions are the view's own (main, aside, nav, dialog...), resolved
// through the same aria refs, so what `view` names `read` can open.

import type { Locator, Page } from 'playwright-core';
import type { AriaNode } from '../core/types.ts';
import { RastroError } from '../core/types.ts';
import { LANDMARK_REGION, regionName } from './view.ts';

export const DEFAULT_READ_MAX = 12_000;
const CONTEXT_LINES = 2;

export interface ReadOptions {
  region?: string | undefined;
  /** A single element instead of a region. */
  locator?: Locator | undefined;
  find?: string | undefined;
  max?: number | undefined;
  timeoutMs?: number | undefined;
}

export interface ReadResult {
  text: string;
  /** The region read, or `element` for a locator. */
  region: string;
  chars: number;
  truncated: boolean;
  /** What is on the page and not in the text: a canvas, a frame that did not answer. */
  notRead: string[];
}

/** Outermost landmark nodes of `region`, in document order. */
export function regionRoots(tree: AriaNode[], region: string): AriaNode[] {
  const out: AriaNode[] = [];
  const walk = (node: AriaNode): void => {
    if (node.ref && LANDMARK_REGION[node.role] === region) {
      out.push(node);
      return;
    }
    for (const child of node.children ?? []) walk(child);
  };
  for (const node of tree) walk(node);
  return out;
}

/** Trims lines, drops icon-font glyphs (private use area) and collapses runs
 * of blank lines, so what is left reads like the page does. */
export function normalizeText(raw: string): string {
  const lines = raw
    .replace(/[-]/g, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim());
  const out: string[] = [];
  for (const line of lines) {
    if (line === '' && (out.length === 0 || out.at(-1) === '')) continue;
    out.push(line);
  }
  while (out.at(-1) === '') out.pop();
  return out.join('\n');
}

/** The lines holding `needle`, each with two lines around it; separate
 * stretches are joined by an ellipsis line. */
export function filterLines(text: string, needle: string): string {
  const lines = text.split('\n');
  const want = needle.normalize('NFC').toLowerCase();
  const keep = new Set<number>();
  lines.forEach((line, i) => {
    if (!line.normalize('NFC').toLowerCase().includes(want)) return;
    for (let j = Math.max(0, i - CONTEXT_LINES); j <= Math.min(lines.length - 1, i + CONTEXT_LINES); j++) keep.add(j);
  });
  const out: string[] = [];
  let last = -2;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (i !== last + 1 && out.length > 0) out.push('…');
    out.push(lines[i]!);
    last = i;
  }
  return out.join('\n');
}

interface Extracted {
  text: string;
  /** `<iframe>`s met on the way, in order; the text holds a marker for each. */
  frames: Element[];
  notRead: string[];
}

/**
 * The text of an element the way a person reads it. `innerText` alone loses
 * the text of images, frames and shadow roots, and separates the cells of a
 * table with tabs that look like spaces, so an empty cell shifts the row.
 * Runs in the page: no reference to anything outside it.
 */
function extractInPage(root: Element): Extracted {
  const frames: Element[] = [];
  const notRead: string[] = [];
  const parts: string[] = [];
  const push = (s: string): void => {
    parts.push(s);
  };
  const one = (s: string): string => s.replace(/\s+/g, ' ').trim();
  const childrenOf = (el: Element): Iterable<Node> => {
    if (el.shadowRoot) return el.shadowRoot.childNodes;
    if (el instanceof HTMLSlotElement) {
      const assigned = el.assignedNodes();
      if (assigned.length > 0) return assigned;
    }
    return el.childNodes;
  };
  const inner = (el: Element): string => {
    const mark = parts.length;
    for (const c of childrenOf(el)) visit(c, el, false);
    return one(parts.splice(mark).join(''));
  };
  const visit = (node: Node, parent: Element, pre: boolean): void => {
    if (node instanceof Text) {
      if (getComputedStyle(parent).visibility !== 'visible') return;
      push(pre ? node.data : node.data.replace(/[\s]+/g, ' '));
      return;
    }
    if (!(node instanceof Element)) return;
    const tag = node.localName;
    if (/^(?:script|style|noscript|template|head|title|datalist)$/.test(tag)) return;
    const style = getComputedStyle(node);
    // `display: contents` has no box and still shows its children.
    if (style.display !== 'contents' && !node.checkVisibility()) return;
    if (tag === 'br') return push('\n');
    if (tag === 'hr') return push('\n');
    if (tag === 'img' || (tag === 'input' && (node as HTMLInputElement).type === 'image')) {
      const alt = one(node.getAttribute('alt') ?? '');
      if (alt !== '' && style.visibility === 'visible') push(` [image: ${alt}] `);
      return;
    }
    if (tag === 'svg') {
      const label = one(node.getAttribute('aria-label') ?? node.querySelector('title')?.textContent ?? '');
      if (label !== '' && node.getAttribute('aria-hidden') !== 'true') push(` [image: ${label}] `);
      return;
    }
    if (tag === 'canvas') {
      const label = one(node.getAttribute('aria-label') ?? node.textContent ?? '');
      notRead.push(`canvas${label === '' ? '' : ` ${label}`}`);
      return;
    }
    if (tag === 'iframe' || tag === 'frame') {
      const box = node.getBoundingClientRect();
      if (box.width < 2 || box.height < 2) return;
      frames.push(node);
      push(`\n\u0001${frames.length - 1}\u0001\n`);
      return;
    }
    if (tag === 'select') {
      push(` ${Array.from((node as HTMLSelectElement).selectedOptions, (o) => one(o.label)).join(', ')} `);
      return;
    }
    // A field's value is the view's business; as text it would pass for the page's.
    if (tag === 'input' || tag === 'textarea') return;
    if (tag === 'tr' || node.getAttribute('role') === 'row') {
      const cells = Array.from(node.querySelectorAll('td,th,[role=cell],[role=gridcell],[role=columnheader],[role=rowheader]')).filter(
        (c) => c.closest('tr,[role=row]') === node && c.checkVisibility(),
      );
      if (cells.length > 0) {
        push('\n');
        push(cells.map((c) => inner(c) || '—').join(' | '));
        push('\n');
        return;
      }
    }
    const keep = /^(?:pre|break-spaces)/.test(style.whiteSpace);
    // Unlike inline text, two blocks side by side are not one phrase.
    const gap = /^(?:inline|contents|none)/.test(style.display) ? (style.display === 'inline' || style.display === 'contents' ? '' : ' ') : '\n';
    const paragraph = tag === 'p' || /^h[1-6]$/.test(tag);
    push(gap);
    if (paragraph) push('\n');
    for (const c of childrenOf(node)) visit(c, node, keep);
    push(gap);
    if (paragraph) push('\n');
  };
  const rootTag = root.localName;
  if ((rootTag === 'input' || rootTag === 'textarea') && (root as HTMLInputElement).type !== 'password') push((root as HTMLInputElement).value);
  else visit(root, root.parentElement ?? root, false);
  return { text: parts.join(''), frames, notRead };
}

const MAX_FRAME_DEPTH = 3;

async function extract(locator: Locator, timeout: number, depth: number): Promise<{ text: string; notRead: string[] }> {
  const result = await locator.evaluateHandle(extractInPage, undefined, { timeout });
  try {
    const { text, notRead } = await result.evaluate((r) => ({ text: r.text, notRead: r.notRead }));
    const list = await result.getProperty('frames');
    const frames = await list.getProperties();
    const inside = new Map<number, string>();
    for (const [index, handle] of frames) {
      const element = handle.asElement();
      if (element === null) continue;
      const name = ((await element.getAttribute('title')) ?? (await element.getAttribute('name')) ?? '').trim();
      const frame = depth < MAX_FRAME_DEPTH ? await element.contentFrame() : null;
      try {
        if (frame === null) throw new Error('no frame');
        const child = await extract(frame.locator('body'), Math.min(timeout, 3000), depth + 1);
        if (child.text.trim() !== '') inside.set(Number(index), `[frame${name === '' ? '' : `: ${name}`}]\n${child.text}\n[end of frame]`);
        notRead.push(...child.notRead);
      } catch {
        notRead.push(`frame${name === '' ? '' : ` ${name}`}`);
      }
    }
    // eslint-disable-next-line no-control-regex
    return { text: text.replace(/\u0001(\d+)\u0001/g, (_, i: string) => inside.get(Number(i)) ?? ''), notRead };
  } finally {
    await result.dispose();
  }
}

export async function readText(page: Page, opts: ReadOptions = {}): Promise<ReadResult> {
  const timeout = opts.timeoutMs ?? 10_000;
  let region: string;
  let raw: string;
  const notRead: string[] = [];
  const take = async (locator: Locator): Promise<string> => {
    const got = await extract(locator, timeout, 0);
    notRead.push(...got.notRead);
    return got.text;
  };

  if (opts.locator) {
    region = 'element';
    raw = await take(opts.locator.first());
  } else {
    const wanted = regionName(opts.region ?? 'main');
    const tree = (await page.ariaSnapshotJSON({ mode: 'ai' })) as unknown as AriaNode[];
    const roots = wanted === 'page' ? [] : regionRoots(tree, wanted);
    if (roots.length > 0) {
      region = wanted;
      const parts: string[] = [];
      for (const root of roots) parts.push(await take(page.locator(`aria-ref=${root.ref!}`)));
      raw = parts.join('\n\n');
    } else if (wanted === 'page' || opts.region === undefined) {
      region = 'page';
      raw = await take(page.locator('body'));
    } else {
      const names = [...new Set(Object.values(LANDMARK_REGION))].filter((r) => regionRoots(tree, r).length > 0);
      throw new RastroError(`no ${wanted} region on this page`, `it has: ${[...names, 'page'].join(', ')}`);
    }
  }

  return { ...finishText(normalizeText(raw), region, opts), notRead };
}

/** `find` and `max`, the same for whatever text was read. */
export function finishText(full: string, region: string, opts: Pick<ReadOptions, 'find' | 'max'>): ReadResult {
  let text = full;
  if (opts.find) {
    text = filterLines(text, opts.find);
    if (text === '') throw new RastroError(`"${opts.find}" is not in the ${region} text`, `try ${region === 'page' ? '' : '--region page, or '}rastro read with no --find`);
  }
  const max = opts.max ?? DEFAULT_READ_MAX;
  const chars = text.length;
  const truncated = chars > max;
  if (truncated) {
    text = `${text.slice(0, max)}\n… ${chars - max} more characters cut; narrow it with --find <text>, --ref <ref> or a raised --max`;
  }
  return { text, region, chars, truncated, notRead: [] };
}
