// Path segments that are names rather than structure (`/tag/love/`,
// `/author/Jane-Austen`) look like any other word, so they are learned from
// the links a flood sees: when enough sibling links differ in one segment and
// agree on the rest, that segment MAY be a variable. Whether it is one is
// decided by looking: the coordinator visits a few members and pins the family
// as literal (`pin`) when their screens differ (`/admin/users`, `/admin/orders`).

import { hashRoute, routeParams, screenPath, templatePath } from './state.ts';

/** Distinct values a segment needs before it counts as a candidate variable.
 * An application's menu rarely has more; a catalogue always does. Below it
 * every sibling is visited, which costs a dozen activations at most. */
const MIN_VALUES = 13;

interface Parts {
  host: string;
  /** Path segments, then `?k=v` route parameters. */
  segments: string[];
  hashRoute: string;
}

function split(url: string): Parts | undefined {
  try {
    const u = new URL(url);
    return { host: u.host, segments: [...templatePath(u.pathname).split('/'), ...routeParams(u).map((r) => `?${r}`)], hashRoute: hashRoute(u) };
  } catch {
    return undefined;
  }
}

function restKey(host: string, segments: string[], i: number): string {
  const trimmed = segments.length > 1 && segments[segments.length - 1] === '' ? segments.slice(0, -1) : segments;
  return `${host}|${trimmed.map((s, j) => (j === i ? (s.startsWith('?') ? `${s.split('=')[0]!}=*` : '*') : s)).join('/')}`;
}

export class PathLearner {
  private readonly values = new Map<string, Set<string>>();
  /** Families that looking proved to be different screens; kept in the map, so
   * that a resume does not have to find out again. */
  readonly pinned: Set<string>;

  constructor(pinned: Iterable<string> = []) {
    this.pinned = new Set(pinned);
  }

  observe(url: string): void {
    const parts = split(url);
    if (!parts) return;
    const { host, segments } = parts;
    segments.forEach((seg, i) => {
      if (seg === '' || seg === '{id}') return;
      if (!seg.startsWith('?') && !segments.some((s, j) => j !== i && s !== '' && s !== '{id}')) return;
      const key = restKey(host, segments, i);
      let set = this.values.get(key);
      if (!set) this.values.set(key, (set = new Set()));
      if (set.size < MIN_VALUES) set.add(seg);
    });
  }

  /** The members of this family are different screens: never fold it again. */
  pin(url: string): void {
    const parts = split(url);
    if (!parts) return;
    parts.segments.forEach((_s, i) => {
      const key = restKey(parts.host, parts.segments, i);
      if ((this.values.get(key)?.size ?? 0) >= MIN_VALUES) this.pinned.add(key);
    });
  }

  /** A screen's `host/path`: ids and learned slugs folded, `index.html` dropped. */
  template(url: string): string {
    return this.render(url, true);
  }

  /** The same without learned slugs: which page this is, exactly. */
  literal(url: string): string {
    return this.render(url, false);
  }

  private render(url: string, fold: boolean): string {
    const parts = split(url);
    if (!parts) return url;
    const segments = fold ? this.fold(parts.host, parts.segments) : parts.segments;
    const path = segments.filter((s) => !s.startsWith('?')).join('/') || '/';
    return `${parts.host}${screenPath(path)}${segments.filter((s) => s.startsWith('?')).join('')}${parts.hashRoute}`;
  }

  /** Path only (for endpoints, which keep their host apart). */
  templatePath(host: string, pathname: string): string {
    return this.fold(host, templatePath(pathname).split('/')).join('/') || '/';
  }

  private fold(host: string, segments: string[]): string[] {
    return segments.map((seg, i) => {
      const key = restKey(host, segments, i);
      if (this.pinned.has(key) || (this.values.get(key)?.size ?? 0) < MIN_VALUES) return seg;
      return seg.startsWith('?') ? `${seg.split('=')[0]!}={slug}` : '{slug}';
    });
  }
}
