// What counts as a write and which places a list of rules covers. The one copy
// of both questions: the browser guard, the replayer, the HTTP runner and the
// person's policy all ask here, so they cannot drift apart.

import { RastroError } from '../core/types.ts';

// It lives with the replayer because `flow emit` copies that folder into clients.
export { isWrite as isWriteMethod } from '../link/runtime/template.ts';

/**
 * One entry of `--allow-write`:
 * - `shop.test`: the host and its subdomains, any port;
 * - `*.shop.test`: its subdomains only;
 * - `shop.test:8443`, `http://localhost:3000`: that port only (a pasted page
 *   address stands for its site: its scheme and path are not part of the rule);
 * - `POST shop.test/cart/**`: that method and path, on that exact host;
 * - `*`: everywhere.
 */
export interface Rule {
  /** `*` for every host. IPv6 keeps its brackets, as `URL.hostname` does. */
  host: string;
  scope: 'host' | 'site' | 'subdomains';
  port?: string;
  method?: string;
  /** Always starts with `/`; `*` is one segment, `**` any number of them. */
  path?: string;
}

/**
 * Suffixes where every name below belongs to somebody else. Not the whole
 * public suffix list (that is a 250 KB dependency to refuse a typo): the ones
 * people deploy to or are likely to write by mistake.
 */
const SHARED_SUFFIXES = new Set(
  (
    'com net org io dev app ai co edu gov mil info biz me tv es cl ar mx br pe uk us eu de fr it pt nl jp cn in au ca ru ch se no pl ' +
    'co.uk org.uk ac.uk gov.uk com.au net.au org.au com.br com.ar com.mx com.co com.pe com.es co.jp ne.jp co.kr co.in co.nz co.za com.cn com.tr gob.cl gob.ar gob.mx ' +
    'github.io gitlab.io pages.dev workers.dev vercel.app netlify.app herokuapp.com web.app firebaseapp.com onrender.com fly.dev surge.sh ' +
    'azurewebsites.net cloudfront.net amazonaws.com s3.amazonaws.com appspot.com run.app repl.co replit.app glitch.me ngrok.io ngrok.app ngrok-free.app ' +
    'trycloudflare.com blogspot.com wordpress.com myshopify.com wixsite.com webflow.io readthedocs.io'
  ).split(' '),
);

const METHOD = /^([A-Za-z]+)\s+(\S.*)$/;

function splitAuthority(authority: string): { host: string; port: string | undefined } | undefined {
  const m = /^(\[[0-9a-f:.]+\]|[^:[\]]*)(?::(\d+))?$/i.exec(authority);
  if (!m) return undefined;
  return { host: m[1]!, port: m[2] };
}

/** The form browsers report: lower case, punycode, no trailing dot. */
function canonicalHost(host: string): string | undefined {
  const bare = host.replace(/\.$/, '');
  if (bare === '' || /[\s/?#@*%]/.test(bare)) return undefined;
  try {
    return new URL(`http://${bare}/`).hostname;
  } catch {
    return undefined;
  }
}

/** Reads one entry, or says what is wrong with it. */
export function readRule(raw: string): Rule | { problem: string } {
  const entry = raw.trim();
  if (entry === '') return { problem: 'it is empty' };
  if (entry === '*') return { host: '*', scope: 'site' };

  const withMethod = METHOD.exec(entry);
  const method = withMethod?.[1]?.toUpperCase();
  let rest = withMethod?.[2] ?? entry;
  if (/\s/.test(rest)) return { problem: 'write one site per entry, or "POST shop.test/path/**"' };

  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest)?.[1]?.toLowerCase();
  if (scheme !== undefined) {
    if (!/^(?:https?|wss?)$/.test(scheme)) return { problem: `${scheme}: addresses have no host to allow` };
    rest = rest.slice(scheme.length + 3);
  }
  const cut = rest.search(/[/?#]/);
  const authority = cut === -1 ? rest : rest.slice(0, cut);
  const path = cut !== -1 && rest[cut] === '/' ? rest.slice(cut).split(/[?#]/, 1)[0]! : undefined;

  const parts = splitAuthority(authority);
  if (!parts) return { problem: 'it is not a host' };
  const wildcard = parts.host.startsWith('*.');
  if (parts.host === '*' && (method !== undefined || path !== undefined)) {
    return { host: '*', scope: 'site', ...(method ? { method } : {}), ...(path && path !== '/' ? { path } : {}) };
  }
  const host = canonicalHost(wildcard ? parts.host.slice(2) : parts.host);
  if (host === undefined) return { problem: 'it is not a host' };
  if (SHARED_SUFFIXES.has(host)) return { problem: `${host} is shared by unrelated sites; name the one you mean, like shop.${host}` };

  // A path only narrows when it was written as a rule. A page address pasted
  // from the browser means its site: nobody expects `/checkout` to be the only
  // place that site may post to.
  const narrows = path !== undefined && path !== '/' && (method !== undefined || path.includes('*'));
  // `intranet` must not cover every host ending in `.intranet`; `localhost` may.
  const single = !host.includes('.') && host !== 'localhost';
  const rule: Rule = { host, scope: wildcard ? 'subdomains' : narrows || single || host.startsWith('[') || /^[\d.]+$/.test(host) ? 'host' : 'site' };
  if (parts.port !== undefined) rule.port = parts.port;
  if (method !== undefined) rule.method = method;
  if (narrows) rule.path = path;
  return rule;
}

/** Entries a person or an agent typed: a wrong one is an error, never a rule that silently matches nothing. */
export function parseRules(entries: readonly string[], flag: string): Rule[] {
  return entries.map((raw) => {
    const rule = readRule(raw);
    if ('problem' in rule) {
      throw new RastroError(`${flag}: cannot use «${raw.replace(/[«»]/g, '')}»: ${rule.problem}`, 'examples: shop.test · localhost:3000 · *.shop.test · "POST shop.test/cart/**"');
    }
    return rule;
  });
}

/** The sites a stored secret belongs to: a login page is a site, not a method or a path. */
export function parseSecretHosts(entries: readonly string[], flag: string): void {
  for (const [i, rule] of parseRules(entries, flag).entries()) {
    if (rule.method !== undefined || rule.path !== undefined) throw new RastroError(`${flag}: «${entries[i]!.replace(/[«»]/g, '')}» names a method or a path; a secret is tied to a site`, 'examples: shop.test · login.shop.test · localhost:3000');
  }
}

/** Rules already checked when they were set; what does not parse matches nothing. */
function usable(entries: readonly string[]): Rule[] {
  return entries.map(readRule).filter((r): r is Rule => !('problem' in r));
}

function hostMatches(rule: Rule, host: string): boolean {
  if (rule.host === '*') return true;
  if (rule.scope !== 'subdomains' && host === rule.host) return true;
  return rule.scope !== 'host' && host.endsWith(`.${rule.host}`);
}

function pathRegex(pattern: string): RegExp {
  const source = pattern
    .split(/(\*\*|\*)/)
    .map((part) => (part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  // `/cart/**` is the cart too, not only what hangs from it.
  return new RegExp(`^${source.replace(/\/\.\*$/, '(?:/.*)?')}$`);
}

function portOf(url: URL): string {
  return url.port || (/^(?:https|wss):$/.test(url.protocol) ? '443' : '80');
}

function ruleMatches(rule: Rule, method: string, url: URL): boolean {
  const host = url.hostname.replace(/\.$/, '');
  if (!host || !hostMatches(rule, host)) return false;
  if (rule.port !== undefined && rule.port !== portOf(url)) return false;
  if (rule.method !== undefined && rule.method !== method.toUpperCase()) return false;
  if (rule.path === undefined) return true;
  // `/cart/%2e%2e/admin` is `/admin` to many servers: a path rule never vouches for it.
  if (/%2e|%2f|%5c/i.test(url.pathname)) return false;
  return pathRegex(rule.path).test(url.pathname);
}

function toUrl(url: string | URL): URL | undefined {
  if (url instanceof URL) return url;
  return URL.canParse(url) ? new URL(url) : undefined;
}

/** Whether `method url` is covered by the list. */
export function requestAllowed(method: string, url: string | URL, list: readonly string[]): boolean {
  const target = toUrl(url);
  return target !== undefined && usable(list).some((rule) => ruleMatches(rule, method, target));
}

/**
 * Whether anything may be sent to `host`, for callers that know no more than
 * the host. A rule that depends on the method or the path cannot be judged
 * from here, so it does not count.
 */
export function hostAllowed(host: string, list: readonly string[]): boolean {
  const parts = splitAuthority(host.trim());
  const name = parts && canonicalHost(parts.host);
  if (name === undefined) return list.includes('*');
  return usable(list).some((rule) => rule.method === undefined && rule.path === undefined && hostMatches(rule, name) && (rule.port === undefined || parts!.port === undefined || rule.port === parts!.port));
}

/** Whether everything `asked` lets through is inside `ceiling`. False when unsure. */
export function ruleWithin(asked: Rule, ceiling: Rule): boolean {
  if (ceiling.host !== '*') {
    if (asked.host === '*') return false;
    const same = asked.host === ceiling.host;
    const below = asked.host.endsWith(`.${ceiling.host}`);
    const wide = asked.scope !== 'host';
    const inside =
      ceiling.scope === 'host' ? same && !wide
      : ceiling.scope === 'site' ? same || below
      : below || (same && asked.scope === 'subdomains');
    if (!inside) return false;
  }
  if (ceiling.port !== undefined && ceiling.port !== asked.port) return false;
  if (ceiling.method !== undefined && ceiling.method !== asked.method) return false;
  if (ceiling.path === undefined || ceiling.path === asked.path) return true;
  if (asked.path === undefined || !ceiling.path.endsWith('/**') || ceiling.path.slice(0, -3).includes('*')) return false;
  return asked.path.startsWith(ceiling.path.slice(0, -2));
}

/** The entries of `asked` that go past `ceiling`. No ceiling, nothing does. */
export function beyond(asked: readonly string[], ceiling: readonly string[] | undefined): string[] {
  if (ceiling === undefined) return [];
  const limits = usable(ceiling);
  return asked.filter((entry) => {
    const rule = readRule(entry);
    return 'problem' in rule || !limits.some((limit) => ruleWithin(rule, limit));
  });
}

/** What to print for a place that was refused: ready to be typed back as a rule. */
export function placeOf(url: string): string {
  return URL.canParse(url) ? new URL(url).host : '';
}
