// The worker half of a flood: inside one session, reach a state, activate one
// element through the normal action pipeline (source `flood`), and report
// what it caused. The coordinator (src/flood/coordinator.ts) decides what to
// try next; this file never does.

import { z } from 'zod';
import type { Locator, Page } from 'playwright-core';
import type { ActionKind, ActionRecord, AriaNode, RpcResult } from '../core/types.ts';
import { RastroError } from '../core/types.ts';
import { interactiveItems, findRef } from '../perception/view.ts';
import { captureBundle } from '../perception/locators.ts';
import { elementKeys, stateHash, structureHash, type FloodElement } from '../flood/state.ts';
import { denyHint, denyReason, denyUrl, fillerFor, isExternal, type ControlHint } from '../flood/policy.ts';
import type { SeedState, StateView, StepRequest, StepResult } from '../flood/protocol.ts';
import type { EngineCore, RunActionInput } from './engine.ts';

const StepParamsSchema = z.object({
  start: z.string(),
  path: z.array(z.string()),
  key: z.string().optional(),
  expect: z.string().optional(),
  fill: z.boolean().optional(),
  timeoutMs: z.number().positive().optional(),
  /** Elements the user asked for by name: no second look at their markup. */
  allow: z.boolean().optional(),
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
      // Menus only: a hidden link anywhere else may be a trap for crawlers.
      const hidden = Array.from(document.querySelectorAll<HTMLAnchorElement>('nav a[href], header a[href], aside a[href], details a[href], [role=menu] a[href], [class*=menu] a[href], [class*=dropdown] a[href]'))
        .filter((a) => !visible(a) && /^https?:$/.test(a.protocol) && !/nofollow/.test(a.rel) && (a.getAttribute('href') ?? '#').startsWith('#') === false)
        .slice(0, 60)
        .map((a) => ({ name: (a.textContent ?? '').trim().slice(0, 80), url: a.href }));
      return { hidden, anchors, heading: (h?.textContent ?? '').trim().slice(0, 120), scrolls: (document.scrollingElement?.scrollHeight ?? 0) > innerHeight * 1.3 };
    })
    .catch(() => ({ anchors: [], heading: '', scrolls: false, hidden: [] }));
}

const SCROLL_KEY = 'scroll|page bottom|page|0';

function describeTree(rawUrl: string, title: string, tree: AriaNode[], facts: PageFacts): Described {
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
      el.url = new URL(el.url, url).href;
    } catch {
      // not a URL; left as written
    }
  }
  const scroll: FloodElement[] = facts.scrolls ? [{ key: SCROLL_KEY, role: 'scroll', name: 'page bottom', region: 'page', ref: '' }] : [];
  const elements = [...withRefs, ...scroll].map(({ ref: _ref, ...rest }) => rest);
  return { url, title, hash: stateHash(url, withRefs, facts.heading), structure: structureHash(withRefs), heading: facts.heading, anchors: facts.anchors, hidden: facts.hidden, elements, withRefs: [...withRefs, ...scroll] };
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

/** The input to `runAction` that activates `key` in whatever page is current
 * when the action starts. The key is resolved against the action's own
 * "before" snapshot, so the ref it clicks is the one that snapshot minted. */
export class DeniedError extends Error {}

/** Name, title, href, icon classes and inline handler of a control. */
async function hintOf(locator: Locator): Promise<ControlHint & { labels: string }> {
  return locator.evaluate((el: Element) => {
    const inner = Array.from(el.querySelectorAll('i,svg,use,img,span')).slice(0, 6);
    const button = el as HTMLButtonElement;
    return {
      title: `${el.getAttribute('title') ?? ''} ${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('aria-description') ?? ''}`.trim(),
      href: el.closest('a[href]')?.getAttribute('href') ?? '',
      classes: [el, ...inner].map((n) => `${n.getAttribute('class') ?? ''} ${n.id} ${n.getAttribute('data-icon') ?? ''} ${n.getAttribute('href') ?? ''} ${n.getAttribute('alt') ?? ''}`).join(' '),
      handler: `${el.getAttribute('onclick') ?? ''} ${el.getAttribute('data-action') ?? ''} ${el.getAttribute('hx-get') ?? ''}`,
      formAction: button.type === 'submit' && button.form ? (button.getAttribute('formaction') ?? button.form.getAttribute('action') ?? '') : '',
      labels: '',
    };
  });
}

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
        const denied = denyHint(await hintOf(locator).catch(() => ({ title: '', href: '', classes: '', handler: '', formAction: '' })));
        if (denied !== undefined) throw new DeniedError(`denied: ${denied}`);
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
        const submit = await locator
          .evaluate((node: Element) => {
            const form = (node as HTMLInputElement).form;
            const button = form?.querySelector<HTMLElement>('button:not([type=button]):not([type=reset]), input[type=submit], input[type=image]');
            return button ? `${button.textContent ?? ''} ${button.getAttribute('value') ?? ''} ${button.getAttribute('aria-label') ?? ''} ${button.title}`.trim() : '';
          })
          .catch(() => '');
        if (!allow && denyReason(submit, { skip: [], include: [] }) !== undefined) throw new DeniedError(`denied: Enter would press «${submit.slice(0, 40)}»`);
        const value = fillerFor(ctx.target?.inputType, el.name);
        ctx.value = value;
        await locator.fill(value, { timeout });
        await locator.press('Enter', { timeout });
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
          return;
        }
      }
      if (fill && el.role === 'button') await prefillForm(locator, timeout);
      await press(page, locator, el, timeout);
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

/** What each worker was seeded with, and into which browser context. */
const seeds = new WeakMap<EngineCore, { state: SeedState; context: unknown }>();

export async function floodStep(core: EngineCore, raw: Record<string, unknown>): Promise<RpcResult> {
  const parsed = StepParamsSchema.safeParse(raw);
  if (!parsed.success) throw new RastroError(`invalid params: ${parsed.error.message}`);
  const params = parsed.data;
  const timeout = params.timeoutMs ?? 5_000;
  const fill = params.fill ?? true;

  const actions: number[] = [];
  const requests: StepRequest[] = [];
  const popups: string[] = [];
  const dialogs: string[] = [];
  const downloads: string[] = [];
  let tabsOpened = 0;
  let blocked: string | undefined;

  const collect = (phase: StepRequest['phase'], action: ActionRecord): void => {
    const until = action.t1 ?? core.now();
    for (const r of core.store.requests({ since: action.t0, until })) {
      // Alone in its own browser, a flood can say who asked for a request the
      // trace could not tie to a click (an iframe navigation, an EventSource).
      const loose = r.actionId === null || r.actionId === undefined;
      if ((r.actionId !== action.id && !loose) || (loose && /\/favicon\.ico$/.test(r.url))) continue;
      const masked = core.masked(r);
      const req: StepRequest = { id: r.id, action: action.id, phase, method: r.method, url: r.url, resourceType: r.resourceType };
      if (r.status !== undefined) req.status = r.status;
      if (r.failed !== undefined) req.failed = r.failed;
      if (r.mimeType !== undefined) req.mimeType = r.mimeType;
      const retryAfter = headerValue(r.responseHeaders, 'retry-after');
      if (retryAfter !== undefined) req.retryAfter = retryAfter;
      if (masked.postData !== undefined) req.body = masked.postData.slice(0, 4096);
      if (loose) req.guess = true;
      requests.push(req);
    }
    for (const ev of core.store.events({ since: action.t0, until })) {
      if (ev.type !== 'ws_open') continue;
      requests.push({ id: `b${String(ev.id)}`, action: action.id, phase, method: 'WS', url: String(ev.data.url), resourceType: 'websocket' });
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
    popups.push(...(await closePopups(core)));
    return error === undefined ? { action } : { action, error };
  };

  const describe = async (): Promise<Described> => {
    const { url, title, tree } = await core.snapshotNow();
    return describeTree(url, title, tree, await pageFacts(core.session!.activePage()));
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
      const step = await run('reach', activation(key, el.role, fill, timeout));
      if (step.error !== undefined) return step.error;
    }
    return undefined;
  };

  await core.ensureAlive();
  // A browser relaunched after a crash comes back without session cookies and
  // init scripts: seed it again, or the rest of the flood runs logged out.
  const seeded = seeds.get(core);
  if (seeded && seeded.context !== core.session!.context) await floodImport(core, { state: seeded.state });
  core.session!.denyGet = denyUrl;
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
    tabsOpened,
    downloads,
    actions,
  };
  if (reachError !== undefined) result.reachError = core.secrets.mask(reachError);

  if (reachError === undefined && params.key !== undefined) {
    const el = before.withRefs.find((e) => e.key === params.key);
    if (!el) {
      result.reached = false;
      result.reachError = `element ${params.key} is not on the page`;
    } else {
      const done = await run('activate', activation(params.key, el.role, fill, timeout, params.allow === true));
      if (done.action) {
        result.activated = { action: done.action.id, kind: done.action.kind };
        const denied = done.error === undefined ? undefined : /denied: (.*)$/m.exec(done.error)?.[1];
        if (denied !== undefined) result.activated.denied = denied;
        else if (done.error !== undefined) result.activated.error = core.secrets.mask(done.error);
        result.navigated = (done.action.urlAfter ?? done.action.urlBefore) !== done.action.urlBefore;
      }
      result.after = strip(await describe());
    }
  }
  if (blocked !== undefined) result.blocked = blocked;

  const what = params.key === undefined ? `visit ${params.start}` : `activate ${params.key}`;
  return {
    text: `${what} · ${result.reached ? 'reached' : `unreachable: ${result.reachError ?? ''}`} · ${String(requests.length)} requests`,
    data: core.masked(result),
  };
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
  if (!core.session) return { text: 'no browser open: workers start logged out', data: { cookies: [], origins: [] } satisfies SeedState };
  const state = (await core.session.context.storageState({ indexedDB: true })) as SeedState;
  // sessionStorage belongs to a tab: take it from the ones open now.
  for (const tab of core.session.allTabs()) {
    const got = await tab.page.evaluate(() => ({ origin: location.origin, items: Object.entries(sessionStorage).map(([name, value]) => ({ name, value: String(value) })) })).catch(() => undefined);
    if (!got || got.items.length === 0) continue;
    let o = state.origins.find((x) => x.origin === got.origin);
    if (!o) state.origins.push((o = { origin: got.origin, localStorage: [] }));
    o.sessionStorage ??= got.items;
  }
  // Only this site's: a worker's profile stays on disk, and has no business
  // with the bank the user also has open.
  if (typeof raw.site === 'string') {
    const site = raw.site;
    state.cookies = state.cookies.filter((c) => !isExternal(`http://${c.domain.replace(/^\./, '')}/`, site));
    state.origins = state.origins.filter((o) => !isExternal(o.origin, site));
  }
  return { text: `${String(state.cookies.length)} cookies, ${String(state.origins.length)} origins`, data: state };
}

export async function floodImport(core: EngineCore, raw: Record<string, unknown>): Promise<RpcResult> {
  const parsed = SeedStateSchema.safeParse(raw.state);
  if (!parsed.success) throw new RastroError(`invalid seed state: ${parsed.error.message}`);
  const state = parsed.data;
  await core.ensureAlive();
  // Exactly the seed's session: a cookie or a token left by an earlier flood
  // of the same name is another login (or an expired one).
  await core.session!.context.setStorageState({ cookies: state.cookies, origins: state.origins.map(({ sessionStorage: _s, ...o }) => o) } as never);
  seeds.set(core, { state: state as SeedState, context: core.session!.context });
  const origins = state.origins.filter((o) => (o.sessionStorage?.length ?? 0) > 0);
  if (origins.length > 0) {
    await core.session!.context.addInitScript((list: { origin: string; sessionStorage?: { name: string; value: string }[] }[]) => {
      const mine = list.find((o) => o.origin === location.origin);
      if (!mine || sessionStorage.getItem('__rastro_seeded') !== null) return;
      sessionStorage.setItem('__rastro_seeded', '1');
      for (const { name, value } of mine.sessionStorage ?? []) sessionStorage.setItem(name, value);
    }, origins);
  }
  return { text: `seeded ${String(state.cookies.length)} cookies, ${String(state.origins.length)} origins`, data: { cookies: state.cookies.length, origins: state.origins.length } };
}
