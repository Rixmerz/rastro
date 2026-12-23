// Which servers belong to a flood. Not "the same domain": the workers carry the
// person's cookies, and `hr.example.com` is another application than
// `app.example.com`. So it is the start page's own server, with and without
// `www.`, plus whatever `--hosts` names.

export interface HostRule {
  /** `shop.test`, `shop.test:8080` or `*.shop.test`. */
  host: string;
  /** Undefined: whatever port the scheme defaults to. */
  port: string | undefined;
  wildcard: boolean;
}

export type SiteHosts = HostRule[];

export function parseHostRule(text: string): HostRule | undefined {
  const m = /^(\*\.)?(\[[0-9a-f:.]+\]|[a-z0-9_-]+(?:\.[a-z0-9_-]+)*)(?::(\d{1,5}))?$/i.exec(text.trim());
  if (!m) return undefined;
  return { host: m[2]!.toLowerCase(), port: m[3], wildcard: m[1] !== undefined };
}

export function siteHosts(seedUrl: string, extra: string[] = []): SiteHosts {
  const u = new URL(seedUrl);
  const port = u.port === '' ? undefined : u.port;
  const bare = u.hostname.replace(/^www\./, '');
  const rules: SiteHosts = [{ host: bare, port, wildcard: false }];
  // Not for an address or a bare name: `www.127.0.0.1` is nobody.
  if (/[a-z]/i.test(bare) && bare.includes('.')) rules.push({ host: `www.${bare}`, port, wildcard: false });
  for (const text of extra) {
    const rule = parseHostRule(text);
    if (rule) rules.push(rule);
  }
  return rules;
}

/** `shop.test:8080`; what the rate limiter, robots.txt and the map go by. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

export function inSite(url: string, hosts: SiteHosts): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const port = u.port === '' ? undefined : u.port;
  return hosts.some((r) => r.port === port && matches(r, u.hostname));
}

function matches(rule: HostRule, hostname: string): boolean {
  return hostname === rule.host || (rule.wildcard && hostname.endsWith(`.${rule.host}`));
}

/** Would the browser send this cookie to `hostname`? */
export function cookieGoesTo(cookieDomain: string, hostname: string): boolean {
  const domain = cookieDomain.toLowerCase();
  const bare = domain.replace(/^\./, '');
  return hostname === bare || (domain.startsWith('.') && hostname.endsWith(`.${bare}`));
}

/** A cookie some host of the flood receives (`.shop.test` for `app.shop.test`,
 * `api.shop.test`'s own when it is in `hostnames`). Cookies know no ports. */
export function cookieForSite(cookieDomain: string, hosts: SiteHosts, hostnames: Iterable<string> = []): boolean {
  if (hosts.some((r) => cookieGoesTo(cookieDomain, r.host) || (r.wildcard && matches(r, cookieDomain.replace(/^\./, '').toLowerCase())))) return true;
  for (const h of hostnames) if (cookieGoesTo(cookieDomain, h)) return true;
  return false;
}
