// robots.txt as RFC 9309 reads it. Pure, and linear in the rules and the path:
// the file is written by the site, and a pattern of wildcards must not be able
// to stall the flood.

/** The name robots.txt groups may address, and what the request says it is. */
export const ROBOTS_AGENT = 'rastro';
/** What a crawler must at least parse (RFC 9309, 2.5). */
export const ROBOTS_MAX_BYTES = 512 * 1024;

export interface RobotsRule {
  allow: boolean;
  pattern: string;
}

export type RobotsCheck = (path: string) => boolean;

/** Rules for us: the groups that name `rastro`, or else those for `*`. */
export function robotsRules(text: string, agent = ROBOTS_AGENT): RobotsRule[] {
  const own: RobotsRule[] = [];
  const any: RobotsRule[] = [];
  let named = false;
  let mine = false;
  let everyone = false;
  let lastWasAgent = false;
  for (const raw of text.slice(0, ROBOTS_MAX_BYTES).split(/\r\n|\r|\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const colon = line.indexOf(':');
    if (colon < 1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === 'user-agent') {
      if (!lastWasAgent) mine = everyone = false;
      const product = /^[a-z_-]+/i.exec(value)?.[0].toLowerCase();
      if (value === '*') everyone = true;
      if (product === agent) mine = named = true;
      lastWasAgent = true;
      continue;
    }
    if (field !== 'disallow' && field !== 'allow') continue; // Sitemap, Crawl-delay: they end no group
    lastWasAgent = false;
    if (value === '') continue;
    const rule = { allow: field === 'allow', pattern: canonical(value) };
    if (mine) own.push(rule);
    if (everyone) any.push(rule);
  }
  return named ? own : any;
}

/** `%7Eana` and `~ana` are one path; an escaped slash stays escaped. */
function canonical(path: string): string {
  return path
    .replace(/[^\x21-\x7e]+/gu, (s) => encodeURIComponent(s))
    .replace(/%([0-9a-f]{2})/gi, (all, hex: string) => {
      const c = String.fromCharCode(parseInt(hex, 16));
      return /[A-Za-z0-9._~-]/.test(c) ? c : all.toUpperCase();
    });
}

/** `*` matches anything, a final `$` the end; the rest is a prefix. Greedy with
 * one step back: no pattern costs more than its length times the path's. */
export function robotsMatch(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  const first = parts[0]!;
  if (!path.startsWith(first)) return false;
  let at = first.length;
  if (parts.length === 1) return !anchored || at === path.length;
  for (const part of parts.slice(1, anchored ? -1 : undefined)) {
    const found = path.indexOf(part, at);
    if (found === -1) return false;
    at = found + part.length;
  }
  if (!anchored) return true;
  const last = parts[parts.length - 1]!;
  return path.length - last.length >= at && path.endsWith(last);
}

/** The longest matching rule wins, `allow` on a tie; no rule allows. */
export function robotsCheck(rules: RobotsRule[]): RobotsCheck {
  return (path) => {
    const wanted = canonical(path);
    let best: RobotsRule | undefined;
    for (const r of rules) {
      if (best && (r.pattern.length < best.pattern.length || (r.pattern.length === best.pattern.length && !r.allow))) continue;
      if (robotsMatch(r.pattern, wanted)) best = r;
    }
    return best?.allow ?? true;
  };
}

/** What fetching robots.txt gave: an HTTP answer, or a failure to get one. */
export type RobotsAnswer = { status: number; text: string } | { error: string };

/** A 4xx means there are no rules; a 5xx or no answer means the site cannot say
 * what it forbids, and then everything is. `unavailable` is why, for the map. */
export function robotsFrom(answer: RobotsAnswer): { rules: RobotsRule[]; unavailable?: string } {
  const everything: RobotsRule[] = [{ allow: false, pattern: '/' }];
  if ('error' in answer) return { rules: everything, unavailable: answer.error };
  if (answer.status >= 500 || answer.status === 429) return { rules: everything, unavailable: `HTTP ${String(answer.status)}` };
  if (answer.status >= 300) return { rules: [] };
  return { rules: robotsRules(answer.text) };
}
