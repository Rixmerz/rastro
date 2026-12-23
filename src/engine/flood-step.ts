// The worker half of a flood: inside one session, reach a state, activate one
// element through the normal action pipeline (source `flood`), and report
// what it caused. The coordinator (src/flood/coordinator.ts) decides what to
// try next; this file never does.

import { rmSync } from 'node:fs';
import { z } from 'zod';
import type { Locator, Page } from 'playwright-core';
import type { ActionKind, ActionRecord, AriaNode, RequestRecord, RpcResult } from '../core/types.ts';
import { RastroError } from '../core/types.ts';
import { sessionPaths } from '../core/paths.ts';
import { interactiveItems, findRef } from '../perception/view.ts';
import { captureBundle } from '../perception/locators.ts';
import { elementKeys, stateHash, structureHash, type FloodElement } from '../flood/state.ts';
import { fillerFor } from '../flood/policy.ts';
import { DANGER_IN_MESSAGE, dangerInMarkup, dangerInName, dangerInUrl, type ControlHint } from '../flood/danger.ts';
import { cookieForSite, cookieGoesTo, inSite, siteHosts } from '../flood/hosts.ts';
import { robotsCheck } from '../flood/robots.ts';
import type { SeedState, StateView, StepRequest, StepResult, WorkerRules } from '../flood/protocol.ts';
import { setCut, takeHeld, timersDone, wireScript } from './flood-wire.ts';
import type { EngineCore, RunActionInput } from './engine.ts';

const StepParamsSchema = z.object({
  start: z.string().default(''),
  path: z.array(z.string()).default([]),
  key: z.string().optional(),
  expect: z.string().optional(),
  fill: z.boolean().optional(),
  timeoutMs: z.number().positive().optional(),
  allow: z.boolean().optional(),
  allowPath: z.boolean().optional(),
  robots: z.record(z.string(), z.array(z.object({ allow: z.boolean(), pattern: z.string() }))).optional(),
  dry: z.boolean().optional(),
  keep: z.boolean().optional(),
});

const RulesSchema = z.object({
  hosts: z.array(z.object({ host: z.string(), port: z.string().optional(), wildcard: z.boolean() })),
  robots: z.record(z.string(), z.array(z.object({ allow: z.boolean(), pattern: z.string() }))),
  startUrl: z.string(),
});

const SeedStateSchema = z.object({
  cookies: z.array(
    z.object({
      name: z.string(),
      value: z.string(),
      domain: z.string(),
      path: z.string(),
      expires: z.number(),
      httpOnly: z.boolean(),
      secure: z.boolean(),
      sameSite: z.enum(['Strict', 'Lax', 'None']),
    }),
  ),
  origins: z.array(z.object({ origin: z.string(), localStorage: z.array(z.object({ name: z.string(), value: z.string() })), sessionStorage: z.array(z.object({ name: z.string(), value: z.string() })).optional(), indexedDB: z.array(z.unknown()).optional() })),
});

const TEXT_ROLES = new Set(['textbox', 'searchbox', 'spinbutton']);

/** Form fields a submit is preceded by; passwords, files and choices are left alone. */
const FILLABLE =
  'input:not([type]), input[type=text], input[type=email], input[type=search], input[type=tel], input[type=url], input[type=number], input[type=date], input[type=time], input[type=datetime-local], input[type=month], input[type=week], textarea';

interface Described extends StateView {
  withRefs: FloodElement[];
}

/** What the accessibility tree does not say about a page. */
interface PageFacts {
  anchors: string[];
  heading: string;
  scrolls: boolean;
  hidden: { name: string; url: string }[];
  concealed: string[];
  login: boolean;
}

async function pageFacts(page: Page): Promise<PageFacts> {
  return page
    .evaluate(() => {
      const visible = (el: Element | null): boolean => el !== null && el.checkVisibility();
      const hashes = [location.hash, ...Array.from(document.querySelectorAll('a[href^="#"]'), (a) => a.getAttribute('href') ?? '')].filter((h) => h.length > 1);
      const anchors = [...new Set(hashes)].filter((h) => {
        let id = h.slice(1);
        try {
          id = decodeURIComponent(id);
        } catch {
          // as written
        }
        const target = document.getElementById(id);
        // A tab panel is a target too, but its link is a control.
        return h === '#top' || (visible(target) && target!.getAttribute('role') !== 'tabpanel' && !/tab-?pane/.test(target!.className));
      });
      const h = document.querySelector('main h1, main h2, [role=main] h1, h1, h2');
      // Menus only: a hidden link anywhere else may be a trap for crawlers. It
      // is told apart, not dropped: the map says it was there.
      const MENU = 'nav, header, aside, details, [role=menu], [class*=menu], [class*=dropdown]';
      const hidden: { name: string; url: string }[] = [];
      const concealed = new Set<string>();
      for (const a of document.querySelectorAll<HTMLAnchorElement>('a[href]')) {
        if (!/^https?:$/.test(a.protocol) || (a.getAttribute('href') ?? '#').startsWith('#') || visible(a)) continue;
        if (hidden.length < 200 && a.closest(MENU) !== null && !/nofollow/.test(a.rel)) hidden.push({ name: (a.textContent ?? '').trim().slice(0, 80), url: a.href });
        else if (concealed.size < 300) concealed.add(a.href);
      }
      return {
        hidden,
        concealed: [...concealed],
        anchors,
        heading: (h?.textContent ?? '').trim().slice(0, 120),
        scrolls: (document.scrollingElement?.scrollHeight ?? 0) > innerHeight * 1.3,
        // One password and hardly anything else is a login; two are a sign-up,
        // and a page full of forms is itself.
        login:
          Array.from(document.querySelectorAll('input[type=password]')).filter(visible).length === 1 &&
          Array.from(document.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]), select, textarea')).filter(visible).length <= 3,
      };
    })
    .catch(() => ({ anchors: [], heading: '', scrolls: false, hidden: [], concealed: [], login: false }));
}

/** `href` as written → where it goes, for the links inside iframes: the page's
 * own address is not what they are relative to. */
async function frameLinks(page: Page, tree: AriaNode[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (page.frames().length < 2 || !interactiveItems(tree).some((e) => /^f\d+e/.test(e.ref))) return out;
  for (const frame of page.frames().slice(1, 20)) {
    const links = await frame
      .evaluate(() => Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'), (a) => [a.getAttribute('href') ?? '', a.href] as const).slice(0, 500))
      .catch(() => []);
    for (const [written, href] of links) if (!out.has(written)) out.set(written, href);
  }
  return out;
}

const SCROLL_KEY = 'scroll|page bottom|page|0';

function describeTree(rawUrl: string, title: string, tree: AriaNode[], facts: PageFacts, framed: Map<string, string> = new Map()): Described {
  const withRefs = elementKeys(interactiveItems(tree, { clickables: true }));
  let url = rawUrl;
  try {
    const u = new URL(rawUrl);
    if (facts.anchors.includes(u.hash) || u.hash === '') u.hash = '';
    url = u.href.replace(/#$/, '');
  } catch {
    // not a URL; left as written
  }
  // The snapshot gives a link's href as written (`/products/2`); the map
  // needs where it goes. Only `javascript:` and a bare `#` stay as written.
  for (const el of withRefs) {
    if (el.url === undefined || el.url === '#' || /^javascript:/i.test(el.url)) continue;
    try {
      el.url = (/^f\d+e/.test(el.ref) ? framed.get(el.url) : undefined) ?? new URL(el.url, url).href;
    } catch {
      // not a URL; left as written
    }
  }
  const scroll: FloodElement[] = facts.scrolls ? [{ key: SCROLL_KEY, role: 'scroll', name: 'page bottom', region: 'page', ref: '' }] : [];
  const elements = [...withRefs, ...scroll].map(({ ref: _ref, ...rest }) => rest);
  return {
    url,
    title,
    hash: stateHash(url, withRefs, facts.heading),
    structure: structureHash(withRefs),
    heading: facts.heading,
    anchors: facts.anchors,
    hidden: facts.hidden,
    concealed: facts.concealed,
    login: facts.login,
    elements,
    withRefs: [...withRefs, ...scroll],
  };
}

function kindFor(role: string): ActionKind {
  if (TEXT_ROLES.has(role)) return 'fill';
  if (role === 'combobox') return 'select';
  return 'click';
}

async function prefillForm(locator: Locator, timeout: number): Promise<void> {
  const form = locator.locator('xpath=ancestor::form[1]');
  if ((await form.count()) === 0) return;
  // The guard aborts the write anyway: what matters is seeing it. Native
  // validation (a required password, a pattern) would hide it.
  await form.evaluate((f: Element) => {
    if (!(f instanceof HTMLFormElement)) return;
    f.noValidate = true;
    for (const el of Array.from(f.elements)) {
      if (el instanceof HTMLSelectElement && el.value === '') {
        const next = Array.from(el.options).find((o) => o.value !== '' && !o.disabled);
        if (next) {
          el.value = next.value;
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      if (el instanceof HTMLInputElement && el.type === 'checkbox' && el.required && !el.checked) el.click();
    }
  }).catch(() => {});
  const fields = form.locator(FILLABLE);
  const count = Math.min(await fields.count(), 20);
  for (let i = 0; i < count; i++) {
    const field = fields.nth(i);
    try {
      if (!(await field.isVisible()) || !(await field.isEditable())) continue;
      if ((await field.inputValue()) !== '') continue;
      const info = await field.evaluate((el: Element) => ({
        type: el.getAttribute('type') ?? undefined,
        name: `${el.getAttribute('name') ?? ''} ${el.getAttribute('placeholder') ?? ''} ${el.id}`,
      }));
      await field.fill(fillerFor(info.type, info.name), { timeout });
    } catch {
      // A field that refuses a value is the page's business; the submit still runs.
    }
  }
}

/** Thrown before pressing, when a closer look says not to. */
class DeniedError extends Error {}
const DENIED = 'denied: ';

/** What the accessibility tree does not say about a control. */
async function hintOf(locator: Locator): Promise<ControlHint> {
  return locator.evaluate((el: Element) => {
    const attr = (node: Element | null, ...names: string[]): string => names.map((n) => node?.getAttribute(n) ?? '').join(' ').trim();
    const inner = Array.from(el.querySelectorAll('i,svg,use,img,span')).slice(0, 6);
    const button = el as HTMLButtonElement;
    const form = button.type === 'submit' ? button.form : null;
    const link = el.closest('a[href]');
    const urls = [attr(link, 'href'), attr(form, 'action'), attr(button, 'formaction'), ...['data-url', 'data-href', 'data-action', 'hx-get', 'hx-post'].map((n) => attr(el, n))];
    const handler = `${attr(el, 'onclick', 'data-action', 'ng-click', '@click', 'v-on:click', 'x-on:click')} ${attr(form, 'onsubmit')}`;
    return {
      title: attr(el, 'title', 'aria-label', 'aria-description', 'data-tooltip', 'data-original-title'),
      urls: urls.filter((u) => u !== ''),
      classes: [el, ...inner].map((n) => attr(n, 'class', 'id', 'data-icon', 'data-variant', 'href', 'alt')).join(' '),
      handler,
      confirms: el.closest('[data-confirm],[data-turbo-confirm],[hx-confirm]') !== null || /\bconfirm\s*\(/.test(handler),
      method: attr(el, 'data-method', 'data-turbo-method') || (el.hasAttribute('hx-delete') ? 'DELETE' : ''),
    };
  });
}

/** Text of the button Enter would press in this field's form. */
async function submitOf(locator: Locator): Promise<string> {
  return locator.evaluate((node: Element) => {
    const form = (node as HTMLInputElement).form;
    const button = form?.querySelector<HTMLElement>('button:not([type=button]):not([type=reset]), input[type=submit], input[type=image]');
    return button ? `${button.textContent ?? ''} ${button.getAttribute('value') ?? ''} ${button.getAttribute('aria-label') ?? ''} ${button.title}`.trim() : '';
  });
}

/** The input to `runAction` that activates `key` in whatever page is current
 * when the action starts. The key is resolved against the action's own
 * "before" snapshot, so the ref it clicks is the one that snapshot minted. */
function activation(key: string, role: string, fill: boolean, timeout: number, allow = false): RunActionInput {
  return {
    kind: kindFor(role),
    source: 'flood',
    perform: async (page: Page, ctx) => {
      if (key === SCROLL_KEY) {
        ctx.targetName = 'page bottom';
        await page.evaluate(() => scrollTo(0, document.scrollingElement?.scrollHeight ?? 0));
        await page.waitForTimeout(250);
        return;
      }
      const el = elementKeys(interactiveItems(ctx.beforeTree, { clickables: true })).find((e) => e.key === key);
      if (!el) throw new RastroError(`flood: element ${key} is not on the page`);
      ctx.targetName = el.name;
      const locator = page.locator(`aria-ref=${el.ref}`);
      try {
        ctx.target = await captureBundle(locator, findRef(ctx.beforeTree, el.ref) ?? undefined);
      } catch {
        // best effort, as in `act`
      }
      if (!allow) {
        const denied = dangerInMarkup(await hintOf(locator));
        if (denied !== undefined) throw new DeniedError(DENIED + denied);
      }
      if (TEXT_ROLES.has(el.role)) {
        if (!fill) {
          await press(page, locator, el, timeout);
          return;
        }
        if (ctx.target?.inputType === 'password') {
          await locator.click({ timeout });
          return;
        }
        // Enter presses the form's own button: what that button says, counts.
        const submit = allow ? '' : await submitOf(locator);
        if (dangerInName(submit) !== undefined) throw new DeniedError(`${DENIED}Enter would press «${submit.slice(0, 40)}»`);
        const value = fillerFor(ctx.target?.inputType, el.name);
        ctx.value = value;
        await locator.fill(value, { timeout });
        await locator.press('Enter', { timeout });
        await timersDone(page);
        return;
      }
      if (el.role === 'combobox') {
        const picked = await locator
          .evaluate((node: Element) => {
            if (!(node instanceof HTMLSelectElement) || node.options.length < 2) return null;
            const next = Array.from(node.options).find((o, i) => i !== node.selectedIndex && !o.disabled);
            return next ? next.value : null;
          })
          .catch(() => null);
        if (picked !== null) {
          ctx.value = picked;
          await locator.selectOption(picked, { timeout });
          await timersDone(page);
          return;
        }
      }
      if (fill && el.role === 'button') await prefillForm(locator, timeout);
      await press(page, locator, el, timeout);
      await timersDone(page);
    },
  };
}

/** Clicks; when something lies on top (a cookie wall, a newsletter), goes
 * under it: a link by its URL, a control by its own click event. */
async function press(page: Page, locator: Locator, el: FloodElement, timeout: number): Promise<void> {
  const covered = await locator
    .evaluate((node: Element) => {
      node.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = node.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return top !== null && top !== node && !node.contains(top) && !top.contains(node) && getComputedStyle(top).position !== 'static';
    })
    .catch(() => false);
  if (!covered) {
    await locator.click({ timeout });
    return;
  }
  const target = el.role === 'link' && el.url !== undefined && el.url !== '#' ? new URL(el.url, page.url()) : undefined;
  if (target !== undefined && /^https?:$/.test(target.protocol) && target.href.split('#')[0] !== page.url().split('#')[0]) {
    await page.goto(target.href, { timeout: Math.max(timeout, 15_000) });
    return;
  }
  // `aria-ref` only resolves in Playwright's own world, where dispatchEvent
  // does not look: the element's own click() runs the page's handlers alike.
  await locator.evaluate((node: Element) => {
    if (node instanceof HTMLElement) node.click();
  });
}

function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name) return v;
  return undefined;
}

/** What a session knows as a flood worker, from its `floodImport` on. */
interface Worker {
  seed: SeedState;
  rules: WorkerRules;
  /** The browser context that was seeded: another one is a relaunch. */
  context: unknown;
  /** Requests already told to the coordinator, and when the last step ended. */
  told: Set<string>;
  toldUntil: number;
  lastAction?: number;
  lease?: NodeJS.Timeout;
  leaseMs?: number;
}
const workers = new WeakMap<EngineCore, Worker>();

/** Page furniture: neither an action nor worth recording when it is held. */
const FURNITURE = /^(?:script|stylesheet|font|media)$/;

/** Decides, for one step, what the guard holds besides writes. The step reads
 * `refused` afterwards. */
class Gate {
  readonly refused: NonNullable<StepResult['refused']> = [];
  dry = false;
  private readonly rules: WorkerRules | undefined;
  private readonly cookies: SeedState['cookies'];
  private readonly checks = new Map<string, (path: string) => boolean>();
  allow: boolean;

  constructor(worker: Worker | undefined, allow: boolean) {
    this.rules = worker?.rules;
    this.cookies = worker?.seed.cookies ?? [];
    this.allow = allow;
    for (const [origin, rules] of Object.entries(worker?.rules.robots ?? {})) this.checks.set(origin, robotsCheck(rules));
  }

  readonly decide = (r: { url: string; resourceType: string; mainFrame: boolean }): 'blocked' | 'silent' | undefined => {
    if (this.dry) return FURNITURE.test(r.resourceType) || (r.resourceType === 'image' && dangerInUrl(r.url) === undefined) ? 'silent' : 'blocked';
    let u: URL;
    try {
      u = new URL(r.url);
    } catch {
      return undefined;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    if (r.resourceType === 'document') {
      // Another application of the same company would get the person's cookies
      // and whatever the flood pressed there. An embedded frame that receives
      // none is only decoration.
      if (this.rules && !inSite(r.url, this.rules.hosts) && (r.mainFrame || this.cookies.some((c) => cookieGoesTo(c.domain, u.hostname)))) {
        this.refused.push({ url: r.url, why: 'external' });
        return 'silent';
      }
      if (r.mainFrame && this.checks.get(u.origin)?.(`${u.pathname}${u.search}`) === false) {
        this.refused.push({ url: r.url, why: 'robots' });
        return 'silent';
      }
    }
    if (this.allow || FURNITURE.test(r.resourceType) || r.url === this.rules?.startUrl) return undefined;
    const word = dangerInUrl(r.url);
    if (word === undefined) return undefined;
    this.refused.push({ url: r.url, why: 'danger', detail: word });
    return 'blocked';
  };
}

export async function floodStep(core: EngineCore, raw: Record<string, unknown>): Promise<RpcResult> {
  const parsed = StepParamsSchema.safeParse(raw);
  if (!parsed.success) throw new RastroError(`invalid params: ${parsed.error.message}`);
  const params = parsed.data;
  const worker = workers.get(core);
  if (worker) renewLease(worker);
  if (worker && params.robots) Object.assign(worker.rules.robots, params.robots as WorkerRules['robots']);
  try {
    if (params.keep === true) return { text: 'ok', data: core.masked({ late: worker ? lateRequests(core, worker, []) : [] }) };
    return await takeStep(core, params, worker);
  } finally {
    if (worker) renewLease(worker);
  }
}

function toStepRequest(core: EngineCore, r: RequestRecord, action: number, phase: StepRequest['phase']): StepRequest {
  const req: StepRequest = { id: r.id, action, phase, method: r.method, url: r.url, resourceType: r.resourceType };
  if (r.status !== undefined) req.status = r.status;
  if (r.failed !== undefined) req.failed = r.failed;
  if (r.mimeType !== undefined) req.mimeType = r.mimeType;
  const retryAfter = headerValue(r.responseHeaders, 'retry-after');
  if (retryAfter !== undefined) req.retryAfter = retryAfter;
  const body = core.masked(r).postData;
  if (body !== undefined) req.body = body.slice(0, 4096);
  // Alone in its own browser, a flood can say when a request was made even if
  // the trace could not tie it to a click (an iframe, an EventSource).
  if (r.actionId === null || r.actionId === undefined) req.guess = true;
  return req;
}

const isFavicon = (r: RequestRecord): boolean => /\/favicon\.ico$/.test(r.url);

/** Requests since the last step that belong to none of `current`: a debounced
 * search, a poll that started late. They are their own action's, not the next
 * button's. */
function lateRequests(core: EngineCore, worker: Worker, current: number[]): StepRequest[] {
  const out: StepRequest[] = [];
  for (const r of core.store.requests({ since: worker.toldUntil })) {
    if (worker.told.has(r.id) || isFavicon(r)) continue;
    const action = r.actionId ?? worker.lastAction;
    if (action === undefined || current.includes(action)) continue;
    worker.told.add(r.id);
    out.push(toStepRequest(core, r, action, 'activate'));
  }
  worker.toldUntil = Math.max(worker.toldUntil, core.now() - 60_000);
  return out;
}

async function takeStep(core: EngineCore, params: z.infer<typeof StepParamsSchema>, worker: Worker | undefined): Promise<RpcResult> {
  const timeout = params.timeoutMs ?? 5_000;
  const fill = params.fill ?? true;
  const allow = params.allow === true;

  const actions: number[] = [];
  const requests: StepRequest[] = [];
  const popups: string[] = [];
  const dialogs: string[] = [];
  const downloads: string[] = [];
  const gate = new Gate(worker, allow || params.allowPath === true);
  let confirmed = false;
  let tabsOpened = 0;
  let blocked: string | undefined;

  const collect = (phase: StepRequest['phase'], action: ActionRecord): void => {
    const until = action.t1 ?? core.now();
    for (const r of core.store.requests({ since: action.t0, until })) {
      if ((r.actionId !== action.id && r.actionId !== null && r.actionId !== undefined) || isFavicon(r) || worker?.told.has(r.id)) continue;
      worker?.told.add(r.id);
      requests.push(toStepRequest(core, r, action.id, phase));
    }
    for (const ev of core.store.events({ since: action.t0, until, types: ['ws_open', 'ws_sent'] })) {
      const req: StepRequest = { id: `b${String(ev.id)}`, action: action.id, phase, method: 'WS', url: String(ev.data.url), resourceType: 'websocket' };
      if (typeof ev.data.payload === 'string') req.body = core.secrets.mask(ev.data.payload);
      requests.push(req);
    }
    for (const ev of core.store.events({ actionId: action.id })) {
      const d = ev.data;
      if (ev.type === 'blocked_write') {
        const req: StepRequest = {
          id: `b${String(ev.id)}`,
          action: action.id,
          phase,
          method: String(d.method),
          url: String(d.url),
          resourceType: 'write',
          blocked: true,
        };
        if (typeof d.body === 'string') req.body = d.body.slice(0, 4096);
        requests.push(req);
      } else if (ev.type === 'dialog') {
        dialogs.push(core.secrets.mask(String(d.message ?? '')));
        if (d.kind === 'confirm') confirmed = true;
      } else if (ev.type === 'tab_open') {
        tabsOpened += 1;
      } else if (ev.type === 'download') {
        downloads.push(String(d.filename ?? ''));
      }
    }
    if (action.summary?.blocked) blocked = action.summary.blocked;
  };

  const run = async (phase: StepRequest['phase'], input: RunActionInput): Promise<{ action?: ActionRecord; error?: string }> => {
    const lastBefore = core.store.lastAction()?.id ?? 0;
    let error: string | undefined;
    try {
      await core.runAction(input);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const action = core.store.lastAction();
    if (!action || action.id <= lastBefore) return { error: error ?? 'no action recorded' };
    actions.push(action.id);
    collect(phase, action);
    for (const held of await takeHeld(core.session!.activePage())) {
      requests.push({ id: `b${String(action.id)}`, action: action.id, phase, method: 'WS', url: held.url, resourceType: 'websocket', blocked: true, ...(held.body !== '' ? { body: core.secrets.mask(held.body) } : {}) });
    }
    popups.push(...(await closePopups(core)));
    return error === undefined ? { action } : { action, error };
  };

  const describe = async (): Promise<Described> => {
    const { url, title, tree } = await core.snapshotNow();
    const page = core.session!.activePage();
    const view = describeTree(url, title, tree, await pageFacts(page), await frameLinks(page, tree));
    const address = url.split('#')[0];
    const loaded = requests.findLast((r) => r.resourceType === 'document' && r.status !== undefined && r.url.split('#')[0] === address);
    if (loaded) view.status = loaded.status!;
    return view;
  };

  const reach = async (): Promise<string | undefined> => {
    const nav = await run('reach', {
      kind: 'goto',
      source: 'flood',
      perform: async (page) => {
        await page.goto(params.start, { timeout: Math.max(timeout, 15_000) });
      },
    });
    if (nav.error !== undefined) return nav.error;
    for (const key of params.path) {
      const view = await describe();
      const el = view.withRefs.find((e) => e.key === key);
      if (!el) return `path element ${key} is gone`;
      // It was pressed on the way here before; no second look at it.
      const step = await run('reach', activation(key, el.role, fill, timeout, true));
      if (step.error !== undefined) return step.error;
    }
    return undefined;
  };

  await core.ensureAlive();
  // A browser relaunched after a crash comes back without session cookies and
  // init scripts: seed it again, or the rest of the flood runs logged out.
  if (worker && worker.context !== core.session!.context) await seedContext(core, worker);
  core.session!.refuse = gate.decide;
  let before = await describe();
  let reused = params.key !== undefined && params.expect !== undefined && before.hash === params.expect;
  let reachError: string | undefined;
  if (!reused) reachError = await reach();
  if (reachError === undefined) {
    before = await describe();
    // Standing in the right state but missing the element (a menu that
    // closed): reach it properly once.
    if (reused && params.key !== undefined && !before.withRefs.some((e) => e.key === params.key)) {
      reused = false;
      reachError = await reach();
      if (reachError === undefined) before = await describe();
    }
  } else if (!core.session!.activePage().url().startsWith('chrome-error:')) {
    before = await describe();
  }

  const strip = ({ withRefs: _w, ...view }: Described): StateView => view;
  const result: StepResult = {
    reached: reachError === undefined,
    reused,
    before: strip(before),
    after: strip(before),
    navigated: false,
    requests,
    dialogs,
    popups,
    tabsOpened: 0,
    downloads,
    refused: gate.refused,
    actions,
  };
  if (reachError !== undefined) result.reachError = core.secrets.mask(reachError);

  gate.allow = allow;
  if (reachError === undefined && params.key !== undefined) {
    const el = before.withRefs.find((e) => e.key === params.key);
    if (!el) {
      result.reached = false;
      result.reachError = `element ${params.key} is not on the page`;
    } else {
      const input = activation(params.key, el.role, fill, timeout, allow || params.dry === true);
      const done = params.dry === true ? await pressDry(core, gate, () => run('activate', input)) : await run('activate', input);
      if (done.action) {
        result.activated = { action: done.action.id, kind: done.action.kind };
        const at = done.error?.indexOf(DENIED) ?? -1;
        if (at >= 0) result.activated.denied = core.secrets.mask(done.error!.slice(at + DENIED.length).split('\n')[0]!);
        else if (done.error !== undefined) result.activated.error = core.secrets.mask(done.error);
        result.navigated = (done.action.urlAfter ?? done.action.urlBefore) !== done.action.urlBefore;
      } else if (params.dry === true) {
        result.activated = { action: 0, kind: 'click', error: core.secrets.mask(done.error ?? '') };
      }
      result.after = strip(await describe());
    }
  }
  result.tabsOpened = tabsOpened;
  if (confirmed) result.confirmed = true;
  if (blocked !== undefined) result.blocked = blocked;
  if (worker) {
    const late = lateRequests(core, worker, actions);
    if (late.length > 0) result.late = late;
    worker.lastAction = actions.at(-1) ?? worker.lastAction;
  }

  const what = params.key === undefined ? `visit ${params.start}` : `activate ${params.key}`;
  return {
    text: `${what} · ${result.reached ? 'reached' : `unreachable: ${result.reachError ?? ''}`} · ${String(requests.length)} requests`,
    data: core.masked(result),
  };
}

/**
 * Presses something the flood would not press, with every way out of the
 * browser closed, to learn what it would have sent. A «Log out» may also wipe
 * the page's own storage, and an offline queue may keep the call for later:
 * the page is left while still cut and the storage put back as it was.
 */
async function pressDry<T extends { error?: string }>(core: EngineCore, gate: Gate, press: () => Promise<T>): Promise<T | { action?: undefined; error: string }> {
  const session = core.session!;
  const page = session.activePage();
  const storage = await session.context.storageState({ indexedDB: true });
  if (!(await setCut(page, true))) return { error: 'the network could not be cut on this page: not pressed' };
  const dialogs = session.dialogs;
  gate.dry = true;
  session.dialogs = 'accept';
  try {
    return await press();
  } finally {
    await page.evaluate(() => sessionStorage.clear()).catch(() => undefined); // seeded again on the next load
    await page.goto('about:blank').catch(() => undefined);
    const client = await session.context.newCDPSession(page);
    await client.send('ServiceWorker.enable').catch(() => undefined);
    await client.send('ServiceWorker.stopAllWorkers').catch(() => undefined);
    await client.detach().catch(() => undefined);
    session.dialogs = dialogs;
    gate.dry = false;
    await session.context.setStorageState(storage);
  }
}

/** Popups a click opened are recorded (tab_open) and then closed, so the next
 * step starts from the one tab the flood drives. */
async function closePopups(core: EngineCore): Promise<string[]> {
  const session = core.session;
  if (!session) return [];
  const urls: string[] = [];
  for (const tab of session.allTabs()) {
    if (tab.id === session.activeTabId) continue;
    if (tab.page.url() === 'about:blank') await tab.page.waitForURL((u) => u.href !== 'about:blank', { timeout: 1_000, waitUntil: 'commit' }).catch(() => {});
    urls.push(tab.page.url());
    await tab.page.close().catch(() => {});
  }
  return urls;
}

/** The seed session's cookies and storage, for the workers. Raw: it stays on
 * the local socket between two of the user's own processes, and no command
 * prints it. */
export async function floodExport(core: EngineCore, raw: Record<string, unknown> = {}): Promise<RpcResult> {
  const { url, hosts } = z.object({ url: z.string(), hosts: z.array(z.string()).default([]) }).parse(raw);
  const site = siteHosts(url, hosts);
  if (!core.session) return { text: 'no browser open: workers start logged out', data: { cookies: [], origins: [] } satisfies SeedState };
  const state = (await core.session.context.storageState({ indexedDB: true })) as SeedState;
  // sessionStorage belongs to a tab: take it from the ones open now, the
  // active one first.
  const tabs = [...core.session.allTabs()].sort((a, b) => Number(b.id === core.session!.activeTabId) - Number(a.id === core.session!.activeTabId));
  for (const tab of tabs) {
    if (!inSite(tab.page.url(), site)) continue;
    const got = await tab.page.evaluate(() => ({ origin: location.origin, items: Object.entries(sessionStorage).map(([name, value]) => ({ name, value: String(value) })) })).catch(() => undefined);
    if (!got) continue;
    state.page ??= { url: tab.page.url(), login: (await pageFacts(tab.page)).login };
    if (got.items.length === 0) continue;
    let o = state.origins.find((x) => x.origin === got.origin);
    if (!o) state.origins.push((o = { origin: got.origin, localStorage: [] }));
    o.sessionStorage ??= got.items;
  }
  // Only this site's: the workers have no business with the bank the person
  // also has open. An API on another host counts when the site's pages call it.
  const apis = new Set<string>();
  for (const r of core.store.requests()) {
    if (r.resourceType !== 'xhr' && r.resourceType !== 'fetch') continue;
    const from = headerValue(r.requestHeaders, 'origin') ?? headerValue(r.requestHeaders, 'referer');
    if (from !== undefined && inSite(from, site) && URL.canParse(r.url)) apis.add(new URL(r.url).hostname);
  }
  state.cookies = state.cookies.filter((c) => cookieForSite(c.domain, site, apis));
  state.origins = state.origins.filter((o) => inSite(o.origin, site));
  return { text: `${String(state.cookies.length)} cookies, ${String(state.origins.length)} origins`, data: state };
}

/** Makes this session a flood worker: the seed's storage, the flood's rules,
 * and a lease. A worker nobody has talked to for `leaseMs` closes itself, so a
 * coordinator that was killed leaves no browser with the person's session. */
export async function floodImport(core: EngineCore, raw: Record<string, unknown>): Promise<RpcResult> {
  const parsed = z.object({ state: SeedStateSchema, rules: RulesSchema, leaseMs: z.number().positive().optional(), worker: z.string().regex(/^flood-[\w-]+$/).optional() }).safeParse(raw);
  if (!parsed.success) throw new RastroError(`invalid seed state: ${parsed.error.message}`);
  const { state, rules, leaseMs, worker: name } = parsed.data;
  await core.ensureAlive();
  const previous = workers.get(core);
  clearTimeout(previous?.lease);
  const worker: Worker = { seed: state as SeedState, rules: rules as WorkerRules, context: undefined, told: previous?.told ?? new Set(), toldUntil: core.now() };
  if (leaseMs !== undefined) worker.leaseMs = leaseMs;
  if (name !== undefined && !previous) {
    // Its profile is a copy of the person's session: it goes with the process,
    // however that ends.
    process.once('exit', () => rmSync(sessionPaths(name).profile, { recursive: true, force: true }));
  }
  workers.set(core, worker);
  await seedContext(core, worker);
  renewLease(worker);
  return { text: `seeded ${String(state.cookies.length)} cookies, ${String(state.origins.length)} origins`, data: { cookies: state.cookies.length, origins: state.origins.length } };
}

function renewLease(worker: Worker): void {
  clearTimeout(worker.lease);
  if (worker.leaseMs === undefined) return;
  // The daemon shuts down on SIGTERM exactly as on `close`.
  worker.lease = setTimeout(() => process.kill(process.pid, 'SIGTERM'), worker.leaseMs);
  worker.lease.unref();
}

/** Exactly the seed's session: a cookie or a token left by an earlier flood of
 * the same name is another login (or an expired one). */
async function seedContext(core: EngineCore, worker: Worker): Promise<void> {
  const context = core.session!.context;
  const { cookies, origins } = worker.seed;
  await context.addInitScript(...wireScript(DANGER_IN_MESSAGE));
  await context.setStorageState({ cookies, origins: origins.map(({ sessionStorage: _s, ...o }) => o) } as never);
  worker.context = context;
  const withSession = origins.filter((o) => (o.sessionStorage?.length ?? 0) > 0);
  if (withSession.length === 0) return;
  await context.addInitScript((list: { origin: string; sessionStorage?: { name: string; value: string }[] }[]) => {
    const mine = list.find((o) => o.origin === location.origin);
    if (!mine || sessionStorage.getItem('__rastro_seeded') !== null) return;
    sessionStorage.setItem('__rastro_seeded', '1');
    for (const { name, value } of mine.sessionStorage ?? []) sessionStorage.setItem(name, value);
  }, withSession);
}
