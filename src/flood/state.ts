// What makes two page states "the same screen" for a flood, and how an element
// is named so it survives a reload. Pure: the worker and the coordinator both
// use it, and tests drive it without a browser.

import { createHash } from 'node:crypto';
import type { ViewItem } from '../perception/view.ts';

/** Path segments that are ids rather than structure. */
const ID_SEGMENT = /^(?:\d+|(?=[^\d]*\d)[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** Opaque tokens (nanoid, ULID, base64url): long, at least two digits, and not
 * words joined by hyphens. Length alone is no evidence: `politica-de-privacidad`
 * and `getNotificationPreferences` are 20+ characters of plain structure. */
function isOpaque(segment: string): boolean {
  if (!/^[A-Za-z0-9_-]{20,}$/.test(segment) || (segment.match(/\d/g) ?? []).length < 2) return false;
  return segment.split(/[-_]/).filter((w) => /^[a-z]{3,}$/i.test(w)).length < 2;
}

/** `https://shop.test/orders/123?page=2#x` → `shop.test/orders/{id}`. Query
 * values and the fragment do not create new states; hash routes (`#/cart`)
 * do, since a hash-routed app has nothing else to tell its screens apart. */
export function urlTemplate(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const path = screenPath(templatePath(parsed.pathname));
  return `${parsed.host}${path}${routeParams(parsed).map((r) => `?${r}`).join('')}${hashRoute(parsed)}`;
}

/** `#/cart/9`, `#!/cart`, and a bare `#cart` (the worker strips fragments that
 * are plain anchors of the page before this sees them). */
export function hashRoute(u: URL): string {
  const h = u.hash.slice(1);
  if (h === '' || (h.includes('=') && !/^!?\//.test(h))) return '';
  return `#${templatePath(h)}`;
}

const NOISE_PARAM = /^(?:utm_.*|gclid|fbclid|msclkid|ref|sort|order|orderby|dir|direction|limit|offset|per_?page|page_?size|q|query|search|s|lang|locale|hl|token|csrf.*|_.*|cb|callback|redirect.*|return.*|next|from|back)$/i;

/** Query parameters that pick a screen (`?page=clientes`, `?tab=pagos`):
 * worded values stay, numbers and ids do not (`?page=2` is the same screen). */
export function routeParams(u: URL): string[] {
  const out: string[] = [];
  for (const [k, v] of u.searchParams) {
    if (NOISE_PARAM.test(k) || !/^[\p{L}][\p{L}\d_./-]{0,40}$/u.test(v) || ID_SEGMENT.test(v) || isOpaque(v)) continue;
    out.push(`${k}=${v.toLowerCase()}`);
  }
  return [...new Set(out)].sort();
}

/** A segment that is an id becomes `{id}`; numbers inside a word become
 * `{n}` (`page-2.html` → `page-{n}.html`, `books_1` → `books_{n}`). */
function templateSegment(segment: string): string {
  if (segment === '') return segment;
  if (ID_SEGMENT.test(segment) || isOpaque(segment)) return '{id}';
  // An API version is structure: /v1 and /v2 are different APIs.
  if (/^v\d+$/i.test(segment)) return segment;
  return segment.replace(/%[0-9a-f]{2}|\d+/gi, (m) => (m.startsWith('%') ? m : '{n}'));
}

/** Letters instead of their bytes: the digits of `%D0%B4` are no number, and
 * folding them makes unrelated words equal. Anything that is not a letter or a
 * digit stays escaped, so a path cannot carry a sentence into the map. */
function readable(segment: string): string {
  try {
    return decodeURIComponent(segment).replace(/[^\p{L}\p{M}\p{N}._~!$&'()*+,;=:@-]/gu, (c) => encodeURIComponent(c));
  } catch {
    return segment;
  }
}

export function templatePath(pathname: string): string {
  return pathname.split('/').map((s) => templateSegment(readable(s))).join('/') || '/';
}

const INDEX_PAGE = /\/index\.(?:html?|php|aspx?|jsp)$/i;

/** For telling screens apart, `/dir/index.html` is `/dir/`. Endpoints keep
 * the path the browser actually asked for. */
export function screenPath(path: string): string {
  return path.replace(INDEX_PAGE, '/');
}

/** An endpoint's template: method-free, with the query's names (not values). */
export function endpointTemplate(url: string): { host: string; path: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { host: '', path: url };
  }
  const names = [...new Set([...parsed.searchParams.keys()])].sort();
  const query = names.length > 0 ? `?${names.map((n) => `${n}=`).join('&')}` : '';
  return { host: parsed.host, path: `${templatePath(parsed.pathname)}${query}` };
}

/** Names are compared lowercased, whitespace collapsed and digits folded, so a
 * counter («Carrito (3)») does not make a new element on every visit. */
export function normalizeName(name: string): string {
  return name.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim().replace(/\d+/g, '#').slice(0, 80);
}

export interface FloodElement {
  /** `role|name|region|ordinal`; stable across reloads, unlike a ref. */
  key: string;
  role: string;
  name: string;
  region: string;
  url?: string;
  disabled?: boolean;
  /** The ref in the snapshot this element was read from; valid only there. */
  ref: string;
}

export function elementKeys(items: ViewItem[]): FloodElement[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = `${item.role}|${normalizeName(item.name)}|${item.region}`;
    const ordinal = seen.get(base) ?? 0;
    seen.set(base, ordinal + 1);
    const el: FloodElement = { key: `${base}|${String(ordinal)}`, role: item.role, name: item.name, region: item.region, ref: item.ref };
    if (item.url !== undefined) el.url = item.url;
    if (item.disabled) el.disabled = true;
    return el;
  });
}

/**
 * A screen's structure: controls count by name; links count only by region
 * and order of magnitude, so two product pages with different related-product
 * links are alike, while a page that gained a form or a dialog is not.
 */
export function structureHash(elements: FloodElement[]): string {
  const controls: string[] = [];
  const links = new Map<string, number>();
  for (const el of elements) {
    if (el.role === 'link') links.set(el.region, (links.get(el.region) ?? 0) + 1);
    else controls.push(`${el.role}|${normalizeName(el.name)}|${el.region}`);
  }
  const linkSig = [...links.entries()].map(([region, n]) => `${region}:${String(Math.ceil(Math.log2(n + 1)))}`).sort();
  return createHash('sha256').update([...controls.sort(), ...linkSig].join('\n')).digest('hex').slice(0, 16);
}

/** The exact page a worker stands on: URL template plus structure. The
 * coordinator groups states more loosely (see PathLearner). */
export function stateHash(url: string, elements: FloodElement[], heading = ''): string {
  return createHash('sha256').update(`${urlTemplate(url)}\n${structureHash(elements)}\n${normalizeName(heading)}`).digest('hex').slice(0, 16);
}
