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
import { denyReason, denyUrl, hostOf, isExternal, parseRobots } from './policy.ts';
import { PathLearner } from './templates.ts';
import { normalizeName } from './state.ts';
import { addEndpoint, formatMapMd, isEndpoint, mergeEndpoints, newMap, summaryLine, type FloodLimits, type FloodMap, type MapState, type PathOf } from './map.ts';
import type { SeedState, StateView, StepRequest, StepResult } from './protocol.ts';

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
  /** robots.txt fetcher; resolves undefined when there is none. */
  fetchText?: (url: string) => Promise<string | undefined>;
  log?: (line: string) => void;
}

export interface ResumeFrom {
  map: FloodMap;
  /** Only re-flood below this state. */
  from?: string;
}

/** Regions whose controls repeat on every page: activated once per flood. */
const CHROME_REGIONS = new Set(['header', 'nav', 'footer']);
const BOT_BLOCKS = new Set(['captcha', 'bot-block', '2fa']);
const SEED = 'seed';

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
  return JSON.parse(readFileSync(file, 'utf8')) as FloodMap;
}

async function defaultFetchText(url: string, session: string): Promise<string | undefined> {
  try {
    const res = await sessionFetch(sessionPaths(session))(url, { signal: AbortSignal.timeout(5_000), redirect: 'follow' });
    // RFC 9309: 4xx means no rules; 5xx or no answer means do not crawl.
    if (res.status >= 500) return 'User-agent: *\nDisallow: /\n';
    if (!res.ok) return undefined;
    return await res.text();
  } catch {
    return undefined;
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
  /** Hash of the state its page is in, when known. */
  current?: string;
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

class Flood {
  readonly map: FloodMap;
  private readonly frontier = new Frontier();
  private readonly limiter: HostLimiter;
  private readonly clock: Clock;
  private readonly log: (line: string) => void;
  private readonly fetchText: (url: string) => Promise<string | undefined>;
  private readonly robots = new Map<string, Promise<(path: string) => boolean>>();
  /** Slugs learned from the links seen so far. */
  private readonly learner = new PathLearner();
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
  /** `page?param` and `page#` seen to leave the screen as it was. */
  private readonly flatExtras = new Set<string>();
  private readonly looks = new Map<string, string>();
  /** Sibling links that may be one screen, by learned template. */
  private readonly families = new Map<string, Family>();
  /** `stateTemplate::key` of elements queued, and chrome keys flood-wide. */
  private readonly keyClaims = new Set<string>();
  private readonly hostBlocks = new Map<string, number>();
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
    this.fetchText = deps.fetchText ?? ((url) => defaultFetchText(url, opts.session));
    this.limiter = new HostLimiter({ rate: opts.rate, concurrency: opts.concurrency }, this.clock);
    this.deadline = this.clock.now() + opts.timeMs;
    const workers = Array.from({ length: opts.workers }, (_, i) => workerName(opts.name, i + 1));
    if (resume) {
      this.map = resume.map;
      this.map.status = 'running';
      delete this.map.stopReason;
      delete this.map.finishedAt;
      this.map.limits = limitsOf(opts);
      this.map.workers = workers;
      this.restore(resume.from);
    } else {
      this.map = newMap(opts.name, opts.url, opts.session, limitsOf(opts), workers);
      this.frontier.push({ state: SEED, depth: 0, retries: 0 });
    }
  }

  // --- resume -------------------------------------------------------------

  private restore(from: string | undefined): void {
    // Learn first, with every link the last run saw: the folds must be the same.
    for (const s of this.map.states) for (const el of s.elements) if (el.url !== undefined) this.learner.observe(el.url);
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
      s.elements.forEach((el, i) => {
        if (el.outcome.startsWith('skipped:')) return;
        const nav = this.navUrl(el, s);
        if (nav !== undefined && nav !== 'anchor') this.claimedPages.add(this.learner.literal(nav));
        else this.keyClaims.add(this.claimKey(s, s.elements, i));
        // Whatever the last run left half-way: queued when it died, or tried
        // while the site or the browser was down.
        if (['queued', 'pending', 'unreachable', 'error'].includes(el.outcome)) again(s, el.key, s.depth);
      });
    }
    this.map.unexplored = keep;
    this.map.hosts = [];
    // What was spent stays in the stats; the budget is for this run.
    this.spentBefore = this.map.stats.activations;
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
    return this.map.states.find((s) => s.id === id);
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
  private claimKey(state: MapState, els: { key: string; role: string; region: string }[], i: number): string {
    const el = els[i]!;
    if (CHROME_REGIONS.has(el.region)) return `*::${el.key}`;
    const near = els.filter((e) => e.role !== 'link' && e.region === el.region);
    const at = near.indexOf(el);
    const scope = state.path.keys.length > 0 ? `${state.urlTemplate}~${normalizeName(state.heading ?? '')}` : state.urlTemplate;
    return `${scope}::${el.key}::${near[at - 1]?.key ?? ''}>${near[at + 1]?.key ?? ''}`;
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
      pred = this.fetchText(`${parsed.origin}/robots.txt`).then((text) => (text === undefined ? () => true : parseRobots(text)));
      this.robots.set(parsed.origin, pred);
    }
    return (await pred)(`${parsed.pathname}${parsed.search}`);
  }

  private async addState(view: StateView, depth: number, path: MapState['path'], parent?: MapState, via?: string, blocked?: string): Promise<MapState> {
    for (const el of view.elements) if (el.url !== undefined) this.learner.observe(el.url);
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
    this.map.states.push(state);
    if (blocked !== undefined) {
      state.status = 'blocked';
      state.reason = blocked;
      return state;
    }
    const seedHost = hostOf(this.opts.url);
    for (const [i, el] of state.elements.entries()) {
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
        const claim = this.claimKey(state, state.elements, i);
        if (this.keyClaims.has(claim)) {
          el.outcome = 'skipped:seen';
          continue;
        }
        this.keyClaims.add(claim);
      }
      if (deny !== undefined) {
        el.outcome = `skipped:${deny}`;
        continue;
      }
      if (nav === undefined) {
        // The 2nd to 20th «Add to basket» of a list do to their item what the
        // first does to its own: one is enough to learn the call. Not so for
        // controls that only look alike: no name, or a number apart.
        const ordinal = Number(el.key.slice(el.key.lastIndexOf('|') + 1));
        const first = state.elements.find((e) => e.key === `${el.key.slice(0, el.key.lastIndexOf('|'))}|0`);
        const alike = el.name === '' || (first !== undefined && first.name.trim() !== el.name.trim());
        if (ordinal >= (alike ? MAX_ALIKE : 1)) {
          el.outcome = 'skipped:repeat';
          continue;
        }
      } else {
        if (isExternal(nav, seedHost)) {
          el.outcome = 'external';
          this.map.external.push({ state: state.id, name: el.name, url: nav });
          continue;
        }
        if (!(await this.robotsAllow(nav))) {
          el.outcome = 'skipped:robots';
          continue;
        }
        if (!this.claimPage(state, el.key, nav, depth)) {
          el.outcome = this.claimedPages.has(this.learner.literal(nav)) ? 'skipped:duplicate-link' : 'skipped:folded';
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
    for (const [i, l] of links.entries()) {
      if (isExternal(l.url, hostOf(this.opts.url)) || denyReason(l.name, { skip: this.opts.skip, include: this.opts.include }) !== undefined || denyUrl(l.url) !== undefined) continue;
      if (!(await this.robotsAllow(l.url))) continue;
      const key = `link|${normalizeName(l.name)}|${l.region}|${String(i)}`;
      if (this.claimedPages.has(this.learner.literal(l.url)) || state.elements.some((e) => e.key === key)) continue;
      this.learner.observe(l.url);
      const el: MapState['elements'][number] = { key, role: 'link', name: l.name, region: l.region, url: l.url, outcome: 'queued' };
      state.elements.push(el);
      if (!this.claimPage(state, key, l.url, state.depth)) el.outcome = 'skipped:folded';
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

  /** True when this page is to be visited: nobody has, and it is not one more
   * of a family already sampled. */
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

  private claimPage(state: MapState, key: string, url: string, depth: number): boolean {
    const literal = this.flatten(this.learner.literal(url));
    if (this.claimedPages.has(literal)) return false;
    const template = this.learner.template(url);
    if (template !== literal) {
      const fam = this.family(template);
      const known = fam.members.has(literal);
      fam.members.add(literal);
      if (fam.verdict === 'same' || fam.samples.size >= SAMPLES) {
        if (!known) fam.waiting.push({ state: state.id, key, url, depth });
        return false;
      }
      fam.samples.add(literal);
    }
    this.claimedPages.add(literal);
    return true;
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
    return item.state === SEED ? hostOf(this.opts.url) : hostOf(this.findState(item.state)?.url ?? this.opts.url);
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

  private async openWorker(w: Worker): Promise<void> {
    const open: Record<string, unknown> = { allowWrite: [], dialogs: 'dismiss', timeoutMs: Math.max(this.opts.actionTimeoutMs, 15_000) };
    if (this.opts.quietMs !== undefined) open.quietMs = this.opts.quietMs;
    // The workers reach the site the way the session they start from does.
    const proxy = loadProxy(sessionPaths(this.opts.session));
    if (proxy) open.proxy = proxyUrl(proxy);
    await this.deps.call(w.name, 'open', open);
    await this.deps.call(w.name, 'floodImport', { state: this.seedState });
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

  private readonly shouldStop = (): boolean => {
    this.checkStop();
    return this.stopReason !== undefined;
  };

  private async runItem(w: Worker, item: FloodItem): Promise<void> {
    const state = item.state === SEED ? undefined : this.findState(item.state);
    const visit = item.visit ?? (state === undefined ? this.opts.url : undefined);
    const host = visit !== undefined ? hostOf(visit) : this.hostFor(item);
    const reuse = visit === undefined && state !== undefined && w.current === state.hash;
    const cost = reuse ? 1 : visit !== undefined ? 1 : 2 + (state?.path.keys.length ?? 0);
    const params: Record<string, unknown> = {
      start: visit ?? state!.path.start,
      path: visit !== undefined ? [] : state!.path.keys,
      fill: this.opts.fill,
      timeoutMs: this.opts.actionTimeoutMs,
    };
    if (visit === undefined) {
      params.expect = state!.hash;
      if (item.key !== undefined) params.key = item.key;
      const name = state!.elements.find((e) => e.key === item.key)?.name ?? '';
      if (this.opts.include.some((i) => i !== '' && name.toLowerCase().includes(i.toLowerCase()))) params.allow = true;
    }

    const nav = state && item.key !== undefined && item.visit === undefined ? this.navUrl(state.elements.find((e) => e.key === item.key) ?? { role: '' }, { url: state.url }) : undefined;
    if (nav !== undefined && nav !== 'anchor') {
      // Queued before we knew that this parameter or fragment picks no screen.
      const literal = this.learner.literal(nav);
      const flat = this.flatten(literal);
      if (flat !== literal && (this.claimedPages.has(flat) || this.map.states.some((s) => this.flatten(this.learner.literal(s.url)) === flat))) {
        this.markElement(state, item.key, { outcome: 'skipped:duplicate-link' });
        return;
      }
    }

    if (!(await this.limiter.acquire(host, cost, this.shouldStop))) {
      this.frontier.putBack(item);
      return;
    }
    let result: StepResult;
    try {
      // Never longer than what is left of the flood, plus one action.
      const left = Math.max(0, this.deadline - this.clock.now()) + 4 * this.opts.actionTimeoutMs;
      const res = await this.deps.call(w.name, 'floodStep', params, { timeoutMs: Math.min(120_000, left) });
      result = res.data as StepResult;
    } catch (err) {
      this.limiter.release(host);
      const message = err instanceof Error ? err.message.split('\n')[0]! : String(err);
      this.log(`${w.name}: ${message}`);
      this.map.stats.errors += 1;
      if (!(await this.reopen(w))) {
        // It would fail everything it takes, faster than the others work.
        w.dead = true;
        this.log(`${w.name}: does not reopen; ${String(this.alive())} workers left`);
        this.frontier.putBack(item);
        if (this.alive() === 0) this.stopReason = 'no worker left';
        return;
      }
      if (item.retries < 1) this.frontier.requeue(item);
      else this.markElement(state, item.key, { outcome: 'error', error: message });
      return;
    }
    this.limiter.release(host);
    this.map.stats.actions += result.actions.length;
    if (item.key !== undefined && item.visit === undefined) this.map.stats.activations += 1;
    w.current = result.after.hash;
    this.pace(host, result.requests);
    try {
      await this.absorb(w, item, state, result);
    } catch (err) {
      // One page that breaks our own bookkeeping must not end the flood.
      const message = err instanceof Error ? err.message : String(err);
      this.log(`${w.name}: could not record ${item.key ?? 'the visit'}: ${message}`);
      this.map.stats.errors += 1;
      this.markElement(state, item.key, { outcome: 'error', error: message });
    }
  }

  private workers: Worker[] = [];
  private alive(): number {
    return this.workers.filter((w) => !w.dead).length;
  }

  private async reopen(w: Worker): Promise<boolean> {
    for (let i = 0; i < 2; i++) {
      try {
        await this.openWorker(w);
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

  private markElement(state: MapState | undefined, key: string | undefined, patch: { outcome: string; error?: string }): void {
    const el = state?.elements.find((e) => e.key === key);
    if (!el) return;
    el.outcome = patch.outcome;
    if (patch.error !== undefined) el.error = patch.error;
  }

  private botBlock(host: string, state: MapState | undefined, reason: string): void {
    const n = (this.hostBlocks.get(host) ?? 0) + 1;
    this.hostBlocks.set(host, n);
    this.limiter.pause(host, 30_000);
    this.log(`${host}: blocked (${reason}), pausing`);
    if (state === undefined) return;
    if (n >= 2) {
      // Two in a row: this host is done for this flood. What is left for it
      // goes to unexplored, where `flood resume` can pick it up another day.
      this.setHost(host, 'stopped', `${reason} twice in a row`);
      for (const it of this.frontier.drain((i) => this.hostFor(i) === host)) this.leaveUnexplored(it);
    }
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
    if (item.state === SEED) return;
    const u: FloodMap['unexplored'][number] = { state: item.state, depth: item.depth };
    if (item.key !== undefined) u.key = item.key;
    this.map.unexplored.push(u);
    this.markElement(this.findState(item.state), item.key, { outcome: 'pending' });
  }

  private async absorb(w: Worker, item: FloodItem, state: MapState | undefined, result: StepResult): Promise<void> {
    const host = this.hostFor(item);
    if (result.blocked !== undefined && BOT_BLOCKS.has(result.blocked)) this.botBlock(host, state, result.blocked);
    else this.hostBlocks.set(host, 0);

    if (item.visit !== undefined && state !== undefined) {
      if (!result.reached) return;
      const known = this.map.states.find((s) => this.sameScreen(s, result.before, true));
      const target = known ?? (await this.addState(result.before, state.depth + 1, { start: item.visit, keys: [] }, state, state.elements.find((e) => e.key === item.key)?.name));
      for (const req of result.requests) if (isEndpoint(req)) target.load.push(addEndpoint(this.map, req, w.name, { state: target.id }, this.pathOf));
      target.load = [...new Set(target.load)];
      this.markElement(state, item.key, { outcome: 'done' });
      const opener = state.elements.find((e) => e.key === item.key);
      if (opener) opener.to = target.id;
      return;
    }
    if (state === undefined) {
      // The seed visit.
      if (!result.reached) {
        this.stopReason = `seed unreachable: ${result.reachError ?? ''}`;
        return;
      }
      const seed = await this.addState(result.before, 0, { start: this.opts.url, keys: [] });
      for (const req of result.requests) {
        if (isEndpoint(req)) seed.load.push(addEndpoint(this.map, req, w.name, { state: seed.id }, this.pathOf));
      }
      seed.load = [...new Set(seed.load)];
      return;
    }
    if (state.status === 'unvisited') state.status = 'ok';

    const el = state.elements.find((e) => e.key === item.key);
    if (!el) return;
    const nav = this.navUrl(el, { url: state.url });
    if (!result.reached && state.altPath !== undefined && (state.path.start !== state.altPath.start || state.path.keys.length !== state.altPath.keys.length)) {
      // The URL alone does not get here: walk the way that did.
      state.path = state.altPath;
      this.frontier.retry({ ...item });
      return;
    }
    if (!result.reached) {
      if (nav !== undefined && nav !== 'anchor') this.judge(nav, undefined);
      const failures = (this.reachFailures.get(state.id) ?? 0) + 1;
      this.reachFailures.set(state.id, failures);
      el.outcome = 'unreachable';
      if (result.reachError !== undefined) el.error = result.reachError;
      if (failures >= 2 && state.status === 'ok') {
        state.status = 'unreachable';
        if (result.reachError !== undefined) state.reason = result.reachError;
        for (const it of this.frontier.drain((i) => i.state === state.id)) {
          this.markElement(state, it.key, { outcome: 'unreachable' });
        }
      }
      return;
    }
    this.reachFailures.set(state.id, 0);

    if (result.activated) el.action = { worker: w.name, id: result.activated.action };
    const trigger = { state: state.id, key: el.key, name: el.name };
    const endpoints = result.requests.filter((r) => r.phase === 'activate' && isEndpoint(r)).map((r) => addEndpoint(this.map, r, w.name, trigger, this.pathOf));
    if (endpoints.length > 0) el.endpoints = [...new Set(endpoints)];
    for (const url of result.popups ?? []) {
      if (!/^https?:/.test(url)) continue;
      if (isExternal(url, hostOf(this.opts.url))) {
        this.map.external.push({ state: state.id, name: el.name, url });
        continue;
      }
      const literal = this.learner.literal(url);
      if ((this.claimedPages.has(literal) && nav === undefined) || !(await this.robotsAllow(url))) continue;
      this.claimedPages.add(literal);
      if (state.depth + 1 > this.opts.depth + 1) continue;
      this.frontier.push({ state: state.id, key: el.key, depth: state.depth, retries: 0, visit: url });
    }

    if (result.activated?.denied !== undefined) {
      el.outcome = 'skipped:denylist';
      el.error = result.activated.denied;
      return;
    }
    if (result.activated?.error !== undefined) {
      if (nav !== undefined && nav !== 'anchor') this.judge(nav, undefined);
      el.outcome = 'error';
      el.error = result.activated.error;
      this.map.stats.errors += 1;
      return;
    }
    if (result.blocked !== undefined) {
      el.outcome = `blocked:${result.blocked}`;
      const moved = result.after.hash !== state.hash && !this.map.states.some((s) => s.hash === result.after.hash);
      if (moved) el.to = (await this.addState(result.after, state.depth + 1, { start: result.after.url, keys: [] }, state, el.name, result.blocked)).id;
      return;
    }
    if (result.after.url.startsWith('chrome-error:')) {
      // The navigation failed in the browser: most often a form post the
      // write guard aborted, which leaves Chromium on its error page.
      el.outcome = result.requests.some((r) => r.phase === 'activate' && r.blocked) ? 'blocked-write' : 'error';
      if (el.outcome === 'error') el.error = 'navigation failed';
      delete w.current;
      return;
    }
    if (result.after.url !== '' && isExternal(result.after.url, hostOf(this.opts.url))) {
      el.outcome = 'external';
      this.map.external.push({ state: state.id, name: el.name, url: result.after.url });
      delete w.current;
      return;
    }
    if (nav !== undefined && nav !== 'anchor') this.judge(nav, result.after.structure);
    if (result.after.hash === result.before.hash || result.after.hash === state.hash || this.sameScreen(result.after, state, result.navigated)) {
      el.outcome = result.dialogs.length > 0 && endpoints.length === 0 ? 'dismissed' : 'same';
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
    }
    el.outcome = 'done';
    el.to = target.id;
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

  save(): void {
    this.map.updatedAt = new Date().toISOString();
    mergeEndpoints(this.map, this.pathOf);
    for (const s of this.map.states) s.urlTemplate = this.learner.template(s.url);
    for (const h of this.map.hosts) h.rate = this.limiter.rateOf(h.host);
    this.map.folded = [...this.families]
      .filter(([, f]) => f.verdict === 'same' && f.members.size > f.samples.size)
      .map(([template, f]) => ({ template, links: f.members.size, visited: f.samples.size }));
    const paths = mapPaths(this.opts.dir);
    writeFileSync(`${paths.json}.tmp`, `${JSON.stringify(this.map, null, 1)}\n`, { mode: 0o600 });
    renameSync(`${paths.json}.tmp`, paths.json);
    writeFileSync(paths.md, `${formatMapMd(this.map, this.opts.mdBudget)}\n`, { mode: 0o600 });
  }

  // --- run ------------------------------------------------------------------

  async run(): Promise<FloodMap> {
    ensurePrivateDir(this.opts.dir);
    rmSync(mapPaths(this.opts.dir).stop, { force: true });
    if (!this.map.states.length && !(await this.robotsAllow(this.opts.url))) {
      throw new RastroError(`robots.txt disallows ${this.opts.url}`, 'pass --ignore-robots only for a site you are allowed to crawl');
    }
    try {
      const res = await this.deps.call(this.opts.session, 'floodExport', { site: hostOf(this.opts.url) }, { spawn: false, timeoutMs: 15_000 });
      this.seedState = res.data as SeedState;
      this.map.seed.seeded = this.seedState.cookies.length > 0 || this.seedState.origins.length > 0;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const why = code === 'ENOENT' || code === 'ECONNREFUSED' || /no browser open/.test(String(err)) ? 'is not running' : `could not hand over its login (${(err instanceof Error ? err.message : String(err)).split('\n')[0]!})`;
      this.log(`session ${this.opts.session} ${why}: workers start logged out`);
    }

    this.workers = this.map.workers.map((name) => ({ name }));
    let failure: unknown;
    try {
      // One worker that does not open is a slower flood, not a failed one.
      await Promise.all(
        this.workers.map((w) =>
          this.openWorker(w).catch((e: unknown) => {
            w.dead = true;
            failure ??= e;
            this.log(`${w.name}: did not open: ${(e instanceof Error ? e.message : String(e)).split('\n')[0]!}`);
          }),
        ),
      );
      if (this.alive() === 0) throw failure;
      failure = undefined;
      this.save();
      await Promise.all(
        this.workers.map((w) =>
          this.workerLoop(w).catch((e: unknown) => {
            failure ??= e;
            this.stopReason ??= `error: ${e instanceof Error ? e.message : String(e)}`;
            this.notify();
          }),
        ),
      );
    } finally {
      this.finish();
      await Promise.all(this.workers.map((w) => this.deps.call(w.name, 'close', {}, { spawn: false, timeoutMs: 15_000 }).catch(() => undefined)));
    }
    if (failure !== undefined) throw failure;
    return this.map;
  }

  private finish(): void {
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
    if (this.stopReason === 'stopped') this.map.status = 'stopped';
    else if (this.stopReason !== undefined) {
      this.map.status = this.stopReason.startsWith('seed') ? 'failed' : 'limit';
      this.map.stopReason = this.stopReason;
    } else if (beyondDepth || this.map.unexplored.length > 0) {
      this.map.status = 'limit';
      this.map.stopReason = this.map.hosts.some((h) => h.status !== 'ok') ? 'host stopped' : this.map.unexplored.some((u) => u.why === undefined) || beyondDepth ? 'depth' : 'some elements failed';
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
