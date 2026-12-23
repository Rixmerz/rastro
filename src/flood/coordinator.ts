// The script that pours: one shared frontier, N worker sessions draining it
// shallowest-first, a per-host rate every worker obeys, and the map that
// grows as the water rises. No model anywhere in the loop.

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RpcMethod, RpcResult } from '../core/types.ts';
import { RastroError } from '../core/types.ts';
import { ensurePrivateDir, sessionPaths } from '../core/paths.ts';
import { loadProxy, proxyUrl, sessionFetch } from '../core/proxy.ts';
import { Frontier, type FloodItem } from './frontier.ts';
import { HostLimiter, parseRetryAfter, realClock, type Clock } from './rate.ts';
import { denyReason, isIncluded } from './policy.ts';
import { dangerInUrl } from './danger.ts';
import { hostOf, inSite, siteHosts, type SiteHosts } from './hosts.ts';
import { ROBOTS_AGENT, ROBOTS_MAX_BYTES, robotsCheck, robotsFrom, type RobotsAnswer, type RobotsCheck, type RobotsRule } from './robots.ts';
import { PathLearner } from './templates.ts';
import { normalizeName, screenPath } from './state.ts';
import { addEndpoint, formatMapMd, isEndpoint, mergeEndpoints, newMap, summaryLine, type FloodLimits, type FloodMap, type MapElement, type MapState, type PathOf, type Trigger } from './map.ts';
import type { SeedState, StateView, StepRequest, StepResult } from './protocol.ts';
import type { WorkerProcesses } from './workers.ts';
import { quote } from '../format/text.ts';
import { VERSION } from '../version.ts';

export type CallFn = (
  session: string,
  method: RpcMethod,
  params: Record<string, unknown>,
  opts?: { timeoutMs?: number; spawn?: boolean },
) => Promise<RpcResult>;

export interface FloodOptions extends FloodLimits {
  name: string;
  url: string;
  /** Session whose cookies and storage the workers start with. */
  session: string;
  dir: string;
  mdBudget: number;
  quietMs?: number;
  /** Per-action timeout inside a worker. */
  actionTimeoutMs: number;
}

export interface FloodDeps {
  call: CallFn;
  clock?: Clock;
  /** robots.txt fetcher. */
  fetchRobots?: (url: string) => Promise<RobotsAnswer>;
  log?: (line: string) => void;
  /** The worker sessions as processes; without it they are only told to close. */
  workers?: WorkerProcesses;
  /** Floods running on this host, this one included. */
  sharers?: (host: string) => number;
}

export interface ResumeFrom {
  map: FloodMap;
  /** Only re-flood below this state. */
  from?: string;
}

const TEXT_ROLES = new Set(['textbox', 'searchbox', 'spinbutton']);
/** Regions whose controls repeat on every page: activated once per flood. */
const CHROME_REGIONS = new Set(['header', 'nav', 'footer']);
const BOT_BLOCKS = new Set(['captcha', 'bot-block', '2fa']);
const SEED = 'seed';
/** A worker closes itself when nobody talks to it for this long; a waiting
 * coordinator says it is alive a few times in between. */
const LEASE_MS = 120_000;
const KEEP_MS = 30_000;
/** How long a step in flight may still run after a stop. */
const STOP_GRACE_MS = 5_000;
/** Tries for an address that fails for reasons that pass (a 503, a reset). */
const TRIES = 3;
/** Failures like that in a row, from every worker, before giving a host up. */
const HOST_FAILURES = 8;

function limitsOf(o: FloodOptions): FloodLimits {
  return {
    depth: o.depth,
    budget: o.budget,
    timeMs: o.timeMs,
    workers: o.workers,
    rate: o.rate,
    concurrency: o.concurrency,
    ignoreRobots: o.ignoreRobots,
    skip: o.skip,
    include: o.include,
    fill: o.fill,
    hosts: o.hosts,
  };
}

export function workerName(flood: string, i: number): string {
  return `flood-${flood}-w${String(i)}`;
}

export function mapPaths(dir: string): { json: string; md: string; stop: string; pid: string; log: string } {
  return { json: join(dir, 'map.json'), md: join(dir, 'map.md'), stop: join(dir, 'stop'), pid: join(dir, 'pid'), log: join(dir, 'flood.log') };
}

export function readMap(dir: string): FloodMap {
  const file = mapPaths(dir).json;
  if (!existsSync(file)) throw new RastroError(`no flood map in ${dir}`, 'run rastro flood <url> --name <name> first');
  let map: Partial<FloodMap>;
  try {
    map = JSON.parse(readFileSync(file, 'utf8')) as Partial<FloodMap>;
  } catch {
    map = {};
  }
  if (!Array.isArray(map.states) || !Array.isArray(map.endpoints) || map.seed === undefined) {
    throw new RastroError(`the flood map in ${dir} is damaged`, 'delete it with rastro flood rm <name>, or map again with --force');
  }
  return map as FloodMap;
}

async function defaultFetchRobots(url: string, session: string): Promise<RobotsAnswer> {
  try {
    const res = await sessionFetch(sessionPaths(session))(url, { signal: AbortSignal.timeout(5_000), redirect: 'follow', headers: { 'user-agent': `${ROBOTS_AGENT}/${VERSION}` } });
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (res.ok && res.body) {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= ROBOTS_MAX_BYTES) break;
      }
    }
    return { status: res.status, text: Buffer.concat(chunks).toString('utf8') };
  } catch (err) {
    const cause = err instanceof Error && err.cause instanceof Error ? (err.cause as NodeJS.ErrnoException).code ?? err.cause.message : undefined;
    return { error: cause ?? (err instanceof Error ? err.message : String(err)) };
  }
}

/** Links that differ in one learned slug. `SAMPLES` of them are visited; if
 * their screens differ the family is no family and the rest are queued. */
interface Family {
  samples: Set<string>;
  members: Set<string>;
  waiting: { state: string; key: string; url: string; depth: number }[];
  verdict?: 'same';
}
const SAMPLES = 3;
/** Nameless controls and numbered ones (`Trimestre 1`, `Trimestre 2`) tried per screen. */
const MAX_ALIKE = 8;

interface Worker {
  /** Its browser died and does not come back: it stops taking work. */
  dead?: boolean;
  name: string;
  /** Its session is gone: import the seed's before its next step. */
  reseed?: boolean;
  /** Origins whose robots.txt it already has. */
  robots: Set<string>;
  /** Hash of the state its page is in, when known. */
  current?: string;
}

type Neighbours = Map<string, string>;

/** For every control, the ones before and after it in its region. */
function neighbours(els: { key: string; role: string; region: string }[]): Neighbours {
  const out: Neighbours = new Map();
  const last = new Map<string, string>();
  for (const el of els) {
    if (el.role === 'link') continue;
    const before = last.get(el.region);
    if (before !== undefined) out.set(before, `${out.get(before) ?? '>'}${el.key}`);
    out.set(el.key, `${before ?? ''}>`);
    last.set(el.region, el.key);
  }
  return out;
}

/** The page behind a template or literal: no route-like query, no fragment
 * other than a real route (`#/x`, `#!/x`). */
function pageOf(template: string): string {
  return template.replace(/#(?!!?\/).*$/, '').replace(/\?[^#]*/, '');
}

/** What a template adds to its page: `?tab=pagos`, `#tag`. */
function extrasOf(template: string): string[] {
  const hash = /#(?!!?\/).*$/.exec(template)?.[0];
  const query = template.replace(/#.*$/, '').split('?').slice(1).map((q) => `?${q}`);
  return hash === undefined ? query : [...query, hash];
}

const extraName = (extra: string): string => (extra.startsWith('#') ? '#' : extra.split('=')[0]!);

/** Failures of the network or the server, not of the page: worth another try. */
function isPassing(error: string | undefined): boolean {
  return error !== undefined && /net::ERR_(?!BLOCKED_BY_CLIENT|ABORTED|INVALID|UNKNOWN_URL|UNSAFE)|NS_ERROR|Timeout \d+ms exceeded[^]*navigat|goto: Timeout/.test(error);
}

/** One address, however the link was written. */
function addressOf(url: string): string {
  const u = new URL(url);
  for (const k of [...u.searchParams.keys()]) if (/^(?:utm_.*|gclid|fbclid|msclkid|ref)$/i.test(k)) u.searchParams.delete(k);
  return `${u.host}${screenPath(u.pathname).replace(/\/$/, '')}${u.search}`;
}

class StopWaiting extends Error {}

class Flood {
  readonly map: FloodMap;
  private readonly frontier = new Frontier();
  private readonly limiter: HostLimiter;
  private readonly clock: Clock;
  private readonly log: (line: string) => void;
  private readonly fetchRobots: (url: string) => Promise<RobotsAnswer>;
  private readonly robots = new Map<string, Promise<RobotsCheck>>();
  /** The rules as read, for the workers' own guard. */
  private readonly robotsRules: Record<string, RobotsRule[]> = {};
  private readonly site: SiteHosts;
  /** Slugs learned from the links seen so far. */
  private readonly learner: PathLearner;
  private readonly pathOf: PathOf = (url) => {
    try {
      const u = new URL(url);
      const names = [...new Set([...u.searchParams.keys()])].sort();
      const query = names.length > 0 ? `?${names.map((n) => `${n}=`).join('&')}` : '';
      return { host: u.host, path: `${this.learner.templatePath(u.host, u.pathname)}${query}` };
    } catch {
      return { host: '', path: url };
    }
  };
  /** Exact pages already queued, and how each one looked once visited. */
  private readonly claimedPages = new Set<string>();
  private readonly visitedPages = new Set<string>();
  /** Every address seen for each page, to say how many were taken for one. */
  private readonly addresses = new Map<string, Set<string>>();
  private readonly byId = new Map<string, MapState>();
  /** `page?param` and `page#` seen to leave the screen as it was. */
  private readonly flatExtras = new Set<string>();
  private readonly looks = new Map<string, string>();
  /** Sibling links that may be one screen, by learned template. */
  private readonly families = new Map<string, Family>();
  /** `stateTemplate::key` of elements queued, and chrome keys flood-wide. */
  private readonly keyClaims = new Set<string>();
  private readonly hostBlocks = new Map<string, number>();
  private readonly hostFailures = new Map<string, number>();
  /** Who caused each worker action, for requests that arrive after its step. */
  private readonly causes = new Map<string, Trigger>();
  private readonly concealed = new Set<string>();
  private lastPressed: string | undefined;
  private reseeded = 0;
  private loginWall = false;
  private readonly reachFailures = new Map<string, number>();
  private readonly deadline: number;
  private inflight = 0;
  /** Activations taken but not finished, so N workers never overshoot the budget. */
  private inflightActivations = 0;
  private waiters: (() => void)[] = [];
  private stopReason: string | undefined;
  private spentBefore = 0;
  private lastSave = 0;
  private seedState: SeedState = { cookies: [], origins: [] };

  private readonly opts: FloodOptions;
  private readonly deps: FloodDeps;

  constructor(opts: FloodOptions, deps: FloodDeps, resume?: ResumeFrom) {
    this.opts = opts;
    this.deps = deps;
    this.clock = deps.clock ?? realClock;
    this.log = deps.log ?? (() => {});
    this.fetchRobots = deps.fetchRobots ?? ((url) => defaultFetchRobots(url, opts.session));
    this.site = siteHosts(opts.url, opts.hosts);
    this.learner = new PathLearner(resume?.map.learned?.distinct);
    for (const f of resume?.map.learned?.flat ?? []) this.flatExtras.add(f);
    this.limiter = new HostLimiter({ rate: opts.rate, concurrency: opts.concurrency, ...(deps.sharers ? { sharers: deps.sharers } : {}) }, this.clock);
    this.deadline = this.clock.now() + opts.timeMs;
    const workers = Array.from({ length: opts.workers }, (_, i) => workerName(opts.name, i + 1));
    if (resume) {
      this.map = resume.map;
      this.map.status = 'running';
      delete this.map.stopReason;
      delete this.map.finishedAt;
      this.map.limits = limitsOf(opts);
      this.map.workers = workers;
      delete this.map.warnings;
      this.restore(resume.from);
      // It never got to see the start page: begin again.
      if (this.map.states.length === 0 || this.map.states[0]!.login === true) this.frontier.push({ state: SEED, depth: 0, retries: 0 });
    } else {
      this.map = newMap(opts.name, opts.url, opts.session, limitsOf(opts), workers);
      this.frontier.push({ state: SEED, depth: 0, retries: 0 });
    }
  }

  // --- resume -------------------------------------------------------------

  private restore(from: string | undefined): void {
    // Learn first, with every link the last run saw: the folds must be the same.
    for (const s of this.map.states) {
      this.byId.set(s.id, s);
      for (const el of s.elements) if (el.url !== undefined && this.inSite(el.url)) this.learner.observe(el.url);
    }
    for (const u of this.map.concealed ?? []) this.concealed.add(u);
    const inside = from === undefined ? () => true : this.subtree(from);
    const keep: FloodMap['unexplored'] = [];
    const again = (state: MapState, key: string | undefined, depth: number): void => {
      const el = state.elements.find((e) => e.key === key);
      if (depth > this.opts.depth || !inside(state.id)) {
        keep.push({ state: state.id, depth, ...(key !== undefined ? { key } : {}) });
        if (el) el.outcome = 'pending';
        return;
      }
      if (state.status === 'unreachable') {
        state.status = 'ok';
        delete state.reason;
      }
      if (el) el.outcome = 'queued';
      const byUrl = el !== undefined && (el.region === 'hidden' || el.region === 'revealed') ? el.url : undefined;
      this.frontier.push({ state: state.id, depth, retries: 0, ...(key !== undefined ? { key } : {}), ...(byUrl !== undefined ? { visit: byUrl } : {}) });
    };
    for (const s of this.map.states) {
      this.visitedPages.add(this.learner.literal(s.url));
      const near = neighbours(s.elements);
      for (const el of s.elements) {
        const nav = this.navUrl(el, s);
        const goes = nav !== undefined && nav !== 'anchor' && this.inSite(nav);
        if (goes) this.noteAddress(nav);
        if (el.outcome === 'skipped:robots' && goes) this.recheck.push(() => this.retryForbidden(s, el, nav, again));
        if (el.dry === 'queued') this.frontier.push({ state: s.id, key: el.key, depth: s.depth, retries: 0, dry: true });
        if (el.outcome.startsWith('skipped:')) continue;
        if (goes) {
          this.claimedPages.add(this.learner.literal(nav));
          if (el.outcome === 'done') this.visitedPages.add(this.learner.literal(nav));
        } else this.keyClaims.add(this.claimKey(s, el, near));
        // Whatever the last run left half-way: queued when it died, or tried
        // while the site or the browser was down.
        if (['queued', 'pending', 'unreachable', 'error'].includes(el.outcome)) again(s, el.key, s.depth);
      }
    }
    for (const template of this.map.learned?.same ?? []) this.family(template).verdict = 'same';
    this.map.unexplored = keep;
    this.map.hosts = [];
    // What was spent stays in the stats; the budget is for this run.
    this.spentBefore = this.map.stats.activations;
  }

  /** Links robots.txt forbade last time: its rules, or the server that could
   * not say them, may have changed. */
  private readonly recheck: (() => Promise<void>)[] = [];

  private async retryForbidden(s: MapState, el: MapElement, nav: string, again: (s: MapState, key: string, depth: number) => void): Promise<void> {
    if (await this.robotsAllow(nav)) {
      if (this.claimPage(s, el.key, nav, s.depth) === 'claimed') again(s, el.key, s.depth);
      else el.outcome = 'skipped:duplicate-link';
    }
  }

  private subtree(root: string): (state: string) => boolean {
    const parents = new Map(this.map.states.map((s) => [s.id, s.parent]));
    return (state) => {
      for (let cur: string | undefined = state; cur !== undefined; cur = parents.get(cur)) {
        if (cur.toLowerCase() === root.toLowerCase()) return true;
      }
      return false;
    };
  }

  // --- states and elements ----------------------------------------------

  private findState(id: string): MapState | undefined {
    return this.byId.get(id);
  }

  private inSite(url: string): boolean {
    return inSite(url, this.site);
  }

  /** A state's identity: its URL template, slugs learned so far folded, and
   * its structure. When the URL did not change, the heading counts too: an app
   * that lives at one URL often draws the same buttons on every screen. */
  private sameScreen(a: { url: string; structure: string; heading?: string }, b: { url: string; structure: string; heading?: string }, navigated: boolean): boolean {
    if (a.structure !== b.structure) return false;
    const [ta, tb] = [this.learner.template(a.url), this.learner.template(b.url)];
    const heading = normalizeName(a.heading ?? '') === normalizeName(b.heading ?? '');
    // `config#tag` or `top?si=cpu` with the look of `config` or `top` pick no
    // screen: the URL only suggests a route, the screen decides.
    if (ta !== tb) return heading && pageOf(ta) === pageOf(tb);
    return navigated || heading;
  }

  /** Where a link goes, `anchor` when it stays on the page, undefined when it
   * is a control dressed as a link (`href="#"`, `javascript:`). */
  private navUrl(el: { role: string; url?: string }, view: { url: string; anchors?: string[] }): string | undefined {
    if (el.role !== 'link' || el.url === undefined || el.url === '#' || /^javascript:/i.test(el.url)) return undefined;
    try {
      const u = new URL(el.url);
      if (u.hash !== '' && (view.anchors ?? []).includes(u.hash) && u.href.split('#')[0] === view.url.split('#')[0]) return 'anchor';
    } catch {
      return undefined;
    }
    return el.url;
  }

  /** One activation per control and screen. The neighbours are part of it: the
   * «Siguiente» of step 2 is not the one of step 1, while the page behind a
   * dialog keeps its neighbours and is not pressed again. */
  private claimKey(state: MapState, el: { key: string; region: string }, near: Neighbours): string {
    if (CHROME_REGIONS.has(el.region)) return `*::${el.key}`;
    const scope = state.path.keys.length > 0 ? `${state.urlTemplate}~${normalizeName(state.heading ?? '')}` : state.urlTemplate;
    return `${scope}::${el.key}::${near.get(el.key) ?? ''}`;
  }

  private async robotsAllow(url: string): Promise<boolean> {
    if (this.opts.ignoreRobots) return true;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return true;
    }
    let pred = this.robots.get(parsed.origin);
    if (!pred) {
      pred = this.fetchRobots(`${parsed.origin}/robots.txt`).then((answer) => {
        const { rules, unavailable } = robotsFrom(answer);
        this.robotsRules[parsed.origin] = rules;
        // RFC 9309: a site that cannot say what it forbids is not crawled.
        if (unavailable !== undefined) this.warn(`${parsed.origin}/robots.txt could not be read (${unavailable}): nothing there was visited (--ignore-robots if you may)`);
        return robotsCheck(rules);
      });
      this.robots.set(parsed.origin, pred);
    }
    return (await pred)(`${parsed.pathname}${parsed.search}`);
  }

  private warn(text: string): void {
    const warnings = (this.map.warnings ??= []);
    if (warnings.includes(text)) return;
    warnings.push(text);
    this.log(text);
  }

  /** Queues what is too dangerous to press, for one press with the network cut. */
  private queueDry(state: MapState, el: MapElement): void {
    // Enter in a field presses the form's button, which has its own turn.
    if (el.dry !== undefined || TEXT_ROLES.has(el.role)) return;
    el.dry = 'queued';
    if (state.depth <= this.opts.depth) this.frontier.push({ state: state.id, key: el.key, depth: state.depth, retries: 0, dry: true });
  }

  private async addState(view: StateView, depth: number, path: MapState['path'], parent?: MapState, via?: string, blocked?: string): Promise<MapState> {
    for (const el of view.elements) if (el.url !== undefined && this.inSite(el.url)) this.learner.observe(el.url);
    for (const u of view.concealed ?? []) if (this.inSite(u)) this.concealed.add(u);
    const state: MapState = {
      id: `S${String(this.map.states.length + 1)}`,
      depth,
      url: view.url,
      urlTemplate: this.learner.template(view.url),
      title: view.title,
      hash: view.hash,
      structure: view.structure,
      path,
      status: depth > this.opts.depth ? 'unvisited' : 'ok',
      elements: view.elements.map((e) => ({ ...e, outcome: 'pending' })),
      load: [],
    };
    if (view.heading !== undefined && view.heading !== '') state.heading = view.heading;
    if (parent) state.parent = parent.id;
    if (via !== undefined) state.via = via;
    if (view.status !== undefined) state.httpStatus = view.status;
    if (view.login === true) state.login = true;
    this.map.states.push(state);
    this.byId.set(state.id, state);
    this.visitedPages.add(this.learner.literal(view.url));
    if (blocked !== undefined) {
      state.status = 'blocked';
      state.reason = blocked;
      return state;
    }
    const near = neighbours(state.elements);
    const byKey = new Map(state.elements.map((e) => [e.key, e]));
    for (const el of state.elements) {
      if (el.disabled) {
        el.outcome = 'skipped:disabled';
        continue;
      }
      const nav = this.navUrl(el, view);
      if (nav === 'anchor') {
        el.outcome = 'skipped:anchor';
        continue;
      }
      const deny = denyReason(el.name, { skip: this.opts.skip, include: this.opts.include });
      if (nav === undefined || deny !== undefined) {
        // A control is claimed by name and place; a link by where it goes, or
        // the «Nuevo» of every section would be one.
        const claim = this.claimKey(state, el, near);
        if (this.keyClaims.has(claim)) {
          el.outcome = 'skipped:seen';
          continue;
        }
        this.keyClaims.add(claim);
      }
      if (deny !== undefined) {
        el.outcome = `skipped:${deny}`;
        if (deny === 'denylist') this.queueDry(state, el);
        continue;
      }
      if (nav === undefined) {
        // The 2nd to 20th «Add to basket» of a list do to their item what the
        // first does to its own: one is enough to learn the call. Not so for
        // controls that only look alike: no name, or a number apart.
        const ordinal = Number(el.key.slice(el.key.lastIndexOf('|') + 1));
        const first = byKey.get(`${el.key.slice(0, el.key.lastIndexOf('|'))}|0`);
        const alike = el.name === '' || (first !== undefined && first.name.trim() !== el.name.trim());
        if (ordinal >= (alike ? MAX_ALIKE : 1)) {
          el.outcome = 'skipped:repeat';
          continue;
        }
      } else {
        if (!this.inSite(nav)) {
          el.outcome = 'external';
          this.map.external.push({ state: state.id, name: el.name, url: nav });
          continue;
        }
        if (!(await this.robotsAllow(nav))) {
          el.outcome = 'skipped:robots';
          continue;
        }
        const claimed = this.claimPage(state, el.key, nav, depth);
        if (claimed !== 'claimed') {
          el.outcome = claimed === 'duplicate' ? 'skipped:duplicate-link' : 'skipped:folded';
          continue;
        }
      }
      if (depth > this.opts.depth) {
        this.map.unexplored.push({ state: state.id, key: el.key, depth });
      } else {
        el.outcome = 'queued';
        this.frontier.push({ state: state.id, key: el.key, depth, retries: 0 });
      }
    }
    await this.visitLinks(state, (view.hidden ?? []).map((h) => ({ ...h, region: 'hidden' })));
    this.notify();
    return state;
  }

  /** Links seen without a click of their own to give them: those of a menu
   * still closed, or that a click revealed without changing the screen. */
  private async visitLinks(state: MapState, links: { name: string; url: string; region: string }[]): Promise<void> {
    const keys = new Set(state.elements.map((e) => e.key));
    for (const [i, l] of links.entries()) {
      if (!this.inSite(l.url)) continue;
      const key = `link|${normalizeName(l.name)}|${l.region}|${String(i)}`;
      if (this.claimedPages.has(this.learner.literal(l.url)) || keys.has(key)) continue;
      keys.add(key);
      const deny = denyReason(l.name, this.opts) ?? (dangerInUrl(l.url) === undefined ? undefined : 'denylist');
      const why = deny ?? ((await this.robotsAllow(l.url)) ? undefined : 'robots');
      if (why !== undefined) {
        state.elements.push({ key, role: 'link', name: l.name, region: l.region, url: l.url, outcome: `skipped:${why}` });
        continue;
      }
      this.learner.observe(l.url);
      const el: MapState['elements'][number] = { key, role: 'link', name: l.name, region: l.region, url: l.url, outcome: 'queued' };
      state.elements.push(el);
      const claimed = this.claimPage(state, key, l.url, state.depth);
      if (claimed !== 'claimed') el.outcome = claimed === 'duplicate' ? 'skipped:duplicate-link' : 'skipped:folded';
      else if (state.depth > this.opts.depth) {
        el.outcome = 'pending';
        this.map.unexplored.push({ state: state.id, key, depth: state.depth });
      } else this.frontier.push({ state: state.id, key, depth: state.depth, retries: 0, visit: l.url });
    }
  }

  // --- families of sibling links -------------------------------------------

  private family(template: string): Family {
    let fam = this.families.get(template);
    if (!fam) {
      const claimed = [...this.claimedPages].filter((p) => this.learner.template(`http://${p}`) === template);
      fam = { samples: new Set(claimed), members: new Set(claimed), waiting: [] };
      this.families.set(template, fam);
    }
    return fam;
  }

  /** Two URLs of one page showed one screen: what differs picks nothing. */
  private learnFlat(a: string, b: string): void {
    if (a === b || pageOf(a) !== pageOf(b)) return;
    const [ea, eb] = [extrasOf(a), extrasOf(b)];
    for (const x of [...ea.filter((e) => !eb.includes(e)), ...eb.filter((e) => !ea.includes(e))]) this.flatExtras.add(`${pageOf(a)}${extraName(x)}`);
  }

  private flatten(literal: string): string {
    const page = pageOf(literal);
    return extrasOf(literal).filter((e) => !this.flatExtras.has(`${page}${extraName(e)}`)).reduce((t, e) => t + e, page);
  }

  /** Remembers this address for its page. Only its fragment is dropped: what
   * `?page=2` shows may well be missed. */
  private noteAddress(url: string): void {
    const literal = this.flatten(this.learner.literal(url));
    let set = this.addresses.get(literal);
    if (!set) this.addresses.set(literal, (set = new Set()));
    set.add(addressOf(url));
  }

  /** `claimed` when this page is to be visited: nobody has, and it is not one
   * more of a family already sampled. */
  private claimPage(state: MapState, key: string, url: string, depth: number): 'claimed' | 'duplicate' | 'folded' {
    this.noteAddress(url);
    const literal = this.flatten(this.learner.literal(url));
    if (this.claimedPages.has(literal)) return 'duplicate';
    const template = this.learner.template(url);
    if (template !== literal) {
      const fam = this.family(template);
      const known = fam.members.has(literal);
      fam.members.add(literal);
      if (fam.verdict === 'same' || fam.samples.size >= SAMPLES) {
        if (!known) fam.waiting.push({ state: state.id, key, url, depth });
        return 'folded';
      }
      fam.samples.add(literal);
    }
    this.claimedPages.add(literal);
    return 'claimed';
  }

  /** A page was seen (or failed): does its family still look like one? */
  private judge(url: string, look: string | undefined): void {
    const literal = this.learner.literal(url);
    if (look !== undefined) this.looks.set(literal, look);
    const template = this.learner.template(url);
    if (template === literal) return;
    const fam = this.family(template);
    if (look === undefined) fam.samples.delete(literal);
    const seen = [...fam.samples].map((p) => this.looks.get(p)).filter((l) => l !== undefined);
    if (new Set(seen).size > 1) {
      // Different screens: `/admin/{slug}` was never a template.
      this.learner.pin(url);
      this.families.delete(template);
      this.release(fam.waiting);
    } else if (seen.length >= SAMPLES) fam.verdict = 'same';
    else if (look === undefined && fam.waiting.length > 0) this.release([fam.waiting.shift()!]);
  }

  private release(links: Family['waiting']): void {
    for (const w of links) {
      const el = this.findState(w.state)?.elements.find((e) => e.key === w.key);
      const literal = this.learner.literal(w.url);
      if (!el || this.claimedPages.has(literal)) continue;
      this.claimedPages.add(literal);
      if (w.depth > this.opts.depth) {
        this.map.unexplored.push({ state: w.state, key: w.key, depth: w.depth });
        el.outcome = 'pending';
        continue;
      }
      el.outcome = 'queued';
      this.frontier.push({ state: w.state, key: w.key, depth: w.depth, retries: 0 });
    }
    this.notify();
  }

  // --- the loop -----------------------------------------------------------

  private notify(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  private idle(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private hostFor(item: FloodItem): string {
    return hostOf(item.visit ?? this.findState(item.state)?.url ?? this.opts.url);
  }

  private hostStopped(host: string): boolean {
    return this.map.hosts.some((h) => h.host === host && h.status !== 'ok');
  }

  private checkStop(): void {
    if (this.stopReason !== undefined) return;
    if (existsSync(mapPaths(this.opts.dir).stop)) this.stopReason = 'stopped';
    else if (this.clock.now() >= this.deadline) this.stopReason = 'time';
    else if (this.map.stats.activations - this.spentBefore >= this.opts.budget) this.stopReason = 'budget';
    if (this.stopReason !== undefined) this.notify();
  }

  private readonly shouldStop = (): boolean => {
    this.checkStop();
    return this.stopReason !== undefined;
  };

  /** Waits for a worker, but not past a stop: what has not answered a few
   * seconds after it is abandoned, and its browser closed by force. */
  private async orStop<T>(work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    let stoppedAt: number | undefined;
    const hurry = new Promise<never>((_resolve, reject) => {
      timer = setInterval(() => {
        // The budget is no hurry: the step in flight is part of it.
        if (!this.shouldStop() || this.stopReason === 'budget') return;
        stoppedAt ??= Date.now();
        if (Date.now() - stoppedAt >= STOP_GRACE_MS) reject(new StopWaiting('still busy when the flood stopped'));
      }, 250);
    });
    try {
      return await Promise.race([work, hurry]);
    } finally {
      clearInterval(timer);
      work.catch(() => undefined);
    }
  }

  private async openWorker(w: Worker): Promise<void> {
    const open: Record<string, unknown> = { allowWrite: [], dialogs: 'dismiss', timeoutMs: Math.max(this.opts.actionTimeoutMs, 15_000) };
    if (this.opts.quietMs !== undefined) open.quietMs = this.opts.quietMs;
    // The workers reach the site the way the session they start from does.
    const proxy = loadProxy(sessionPaths(this.opts.session));
    if (proxy) open.settings = { proxy: proxyUrl(proxy) };
    await this.deps.call(w.name, 'open', open, { timeoutMs: 60_000 });
    const rules = { hosts: this.site, robots: this.robotsRules, startUrl: this.opts.url };
    await this.deps.call(w.name, 'floodImport', { state: this.seedState, rules, leaseMs: LEASE_MS, worker: w.name }, { timeoutMs: 60_000 });
    w.robots = new Set(Object.keys(this.robotsRules));
    delete w.current;
  }

  private async workerLoop(w: Worker): Promise<void> {
    for (;;) {
      this.checkStop();
      if (this.stopReason !== undefined || w.dead) return;
      const preferred = w.current === undefined ? undefined : this.map.states.find((s) => s.hash === w.current)?.id;
      const item = this.frontier.pop(preferred, (i) => !this.hostStopped(this.hostFor(i)));
      if (!item) {
        if (this.inflight === 0) return;
        await this.idle();
        continue;
      }
      const activation = item.key !== undefined;
      if (activation && this.map.stats.activations - this.spentBefore + this.inflightActivations >= this.opts.budget) {
        // The budget is spoken for by steps still running; if one of them
        // fails to count, this item gets its turn after all.
        this.frontier.putBack(item);
        if (this.inflight === 0) {
          this.stopReason = 'budget';
          return;
        }
        await this.idle();
        continue;
      }
      this.inflight += 1;
      if (activation) this.inflightActivations += 1;
      try {
        await this.runItem(w, item);
      } finally {
        this.inflight -= 1;
        if (activation) this.inflightActivations -= 1;
        this.notify();
      }
      this.maybeSave();
    }
  }

  /** The page behind this link turned out to be one already claimed, since we
   * learned that its parameter or fragment picks no screen. */
  private isFlatDuplicate(nav: string): boolean {
    const literal = this.learner.literal(nav);
    const flat = this.flatten(literal);
    return flat !== literal && (this.claimedPages.has(flat) || this.visitedPages.has(flat));
  }

  private stepParams(w: Worker, item: FloodItem, state: MapState | undefined, el: MapElement | undefined): Record<string, unknown> {
    const params: Record<string, unknown> = { fill: this.opts.fill, timeoutMs: this.opts.actionTimeoutMs };
    const visit = item.visit ?? (state === undefined ? this.opts.url : undefined);
    if (visit !== undefined) {
      params.start = visit;
      if (state === undefined) params.allow = true;
    } else {
      params.start = state!.path.start;
      params.path = state!.path.keys;
      params.expect = state!.hash;
      if (state!.allow === true) params.allowPath = true;
      if (item.key !== undefined) params.key = item.key;
      if (item.dry === true) params.dry = true;
      else if (el && isIncluded(el.name, this.opts)) params.allow = true;
    }
    const news = Object.entries(this.robotsRules).filter(([origin]) => !w.robots.has(origin));
    if (news.length > 0) {
      params.robots = Object.fromEntries(news);
      for (const [origin] of news) w.robots.add(origin);
    }
    return params;
  }

  private async runItem(w: Worker, item: FloodItem): Promise<void> {
    const state = item.state === SEED ? undefined : this.findState(item.state);
    const el = state?.elements.find((e) => e.key === item.key);
    const visit = item.visit ?? (state === undefined ? this.opts.url : undefined);
    const host = this.hostFor(item);
    if (el && item.visit === undefined && item.dry !== true) {
      const nav = this.navUrl(el, { url: state!.url });
      if (nav !== undefined && nav !== 'anchor' && this.isFlatDuplicate(nav)) {
        el.outcome = 'skipped:duplicate-link';
        return;
      }
    }

    const reuse = visit === undefined && w.current === state!.hash;
    const cost = reuse || visit !== undefined ? 1 : 2 + state!.path.keys.length;
    if (!(await this.limiter.acquire(host, cost, this.shouldStop))) {
      this.frontier.putBack(item);
      return;
    }
    let result: StepResult;
    try {
      // Never longer than what is left of the flood, plus a few actions.
      const left = Math.max(0, this.deadline - this.clock.now()) + 4 * this.opts.actionTimeoutMs;
      if (w.reseed === true) {
        await this.orStop(this.openWorker(w));
        w.reseed = false;
      }
      const res = await this.orStop(this.deps.call(w.name, 'floodStep', this.stepParams(w, item, state, el), { timeoutMs: Math.min(120_000, left), spawn: false }));
      result = res.data as StepResult;
    } catch (err) {
      this.limiter.release(host);
      await this.workerFailed(w, item, el, err);
      return;
    }
    this.limiter.release(host);
    this.map.stats.actions += result.actions.length;
    if (item.key !== undefined && item.visit === undefined) this.map.stats.activations += 1;
    if (item.dry === true || result.after.url === 'about:blank') delete w.current;
    else w.current = result.after.hash;
    this.pace(host, result.requests);
    try {
      this.absorbLate(w, result.late);
      await this.absorb(w, item, state, el, result);
    } catch (err) {
      // One page that breaks our own bookkeeping must not end the flood.
      const message = err instanceof Error ? err.message : String(err);
      this.log(`${w.name}: could not record ${item.key ?? 'the visit'}: ${message}`);
      this.fail(el, message);
    }
  }

  private async workerFailed(w: Worker, item: FloodItem, el: MapElement | undefined, err: unknown): Promise<void> {
    const message = err instanceof Error ? err.message.split('\n')[0]! : String(err);
    this.log(`${w.name}: ${message}`);
    if (err instanceof StopWaiting) {
      w.dead = true;
      this.frontier.putBack(item);
      return;
    }
    this.map.stats.errors += 1;
    if (!(await this.reopen(w))) {
      // It would fail everything it takes, faster than the others work.
      w.dead = true;
      this.frontier.putBack(item);
      if (this.stopReason !== undefined) return;
      this.log(`${w.name}: does not reopen; ${String(this.alive())} workers left`);
      if (this.alive() === 0) this.stopReason = 'no worker left';
      return;
    }
    if (item.retries < 1) this.frontier.requeue(item);
    else if (item.state === SEED) this.stopReason = `seed unreachable: ${message}`;
    else if (el) Object.assign(el, { outcome: 'error', error: message });
  }

  private workers: Worker[] = [];
  private alive(): number {
    return this.workers.filter((w) => !w.dead).length;
  }

  private async reopen(w: Worker): Promise<boolean> {
    for (let i = 0; i < 2 && !this.shouldStop(); i++) {
      try {
        // A daemon that did not answer is still on it: everything sent to it
        // would wait in line behind that.
        await this.deps.workers?.prepare(w.name);
        await this.orStop(this.openWorker(w));
        return true;
      } catch (e) {
        this.log(`${w.name}: reopen failed: ${(e instanceof Error ? e.message : String(e)).split('\n')[0]!}`);
        await this.clock.sleep(1_000);
      }
    }
    return false;
  }

  /** `acted` is the host whose page made the calls: slowing down the API means
   * slowing down the pages that call it. */
  private pace(acted: string, requests: StepRequest[]): void {
    const slow = requests.find((r) => r.status === 429) ?? requests.find((r) => r.status === 503 && (r.retryAfter !== undefined || r.resourceType.toLowerCase() === 'document'));
    if (!slow) return;
    const host = hostOf(slow.url);
    const wait = parseRetryAfter(slow.retryAfter);
    for (const h of new Set([acted, host])) this.limiter.penalize(h, wait);
    this.log(`${host}: ${String(slow.status)}, slowing down to ${this.limiter.rateOf(acted).toFixed(2)}/s${wait !== undefined ? `, waiting ${String(Math.round(wait / 1000))}s as asked` : ''}`);
    if (wait !== undefined && this.clock.now() + wait > this.deadline) {
      this.setHost(acted, 'stopped', `${host} asked to wait ${String(Math.round(wait / 1000))}s, longer than the time left`);
      this.stopReason ??= 'asked to wait';
    }
  }

  private fail(el: MapElement | undefined, error: string): void {
    this.map.stats.errors += 1;
    if (el) Object.assign(el, { outcome: 'error', error });
  }

  private botBlock(host: string, state: MapState | undefined, reason: string): void {
    const n = (this.hostBlocks.get(host) ?? 0) + 1;
    this.hostBlocks.set(host, n);
    this.limiter.pause(host, 30_000);
    this.log(`${host}: blocked (${reason}), pausing`);
    // Two in a row: this host is done for this flood. What is left for it goes
    // to unexplored, where `flood resume` can pick it up another day.
    if (state !== undefined && n >= 2) this.setHost(host, 'stopped', `${reason} twice in a row`);
  }

  /** The site did not answer, or answered 5xx. It may be a moment: wait longer
   * each time, and in the end stop asking. True when the item was put back. */
  private hostFailed(host: string, item: FloodItem, why: string): boolean {
    const n = (this.hostFailures.get(host) ?? 0) + 1;
    this.hostFailures.set(host, n);
    this.limiter.pause(host, Math.min(30_000, 500 * 2 ** n));
    this.log(`${host}: ${why}, waiting`);
    if (n >= HOST_FAILURES) this.setHost(host, 'stopped', `${why}, ${String(n)} times in a row`);
    if (item.retries + 1 >= TRIES) return false;
    this.frontier.requeue(item);
    return true;
  }

  private setHost(host: string, status: string, reason?: string): void {
    let h = this.map.hosts.find((x) => x.host === host);
    if (!h) {
      h = { host, status, rate: this.limiter.rateOf(host) };
      this.map.hosts.push(h);
    }
    h.status = status;
    if (reason !== undefined) h.reason = reason;
  }

  private leaveUnexplored(item: FloodItem): void {
    if (item.state === SEED || item.dry === true) return;
    const u: FloodMap['unexplored'][number] = { state: item.state, depth: item.depth };
    if (item.key !== undefined) u.key = item.key;
    this.map.unexplored.push(u);
    const el = this.findState(item.state)?.elements.find((e) => e.key === item.key);
    if (el) el.outcome = 'pending';
  }

  // --- what a step found ----------------------------------------------------

  private cause(w: Worker, actions: number[], trigger: Trigger): void {
    for (const a of actions) this.causes.set(`${w.name}#${String(a)}`, trigger);
  }

  private absorbLate(w: Worker, late: StepRequest[] | undefined): void {
    for (const req of late ?? []) {
      const trigger = this.causes.get(`${w.name}#${String(req.action)}`);
      if (!trigger || !isEndpoint(req)) continue;
      const id = addEndpoint(this.map, req, w.name, trigger, this.pathOf);
      const el = trigger.key === undefined ? undefined : this.findState(trigger.state)?.elements.find((e) => e.key === trigger.key);
      if (el && !(el.endpoints ??= []).includes(id)) el.endpoints.push(id);
    }
  }

  private load(w: Worker, target: MapState, result: StepResult): void {
    this.cause(w, result.actions, { state: target.id });
    const ids = result.requests.filter(isEndpoint).map((req) => addEndpoint(this.map, req, w.name, { state: target.id }, this.pathOf));
    target.load = [...new Set([...target.load, ...ids])];
  }

  private async absorb(w: Worker, item: FloodItem, state: MapState | undefined, el: MapElement | undefined, result: StepResult): Promise<void> {
    const host = this.hostFor(item);
    if (item.dry === true) {
      if (state && el) this.absorbDry(w, state, el, result);
      return;
    }
    if (result.blocked !== undefined && BOT_BLOCKS.has(result.blocked)) this.botBlock(host, state, result.blocked);
    else this.hostBlocks.set(host, 0);

    if (!result.reached) {
      this.absorbUnreached(w, item, state, el, result, host);
      return;
    }
    if (state === undefined || item.visit !== undefined) {
      await this.absorbVisit(w, item, state, el, result, host);
      return;
    }
    if (state.status === 'unvisited') state.status = 'ok';
    this.reachFailures.set(state.id, 0);
    if (el) await this.absorbActivation(w, item, state, el, result, host);
  }

  /** What a dangerous control would have sent; nothing left the browser. */
  private absorbDry(w: Worker, state: MapState, el: MapElement, result: StepResult): void {
    el.dry = 'done';
    if (result.activated && result.activated.action > 0) el.action = { worker: w.name, id: result.activated.action };
    const held = result.requests.filter((r) => r.phase === 'activate' && r.blocked === true);
    const ids = held.map((r) => addEndpoint(this.map, r, w.name, { state: state.id, key: el.key, name: el.name }, this.pathOf));
    if (ids.length > 0) el.endpoints = [...new Set([...(el.endpoints ?? []), ...ids])];
    else if (result.activated?.error !== undefined) el.error = result.activated.error;
  }

  private absorbUnreached(w: Worker, item: FloodItem, state: MapState | undefined, el: MapElement | undefined, result: StepResult, host: string): void {
    const error = result.reachError ?? '';
    const refused = result.refused?.at(-1);
    if (state === undefined) {
      if (refused) {
        const to = hostOf(refused.url);
        this.stopReason = `seed unreachable: it leads to ${refused.url.slice(0, 120)}, ${refused.why === 'external' ? `another server (--hosts ${to} to include it)` : `which ${refused.why === 'robots' ? 'robots.txt forbids' : `says ${refused.detail ?? 'danger'}`}`}`;
      } else if (!isPassing(error) || !this.hostFailed(host, item, 'no answer')) this.stopReason = `seed unreachable: ${error}`;
      return;
    }
    if (isPassing(error)) {
      if (!this.hostFailed(host, item, 'no answer') && el) this.fail(el, error);
      return;
    }
    if (item.visit !== undefined) {
      if (el && refused) this.recordRefusal(state, el, refused);
      else if (el && el.outcome === 'queued') Object.assign(el, { outcome: 'unreachable', error });
      return;
    }
    if (result.before.login === true && state.login !== true && this.map.seed.seeded) {
      this.sessionLost(w, item);
      return;
    }
    if (state.altPath !== undefined && (state.path.start !== state.altPath.start || state.path.keys.length !== state.altPath.keys.length)) {
      // The URL alone does not get here: walk the way that did.
      state.path = state.altPath;
      this.frontier.retry({ ...item });
      return;
    }
    if (!el) return;
    this.judgeLink(el, state, undefined);
    const failures = (this.reachFailures.get(state.id) ?? 0) + 1;
    this.reachFailures.set(state.id, failures);
    Object.assign(el, { outcome: 'unreachable', error });
    if (failures >= 2 && state.status === 'ok') {
      state.status = 'unreachable';
      state.reason = error;
      for (const it of this.frontier.drain((i) => i.state === state.id && i.dry !== true)) {
        const other = state.elements.find((e) => e.key === it.key);
        if (other) other.outcome = 'unreachable';
      }
    }
  }

  /** A page that worked now asks for a login. The worker's own copy may have
   * lost it, so seed it again once; if that does not bring the session back,
   * the server ended it, and going on would map the login screen. */
  private sessionLost(w: Worker, item: FloodItem): void {
    this.frontier.putBack(item);
    delete w.current;
    if (this.reseeded < this.map.workers.length) {
      this.reseeded += 1;
      w.reseed = true;
      this.log(`${w.name}: logged out; copying the session again`);
      return;
    }
    this.warn(`the site ended the session during the flood${this.lastPressed === undefined ? '' : ` (last pressed: ${this.lastPressed})`}: log in again, then flood resume; --skip keeps a control from being pressed`);
    this.stopReason ??= 'session ended';
  }

  private async absorbVisit(w: Worker, item: FloodItem, state: MapState | undefined, el: MapElement | undefined, result: StepResult, host: string): Promise<void> {
    const status = result.before.status;
    if (status !== undefined && status >= 500) {
      if (this.hostFailed(host, item, `HTTP ${String(status)}`)) return;
      if (state === undefined) this.stopReason = `seed answered HTTP ${String(status)}`;
      else this.fail(el, `HTTP ${String(status)}`);
      return;
    }
    this.hostFailures.set(host, 0);
    const known = this.map.states.find((s) => this.sameScreen(s, result.before, true));
    const start = item.visit ?? this.opts.url;
    const target = known ?? (await this.addState(result.before, state === undefined ? 0 : state.depth + 1, { start, keys: [] }, state, el?.name));
    this.load(w, target, result);
    if (state === undefined) {
      this.compareLogin(target);
      return;
    }
    this.visitedPages.add(this.learner.literal(start));
    if (el && (el.to === undefined || el.outcome === 'queued')) Object.assign(el, { outcome: 'done', to: target.id });
  }

  /** The first screen, as the workers see it and as the person does. */
  private compareLogin(seed: MapState): void {
    if (seed.login !== true) return;
    this.loginWall = true;
    const theirs = this.seedState.page;
    if (theirs !== undefined && !theirs.login) {
      this.warn(`the workers get a login screen where session ${this.opts.session} does not: what the site keeps to know you could not be copied`);
      this.stopReason ??= 'not logged in';
    } else {
      this.warn(`the start page is a login screen, so what is behind it is not here: log in first (rastro -s ${this.opts.session} open <url>), then map with that session`);
    }
  }

  private recordRefusal(state: MapState, el: MapElement, refused: NonNullable<StepResult['refused']>[number]): void {
    if (refused.why === 'external') {
      el.outcome = 'external';
      this.map.external.push({ state: state.id, name: el.name, url: refused.url });
    } else if (refused.why === 'robots') {
      el.outcome = 'skipped:robots';
    } else {
      el.outcome = 'skipped:denylist';
      el.error = `its request says ${refused.detail ?? 'danger'}: not sent`;
    }
  }

  private judgeLink(el: MapElement, state: MapState, look: string | undefined): void {
    const nav = this.navUrl(el, { url: state.url });
    if (nav !== undefined && nav !== 'anchor') this.judge(nav, look);
  }

  private async absorbActivation(w: Worker, item: FloodItem, state: MapState, el: MapElement, result: StepResult, host: string): Promise<void> {
    const nav = this.navUrl(el, { url: state.url });
    const goes = nav !== undefined && nav !== 'anchor' ? nav : undefined;
    const trigger: Trigger = { state: state.id, key: el.key, name: el.name };
    this.cause(w, result.actions, { state: state.id });
    if (result.activated) {
      el.action = { worker: w.name, id: result.activated.action };
      this.cause(w, [result.activated.action], trigger);
      if (result.activated.denied === undefined) this.lastPressed = `${state.id} ${quote(el.name, 40)}`;
    }
    const endpoints = result.requests.filter((r) => r.phase === 'activate' && isEndpoint(r)).map((r) => addEndpoint(this.map, r, w.name, trigger, this.pathOf));
    if (endpoints.length > 0) el.endpoints = [...new Set([...(el.endpoints ?? []), ...endpoints])];
    await this.queuePopups(state, el, result.popups ?? [], goes);

    if (result.activated?.denied !== undefined) {
      el.outcome = 'skipped:denylist';
      el.error = result.activated.denied;
      this.queueDry(state, el);
      return;
    }
    if (result.activated?.error !== undefined) {
      if (goes !== undefined && isPassing(result.activated.error) && this.hostFailed(host, item, 'no answer')) return;
      // A slow moment, more often than a dead control.
      if (/Timeout \d+ms/.test(result.activated.error) && item.retries < 1 && !this.shouldStop()) {
        this.frontier.requeue(item);
        return;
      }
      this.judgeLink(el, state, undefined);
      this.fail(el, result.activated.error);
      return;
    }
    if (result.blocked !== undefined) {
      el.outcome = `blocked:${result.blocked}`;
      const moved = result.after.hash !== state.hash && !this.map.states.some((s) => s.hash === result.after.hash);
      if (moved) el.to = (await this.addState(result.after, state.depth + 1, { start: result.after.url, keys: [] }, state, el.name, result.blocked)).id;
      return;
    }
    const refused = result.refused?.at(-1);
    if (result.after.url.startsWith('chrome-error:')) {
      // The navigation failed in the browser: we refused it, the write guard
      // aborted a form post, or the server is not there.
      delete w.current;
      if (refused) {
        this.recordRefusal(state, el, refused);
        this.judgeLink(el, state, undefined);
      } else if (result.requests.some((r) => r.phase === 'activate' && r.blocked)) el.outcome = 'blocked-write';
      else if (!this.hostFailed(host, item, 'no answer')) {
        this.judgeLink(el, state, undefined);
        this.fail(el, 'navigation failed');
      }
      return;
    }
    if (result.after.url !== '' && /^https?:/.test(result.after.url) && !this.inSite(result.after.url)) {
      this.recordRefusal(state, el, { url: result.after.url, why: 'external' });
      delete w.current;
      return;
    }
    const status = result.navigated ? result.after.status : undefined;
    if (status !== undefined && status >= 500) {
      delete w.current;
      if (this.hostFailed(host, item, `HTTP ${String(status)}`)) return;
      this.judgeLink(el, state, undefined);
      this.fail(el, `HTTP ${String(status)}`);
      return;
    }
    this.hostFailures.set(host, 0);
    // A 404 says nothing about how its siblings look.
    this.judgeLink(el, state, status !== undefined && status >= 400 ? undefined : result.after.structure);
    this.visitedPages.add(this.learner.literal(result.after.url));
    if (goes !== undefined && !result.navigated && !this.visitedPages.has(this.learner.literal(goes)) && (result.popups ?? []).length === 0) {
      // The link opened its page inside an iframe or a lightbox: that page has
      // an address of its own, which nobody has seen as such.
      this.frontier.push({ state: state.id, key: el.key, depth: state.depth, retries: 0, visit: goes });
    }

    const same = result.after.hash === result.before.hash || result.after.hash === state.hash || this.sameScreen(result.after, state, result.navigated);
    if (!result.navigated && endpoints.length === 0) this.tryNextAlike(state, el);
    if (same) {
      if (result.confirmed === true && endpoints.length === 0) {
        // The page itself found this serious enough to ask.
        el.outcome = 'dismissed';
        this.queueDry(state, el);
      } else el.outcome = result.downloads.length > 0 ? 'download' : 'same';
      el.to = state.id;
      const before = new Set(result.before.elements.map((e) => e.url));
      await this.visitLinks(state, result.after.elements.filter((e) => e.role === 'link' && !before.has(e.url)).flatMap((e) => {
        const url = this.navUrl(e, result.after);
        return url === undefined || url === 'anchor' ? [] : [{ name: e.name, url, region: 'revealed' }];
      }));
      return;
    }
    let target = this.map.states.find((s) => s.hash === result.after.hash || this.sameScreen(s, result.after, result.navigated));
    if (target && result.navigated) this.learnFlat(this.learner.literal(result.after.url), this.learner.literal(target.url));
    if (!target) {
      const walk = { start: state.path.start, keys: [...state.path.keys, el.key] };
      const path = result.navigated ? { start: result.after.url, keys: [] } : walk;
      target = await this.addState(result.after, state.depth + 1, path, state, el.name);
      if (result.navigated) target.altPath = walk;
      if (state.allow === true || isIncluded(el.name, this.opts)) target.allow = true;
    }
    el.outcome = 'done';
    el.to = target.id;
  }

  /** Rows of a table repeat a «⋮» that opens another menu in each: when the
   * first one only opened something, or nothing, the next is worth a look. One
   * that makes a call has said what its twins do. */
  private tryNextAlike(state: MapState, el: MapElement): void {
    const at = el.key.lastIndexOf('|') + 1;
    const next = Number(el.key.slice(at)) + 1;
    if (el.role === 'link' || next >= MAX_ALIKE) return;
    const twin = state.elements.find((e) => e.key === `${el.key.slice(0, at)}${String(next)}`);
    if (twin?.outcome !== 'skipped:repeat') return;
    twin.outcome = 'queued';
    this.frontier.push({ state: state.id, key: twin.key, depth: state.depth, retries: 0 });
  }

  private async queuePopups(state: MapState, el: MapElement, popups: string[], nav: string | undefined): Promise<void> {
    for (const url of popups) {
      if (!/^https?:/.test(url)) continue;
      if (!this.inSite(url)) {
        this.map.external.push({ state: state.id, name: el.name, url });
        continue;
      }
      const literal = this.learner.literal(url);
      if ((this.claimedPages.has(literal) && nav === undefined) || !(await this.robotsAllow(url))) continue;
      this.claimedPages.add(literal);
      this.noteAddress(url);
      this.frontier.push({ state: state.id, key: el.key, depth: state.depth, retries: 0, visit: url });
    }
  }

  // --- output -----------------------------------------------------------

  private maybeSave(): void {
    const now = this.clock.now();
    if (now - this.lastSave < 2_000) return;
    this.lastSave = now;
    this.save();
    this.log(this.progress());
  }

  progress(): string {
    const level = this.frontier.level;
    return `level ${level === undefined ? '-' : String(level)} · ${String(this.map.states.length)} states · ${String(this.map.stats.activations)}/${String(this.opts.budget)} activations · ${String(this.map.endpoints.length)} endpoints · queue ${String(this.frontier.size)}`;
  }

  private folds(): NonNullable<FloodMap['folded']> {
    const out: NonNullable<FloodMap['folded']> = [];
    const visited = (pages: Iterable<string>): number => [...pages].filter((p) => this.visitedPages.has(p)).length;
    const inFamily = new Set<string>();
    for (const [template, f] of this.families) {
      if (f.verdict !== 'same' || f.members.size === 0) continue;
      for (const m of f.members) inFamily.add(m);
      const seen = visited(f.members);
      if (f.members.size > seen) out.push({ template, links: f.members.size, visited: seen });
    }
    for (const [literal, urls] of this.addresses) {
      if (urls.size > 1 && !inFamily.has(literal)) out.push({ template: literal, links: urls.size, visited: this.visitedPages.has(literal) ? 1 : 0 });
    }
    return out;
  }

  save(): void {
    this.map.updatedAt = new Date().toISOString();
    mergeEndpoints(this.map, this.pathOf);
    for (const s of this.map.states) s.urlTemplate = this.learner.template(s.url);
    for (const h of this.map.hosts) h.rate = this.limiter.rateOf(h.host);
    this.map.folded = this.folds();
    this.map.learned = { distinct: [...this.learner.pinned], same: [...this.families].filter(([, f]) => f.verdict === 'same').map(([t]) => t), flat: [...this.flatExtras] };
    const hidden = [...this.concealed].filter((u) => !this.visitedPages.has(this.learner.literal(u)));
    if (hidden.length > 0) this.map.concealed = hidden;
    else delete this.map.concealed;
    const paths = mapPaths(this.opts.dir);
    writeFileSync(`${paths.json}.tmp`, `${JSON.stringify(this.map, null, 1)}\n`, { mode: 0o600 });
    renameSync(`${paths.json}.tmp`, paths.json);
    writeFileSync(paths.md, `${formatMapMd(this.map, this.opts.mdBudget)}\n`, { mode: 0o600 });
  }

  // --- run ------------------------------------------------------------------

  private async readSeed(): Promise<void> {
    try {
      const res = await this.orStop(this.deps.call(this.opts.session, 'floodExport', { url: this.opts.url, hosts: this.opts.hosts }, { spawn: false, timeoutMs: 15_000 }));
      this.seedState = res.data as SeedState;
      this.map.seed.seeded = this.seedState.cookies.length > 0 || this.seedState.origins.length > 0;
    } catch (err) {
      this.map.seed.seeded = false;
      const code = (err as NodeJS.ErrnoException).code;
      const why = code === 'ENOENT' || code === 'ECONNREFUSED' || /no browser open/.test(String(err)) ? 'is not running' : `could not hand over its login (${(err instanceof Error ? err.message : String(err)).split('\n')[0]!})`;
      this.log(`session ${this.opts.session} ${why}: workers start logged out`);
    }
  }

  private async keep(w: Worker): Promise<void> {
    if (w.dead) return;
    const res = await this.deps.call(w.name, 'floodStep', { keep: true }, { spawn: false, timeoutMs: 5_000 }).catch(() => undefined);
    this.absorbLate(w, (res?.data as { late?: StepRequest[] } | undefined)?.late);
  }

  async run(): Promise<FloodMap> {
    ensurePrivateDir(this.opts.dir);
    rmSync(mapPaths(this.opts.dir).stop, { force: true });
    if (this.map.states.length === 0 && !(await this.robotsAllow(this.opts.url))) {
      const why = this.map.warnings?.[0];
      throw new RastroError(why ?? `robots.txt disallows ${this.opts.url}`, 'pass --ignore-robots only for a site you are allowed to crawl');
    }
    await this.robotsAllow(this.opts.url);
    for (const check of this.recheck) await check();
    await this.readSeed();

    this.workers = this.map.workers.map((name) => ({ name, robots: new Set() }));
    let failure: unknown;
    const alive = setInterval(() => {
      for (const w of this.workers) void this.keep(w);
    }, KEEP_MS);
    try {
      this.save();
      // One worker that does not open is a slower flood, not a failed one.
      await Promise.all(
        this.workers.map(async (w) => {
          try {
            await this.deps.workers?.prepare(w.name);
            await this.orStop(this.openWorker(w));
          } catch (e) {
            w.dead = true;
            if (e instanceof StopWaiting) return;
            failure ??= e;
            this.log(`${w.name}: did not open: ${(e instanceof Error ? e.message : String(e)).split('\n')[0]!}`);
          }
        }),
      );
      if (this.alive() === 0 && failure !== undefined) throw failure;
      failure = undefined;
      await Promise.all(
        this.workers.map((w) =>
          this.workerLoop(w).catch((e: unknown) => {
            failure ??= e;
            this.stopReason ??= `error: ${e instanceof Error ? e.message : String(e)}`;
            this.notify();
          }),
        ),
      );
      await Promise.all(this.workers.map((w) => this.keep(w)));
    } finally {
      clearInterval(alive);
      this.finish();
      await Promise.all(this.workers.map((w) => (this.deps.workers ? this.deps.workers.dispose(w.name) : this.deps.call(w.name, 'close', {}, { spawn: false, timeoutMs: 15_000 }).then(() => undefined)).catch((e: unknown) => this.log(`${w.name}: ${e instanceof Error ? e.message : String(e)}`))));
    }
    if (failure !== undefined) throw failure;
    return this.map;
  }

  private finish(): void {
    // Everything done exactly when the budget ran out is still everything.
    if (this.stopReason === 'budget' && this.frontier.size === 0) this.stopReason = undefined;
    for (const it of this.frontier.drain()) this.leaveUnexplored(it);
    // A page nobody could decide about, and what failed for reasons that pass
    // (the site down, a browser gone): not explored, so say it and let resume try.
    for (const fam of this.families.values()) if (fam.verdict === undefined) for (const w of fam.waiting) this.leaveUnexplored({ ...w, retries: 0 });
    const queued = new Set(this.map.unexplored.map((u) => `${u.state}::${u.key ?? ''}`));
    for (const s of this.map.states) {
      for (const el of s.elements) {
        if ((el.outcome === 'unreachable' || el.outcome === 'error') && !queued.has(`${s.id}::${el.key}`)) this.map.unexplored.push({ state: s.id, key: el.key, depth: s.depth, why: el.outcome });
      }
    }
    const beyondDepth = this.map.states.some((s) => s.status === 'unvisited');
    const walled = this.map.states.some((s) => s.status === 'blocked');
    if (this.stopReason === 'stopped') this.map.status = 'stopped';
    else if (this.stopReason !== undefined) {
      this.map.status = this.stopReason.startsWith('seed') ? 'failed' : 'limit';
      this.map.stopReason = this.stopReason;
    } else if (beyondDepth || walled || this.loginWall || this.map.unexplored.length > 0) {
      this.map.status = 'limit';
      this.map.stopReason = this.map.hosts.some((h) => h.status !== 'ok')
        ? 'host stopped'
        : this.loginWall
          ? 'login screen'
          : beyondDepth || this.map.unexplored.some((u) => u.depth > this.opts.depth)
            ? 'depth'
            : this.map.unexplored.length > 0
              ? 'some elements failed'
              : 'a captcha or a login code';
    } else {
      this.map.status = 'done';
    }
    this.map.finishedAt = new Date().toISOString();
    this.save();
    this.log(summaryLine(this.map));
  }
}

export async function runFlood(opts: FloodOptions, deps: FloodDeps, resume?: ResumeFrom): Promise<FloodMap> {
  return new Flood(opts, deps, resume).run();
}
