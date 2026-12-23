// Implements the `Engine` RPC surface: every command an agent or the CLI can
// issue against a session. Orchestrates session.ts (browser lifecycle),
// recorder.ts (trace capture) and the pure attribution/format modules.

import { appendFileSync, chmodSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { request as playwrightRequest, type Locator, type Page } from 'playwright-core';
import type {
  ActionKind,
  ActionRecord,
  AriaNode,
  CallContext,
  EffectSummary,
  Engine,
  EventBucket,
  EventType,
  LocatorBundle,
  RequestRecord,
  RpcResult,
} from '../core/types.ts';
import { errorKind, RastroError, type ErrorKind } from '../core/types.ts';
import { parseParams } from '../core/params.ts';
import { toNavigableUrl } from '../core/target.ts';
import { loadProxy, parseProxy, proxyFor, saveProxy, type ProxySettings } from '../core/proxy.ts';
import { ensureSessionDirs, sessionPaths, type SessionPaths } from '../core/paths.ts';
import { describeBinding, loadBinding, OWN_PROFILE, resolveProfileRef, sameProfile, saveBinding } from '../core/profiles.ts';
import { TraceStore } from '../store/db.ts';
import { BodyStore } from '../store/bodies.ts';
import { assertRaw, closeTrace } from '../store/at-rest.ts';
import { SecretRegistry, MASK, isSensitiveFieldName, maskBody, maskDeep, maskHeaders, maskText, maskUrlSecrets } from '../security/redact.ts';
import { playwrightError } from '../perception/pw-error.ts';
import { writePrivateFile } from '../core/files.ts';
import { secretValues } from '../perception/secret-fields.ts';
import { assertMethodAllowed, assertProfileAllowed, loadPolicy, type Policy } from '../security/policy.ts';
import { fence, plural, quote, sanitize } from '../format/text.ts';
import { buildView, findRef, formatView, interactiveItems, nameOf, newInteractiveCount } from '../perception/view.ts';
import { ExtraRefs, findExtraControls, hintFor, type ExtraControls } from '../perception/controls.ts';
import { maskPasswords } from '../perception/passwords.ts';
import { captureBundle } from '../perception/locators.ts';
import { diffPages } from '../perception/page-diff.ts';
import { attributeEvent, attributeRequests, type ActionWindow } from '../attribution/attribute.ts';
import { waitForQuiet } from '../attribution/quiet.ts';
import { buildSummary, describeDialog, describeDownload, formatSent, formatSummary, withLateRequests } from '../format/summary.ts';
import {
  formatConsole,
  formatCookies,
  formatDetail,
  formatEffects,
  formatHistory,
  formatRequest,
  formatStorage,
  formatTabs,
  formatTrace,
  shortUrl,
  toCurl,
} from '../format/output.ts';
import { toHar } from '../export/har.ts';
import { toPerfetto } from '../export/perfetto.ts';
import { toReport } from '../export/report.ts';
import { Session, type DialogAnswer, type SeenDialog, type TabRecord } from './session.ts';
import { ActParamsSchema, checkActParams, locateByText, performAct, storedEntry, targetLabel, withStored, type ActParams } from './act.ts';
import { enterSecret } from './secret-entry.ts';
import { assertSecretFor } from '../security/secret-use.ts';
import { parseSecretRef, secretGet } from '../security/vault.ts';
import { explainActionError } from './action-error.ts';
import { formatSize, reserveFile } from './downloads.ts';
import { fillForm, FillFormSchema, runSteps, StepsSchema, type ActOutcome } from './form.ts';
import { WaitParamsSchema, waitFor } from './wait.ts';
import { allow, approve, describeHeld, describePermissions, initialPermissions, narrowPermissions, navigableUrl, notePermissions, setPermissions } from './permissions.ts';
import { describeViewport, parseViewport } from './viewport.ts';
import { describeSettings, loginSite, mergeSettings, needsRestart, resolveSettings, sameSettings, SettingsSchema, type Settings } from './settings.ts';
import { resolveAttach } from './attach.ts';
import { Recorder } from './recorder.ts';
import { SANDBOX_WARNING, sandboxDisabled } from './launch.ts';
import { formatTraffic, searchTraffic } from './search.ts';
import { pruneToSize, traceCapBytes } from '../store/retention.ts';
import { cancelled, PageNotResponding, within } from './deadline.ts';
import { detectBlocked } from './blocked.ts';
import { VERSION } from '../version.ts';
import { FlowController } from './flows.ts';
import { assertInsideDirs } from '../security/sandbox.ts';
import { finishText, normalizeText, readText, type ReadOptions, type ReadResult } from '../perception/read.ts';
import { markdownAlternate, readLlms, readMarkdown } from '../perception/signals.ts';
import { answerText, findPageTool, formatPageTools, listPageTools } from './page-tools.ts';
import { CookieJar } from '../link/jar.ts';
import { SessionBusy, withFileLock } from '../link/runtime/lock.ts';
import { linkFlow } from './link.ts';
import { runRoutineInBrowser, type RoutineRunInput } from './routine-run.ts';
import { formatRoutineResult } from '../routines/result.ts';
import { floodExport, floodImport, floodStep } from './flood-step.ts';

/** Controls of one view that get a word on what they look like or why they are invalid. */
const MAX_HINTS = 40;

/** A blocked write's body is kept for `effects` and flood maps up to this size. */
const MAX_BLOCKED_BODY_BYTES = 64 * 1024;

/** Characters of a page tool's answer that are passed on. */
const MAX_TOOL_ANSWER = 8000;

const OpenParamsSchema = z.object({
  url: z.string().optional(),
  headed: z.boolean().optional(),
  allowWrite: z.array(z.string()).optional(),
  allowUpload: z.array(z.string()).optional(),
  allowHosts: z.array(z.string()).optional(),
  allowFiles: z.array(z.string()).optional(),
  approveWrites: z.boolean().optional(),
  implied: z.boolean().optional(),
  dialogs: z.enum(['accept', 'dismiss']).optional(),
  pwTrace: z.boolean().optional(),
  quietMs: z.number().positive().optional(),
  maxWindowMs: z.number().positive().optional(),
  timeoutMs: z.number().positive().optional(),
  /** `browser[:profile]` to borrow an installed browser's profile, or `rastro` for the session's own. */
  profile: z.string().optional(),
  /** Work on a temporary private copy of that profile. */
  copy: z.boolean().optional(),
  viewport: z.string().optional(),
  mobile: z.boolean().optional(),
  settings: SettingsSchema.optional(),
  /** Port, endpoint or name of the person's open browser. */
  attach: z.string().optional(),
  /** What the project's rastro.config.yaml says; anything explicit wins. */
  defaults: z.object({ settings: SettingsSchema, viewport: z.string().optional(), mobile: z.boolean().optional(), source: z.string() }).optional(),
});

const ViewportParamsSchema = z.object({
  size: z.string().optional(),
  mobile: z.boolean().optional(),
  scale: z.number().positive().optional(),
});

const ViewParamsSchema = z.object({
  region: z.string().optional(),
  all: z.boolean().optional(),
  urls: z.boolean().optional(),
  find: z.string().optional(),
  from: z.number().int().positive().optional(),
});

const DialogSchema = z.object({ answer: z.enum(['accept', 'dismiss']).optional(), text: z.string().optional() });

/** A text can only be the answer of somebody who accepts. */
function answerOf(p: { dialog?: 'accept' | 'dismiss' | undefined; dialogText?: string | undefined }): { dialog?: DialogAnswer } {
  if (p.dialog === 'dismiss' && p.dialogText !== undefined) throw new RastroError('a dialog text only goes with accept');
  if (p.dialog === undefined && p.dialogText === undefined) return {};
  return { dialog: { action: p.dialog ?? 'accept', ...(p.dialogText === undefined ? {} : { text: p.dialogText }) } };
}

const NavParamsSchema = z.object({ url: z.string().optional() });
const RefParamsSchema = z.object({ ref: z.string() });
const RequestParamsSchema = z.object({
  id: z.string(),
  body: z.boolean().optional(),
  full: z.boolean().optional(),
  curl: z.boolean().optional(),
  reveal: z.boolean().optional(),
});
const RevealParamsSchema = z.object({ reveal: z.boolean().optional() });
const ExportParamsSchema = z.object({
  format: z.enum(['har', 'perfetto', 'pw-trace']),
  path: z.string().optional(),
  bodies: z.boolean().optional(),
  reveal: z.boolean().optional(),
  force: z.boolean().optional(),
});
const ActionIdSchema = z.object({ action: z.union([z.number(), z.string()]).transform((v) => Number(v)) });
const RoutineRunParamsSchema = z.object({
  file: z.string(),
  limitMs: z.number().positive().optional(),
  trustedOnly: z.boolean().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});
const FlowLinkParamsSchema = z.object({
  file: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
  from: z.number().optional(),
  to: z.number().optional(),
  limitMs: z.number().positive().optional(),
});
const ReadParamsSchema = z.object({
  region: z.string().optional(),
  ref: z.string().optional(),
  find: z.string().optional(),
  max: z.number().int().positive().optional(),
  /** The site's own text for agents instead of what the page shows. */
  as: z.enum(['markdown', 'llms']).optional(),
});
const CloseParamsSchema = z.object({ keepRaw: z.boolean().optional(), bodies: z.enum(['remove', 'mask']).optional() });
const ReplayParamsSchema = z.object({ id: z.string(), yes: z.boolean().optional() });

const parse = parseParams;

/** Event types that concern a specific request; per S1/R7 these inherit
 * their bucket/actionId from that request rather than being classified on
 * their own. */
const NETWORK_EVENT_TYPES: EventType[] = ['request', 'response', 'redirect', 'request_failed', 'ws_open', 'ws_close'];

function isRequestRecordLike(node: Record<string, unknown>): node is Record<string, unknown> & {
  requestHeaders: Record<string, string>;
  responseHeaders?: Record<string, string>;
  postData?: string;
} {
  return typeof node.method === 'string' && typeof node.url === 'string' && typeof node.requestHeaders === 'object' && node.requestHeaders !== null;
}

function isCookieRecordLike(node: Record<string, unknown>): boolean {
  return typeof node.name === 'string' && typeof node.domain === 'string' && typeof node.value === 'string' && typeof node.httpOnly === 'boolean';
}

function headerValueOf(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

/** Runs in the page. */
function detailInPage(el: Element): {
  tag: string;
  href?: string;
  formMethod?: string;
  formAction?: string;
  inputType?: string;
  testId?: string;
  disabled: boolean;
  value?: string;
  options?: string[];
  help?: string;
} {
  const tag = el.localName;
  const form = el.closest('form');
  const said = (ids: string | null): string => (ids ?? '').split(/\s+/).map((id) => (id === '' ? '' : (document.getElementById(id)?.textContent ?? ''))).join(' ').trim();
  const given = <K extends string, V>(key: K, value: V | null | undefined | ''): Partial<Record<K, V>> => (value === null || value === undefined || value === '' ? {} : ({ [key]: value } as Partial<Record<K, V>>));
  const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
  const value = field && !/^(?:checkbox|radio|submit|button|reset|image|file)$/.test(el.type) ? el.value : el instanceof HTMLSelectElement ? Array.from(el.selectedOptions, (o) => o.label.trim()).join(', ') : (el as HTMLElement).isContentEditable ? (el as HTMLElement).innerText.trim() : undefined;
  return {
    tag,
    ...given('href', tag === 'a' ? el.getAttribute('href') : undefined),
    ...given('formMethod', form?.getAttribute('method')),
    ...given('formAction', form?.getAttribute('action')),
    ...given('inputType', tag === 'input' ? (el.getAttribute('type') ?? 'text') : undefined),
    ...given('testId', el.getAttribute('data-testid') ?? el.getAttribute('data-test') ?? el.getAttribute('data-qa')),
    disabled: (el as HTMLInputElement).disabled === true,
    ...(value === undefined ? {} : { value }),
    ...(el instanceof HTMLSelectElement ? { options: Array.from(el.options, (o) => o.label.trim()).slice(0, 200) } : {}),
    ...given('help', said(el.getAttribute('aria-describedby')) || said(el.getAttribute('aria-errormessage')) || el.getAttribute('title') || el.getAttribute('placeholder')),
  };
}

function proxyKey(proxy: ProxySettings | null): string {
  return proxy === null ? '' : [proxy.server, proxy.username ?? '', proxy.password ?? ''].join(' ');
}

function whyNoBody(rec: RequestRecord): string {
  if (rec.bodyMissing !== undefined) return rec.bodyMissing;
  if (rec.failed !== undefined) return 'the request failed';
  if (rec.status === undefined) return 'no answer yet';
  if (rec.method === 'HEAD' || rec.status === 204 || rec.status === 304 || (rec.status >= 300 && rec.status < 400)) return `a ${rec.method === 'HEAD' ? 'HEAD request' : String(rec.status)} has none`;
  return ['document', 'xhr', 'fetch'].includes(rec.resourceType) ? 'it had not arrived when it was asked for, or it is empty' : `bodies of type ${rec.resourceType} are not kept`;
}

/** R6: pure so a timed-out quiet window is testable without a real page.
 * `waiting` is the request the page was still waiting for, if any. */
export function withWindowCutNote(text: string, timedOut: boolean, maxWindowMs: number, waiting?: string): string {
  if (!timedOut) return text;
  return `${text} · window cut at ${maxWindowMs}ms${waiting === undefined ? '' : ` (still waiting for ${sanitize(waiting, 80)})`}`;
}

/** Silence that closes an action's window. Short, because what arrives after
 * it is not lost: the next command adopts it (`adoptLate`). */
const QUIET_MS = Number(process.env.RASTRO_QUIET_MS) || 200;
/** A click or a fill on an element that is not ready. Navigations and flow
 * steps keep the longer `timeoutMs`. */
const ACTION_TIMEOUT_MS = 5000;
/** How long a page gets to describe itself. */
const PAGE_READ_MS = 10_000;
/** What a failed action waits for the page to settle before telling its effects. */
const FAILED_WINDOW_MS = 1000;
const CLOSE_TAB_MS = 5000;
/** The trace is measured against its cap every this many actions. */
const PRUNE_EVERY = 50;
/** Late events worth a word that no request stands for. */
const LATE_EVENTS: EventType[] = ['blocked_write', 'write_sent', 'download', 'dialog'];

interface SessionConfig {
  quietMs: number;
  maxWindowMs: number;
  timeoutMs: number;
  actionTimeoutMs: number;
  pwTrace: boolean;
}

/** Passed to `perform`; a target step (flow/human capture) can seed
 * `ctx.target` up front by passing `RunActionInput.target` instead of
 * computing it from a live `Locator` mid-perform, the way `act()` does. */
export interface RunActionCtx {
  beforeTree: AriaNode[];
  /** How many dialogs the session had seen when the action began. */
  dialogsBefore: number;
  target?: LocatorBundle;
  targetName?: string;
  value?: string;
  secret: boolean;
  /** What the step itself learned, printed after the summary. */
  note?: string;
  /** Asked once the page has settled, for what only shows then: the value a
   * field ended up with. */
  after?: () => Promise<string | undefined>;
  /** Drop target of a drag. */
  to?: LocatorBundle;
  /** Requests the step sent itself, outside the page: its effects by definition. */
  requests: string[];
}

/** Input to `runAction`, the pipeline every action (agent `act`, a flow step,
 * a captured human event) funnels through. `target`, when provided, is a
 * pre-resolved locator bundle (from a flow step, or from the in-page capture
 * script) rather than one `runAction` needs to derive from `ref`. */
export interface RunActionInput {
  kind: ActionKind;
  source: ActionRecord['source'];
  ref?: string;
  target?: LocatorBundle;
  value?: string;
  secret?: boolean;
  targetName?: string;
  /** Session time the gesture was made, when that is before this call: a recorded one waits its turn. */
  startedAt?: number;
  /** Ends the wait for quiet: the next gesture is already here. */
  cut?: () => boolean;
  /** How to answer the questions it opens; the session's policy otherwise. */
  dialog?: DialogAnswer;
  /** Kept with the action so that a flow can repeat it. */
  record?: Pick<ActionRecord, 'values' | 'button' | 'modifiers' | 'until' | 'vault'>;
  /** The next action follows at once: wait for the page to react, not for silence. */
  quick?: boolean;
  /** How the caller named the target, for error messages. */
  label?: string;
  perform: (page: Page, ctx: RunActionCtx) => Promise<void>;
}

/** Settling time of a field in the middle of a form. */
const QUICK_QUIET_MS = 60;
/** How long to look for the download that made a navigation stop. */
const DOWNLOAD_GRACE_MS = 1000;

/** The engine's actual logic; `createEngine` wraps it into the RPC-shaped
 * `Engine` object the daemon/CLI/flow runner call. Public helpers
 * (`runAction`, `snapshotNow`, `resolveRef`, `store`, `secrets`, `session`)
 * are what a future flow runner reuses. */
export class EngineCore implements Engine {
  readonly store: TraceStore;
  readonly secrets = new SecretRegistry();
  session: Session | undefined;
  /** The person's limits, read once: editing the file takes a new session, on purpose. */
  readonly policy: Policy;

  private readonly bodies: BodyStore;
  private readonly paths: SessionPaths;
  private readonly recorder: Recorder;
  private readonly attachPromises = new Map<Page, Promise<void>>();
  // Epoch ms of the session's t=0. Persisted in the store so a daemon restart
  // keeps one monotonic timeline; otherwise new action windows would overlap
  // events recorded by the previous daemon and steal their attribution.
  private readonly sessionStartEpoch: number;
  private config: SessionConfig = { quietMs: QUIET_MS, maxWindowMs: 5000, timeoutMs: 30000, actionTimeoutMs: ACTION_TIMEOUT_MS, pwTrace: false };
  private readonly flows: FlowController;
  private closed = false;
  private sessionHeaded = false;
  private settings: Settings = {};
  /** Something the next answer must say, whatever was asked: that the page
   * crashed, what arrived late (R2). */
  private notices: string[] = [];
  /** The RPC call being served, as the daemon described it. */
  private call: CallContext | undefined;
  private readonly extraRefs = new ExtraRefs();
  /** Answer for the questions of the next action, set by `dialog`. */
  private armedDialog: DialogAnswer | undefined;
  /** Downloads by key: the action that started it once that action has ended
   * without it, and whether it is still going. */
  private readonly downloadState = new Map<number, { running: boolean; lateFor?: number; endedAt?: number }>();
  private readonly downloadUrls = new Set<string>();
  private actionRunning = false;
  /** Tabs that closed themselves during the action, said in its own line. */
  private fellBack: { tabId: string; backTo: string }[] = [];
  private readonly secretsFile: string;

  private constructor(paths: SessionPaths, policy: Policy) {
    this.paths = paths;
    this.policy = policy;
    this.store = TraceStore.open(paths.db);
    const existing = this.store.getSession();
    if (existing) {
      this.sessionStartEpoch = Date.parse(existing.startedAt);
    } else {
      this.sessionStartEpoch = Date.now();
      this.store.setSession({
        name: paths.root.split('/').pop() ?? 'default',
        startedAt: new Date(this.sessionStartEpoch).toISOString(),
        mode: 'agent',
      });
    }
    this.bodies = new BodyStore(paths.bodies);
    this.recorder = new Recorder(this.store, this.bodies, () => this.now());
    this.flows = new FlowController(this);
    // S3: secrets are in-memory only by default, so masking goes blind after
    // a daemon restart even though the values that produced it are still on
    // disk (the profile). Persist them ourselves in a 0600 file next to the
    // db, and reload on construction.
    this.secretsFile = join(paths.root, 'secrets');
    this.loadPersistedSecrets();
    this.wrapSecretPersistence();
    pruneToSize(this.store, this.bodies, traceCapBytes());
  }

  /** Loads secrets persisted by a previous process (S3) before anything else
   * can add one, so the reload itself never re-triggers a write. */
  private loadPersistedSecrets(): void {
    if (!existsSync(this.secretsFile)) return;
    for (const line of readFileSync(this.secretsFile, 'utf8').split('\n')) {
      if (line) this.secrets.add(line);
    }
  }

  /**
   * `secrets` is a plain `SecretRegistry`; other modules (the flow runner)
   * call `.add` on it directly, not through the engine, so persistence has
   * to be wired at the shared instance rather than only around this class's
   * own call site. `secrets` itself stays `readonly` — only the method on
   * the object it points to is replaced.
   */
  private wrapSecretPersistence(): void {
    const add = this.secrets.add.bind(this.secrets);
    this.secrets.add = (value: string): void => {
      const isNew = value.length >= 3 && !this.secrets.has(value);
      add(value);
      if (isNew) this.persistSecret(value);
    };
  }

  private persistSecret(value: string): void {
    appendFileSync(this.secretsFile, `${value}\n`, { mode: 0o600 });
    chmodSync(this.secretsFile, 0o600);
  }

  /**
   * S1/S3: deep-masks any value before it leaves the process as an RpcResult
   * `.data` field, or before an aria snapshot is written to disk. Every
   * string is run through the secret registry (so a typed password/OTP never
   * shows up verbatim, wherever it landed); a `RequestRecord`-shaped or
   * `CookieRecord`-shaped node additionally gets the same header/body/value
   * masking its formatted text already has. `reveal` (only meaningful for
   * request/cookies/storage, which expose it as a param) skips all of it.
   */
  /** `maskData` for callers outside the class (the flood worker). */
  masked<T>(value: T): T {
    return this.maskData(value);
  }

  private maskData<T>(value: T, reveal = false): T {
    if (reveal) return value;
    return maskDeep(value, (text) => this.secrets.mask(text), {
      object: (node) => {
        const obj = { ...node };
        if (isRequestRecordLike(obj)) {
          const headers = obj.requestHeaders;
          obj.requestHeaders = maskHeaders(headers, false);
          if (obj.responseHeaders) obj.responseHeaders = maskHeaders(obj.responseHeaders, false);
          if (typeof obj.postData === 'string') {
            obj.postData = maskBody(obj.postData, headerValueOf(headers, 'content-type'), false);
          }
        }
        if (isCookieRecordLike(obj)) obj.value = MASK;
        return obj;
      },
    });
  }

  /** The daemon announces each call before making it, and `undefined` after. */
  setCall(call: CallContext | undefined): void {
    this.call = call;
    if (call === undefined) return;
    this.resumeRuns();
    // Nothing more may be written in the name of a caller that gave up on the answer.
    call.signal.addEventListener('abort', () => {
      if (this.call === call) this.stopRun('the caller stopped waiting');
    }, { once: true });
  }

  /** Reads and clears what the next answer must say first. */
  takeNotice(): string {
    const text = this.notices.map((n) => `${n}\n`).join('');
    this.notices = [];
    return this.secrets.mask(text);
  }

  /** Options for a Playwright call: its limit, and the signal that stops it
   * for real when the client goes away. */
  limits(timeout = this.timeoutMs): { timeout: number; signal?: AbortSignal } {
    return this.call ? { timeout, signal: this.call.signal } : { timeout };
  }

  /** True once whoever asked for the running call is gone. */
  get isCancelled(): boolean {
    return this.call?.signal.aborted === true;
  }

  static async create(sessionName: string, policy: Policy = loadPolicy()): Promise<EngineCore> {
    const paths = sessionPaths(sessionName);
    ensureSessionDirs(paths);
    return new EngineCore(paths, policy);
  }

  now(): number {
    return performance.timeOrigin + performance.now() - this.sessionStartEpoch;
  }

  async shutdown(): Promise<void> {
    // R17: `close()` (RPC) and the daemon's own shutdown hook both call this;
    // without the guard the second call hits a closed DatabaseSync.
    if (this.closed) return;
    this.closed = true;
    if (this.session) await this.session.close().catch(() => {});
    this.recorder.close();
    this.store.close();
  }

  // --- session lifecycle -------------------------------------------------

  requireSession(): Session {
    if (!this.session) throw new RastroError('no browser open', 'run rastro open <url>');
    return this.session;
  }

  /** Public for the flow runner and human-capture handler: both need a live
   * page outside of an action (waits, condition checks, capture install). */
  async ensureAlive(): Promise<Page> {
    if (this.isCancelled) throw cancelled();
    const session = this.requireSession();
    const lost = session.tab(session.activeTabId)?.page.url() ?? this.lastUrl;
    if (session.dead) {
      // R2: the whole context/browser closed unexpectedly (not just one
      // tab) — relaunch instead of leaving every later call failing with
      // "Target page, context or browser has been closed". `relaunch()`
      // recreates tabs through the same hooks passed at `open()`, so
      // `onPageCreated` still wires the recorder up for us.
      await session.relaunch();
      if (this.config.pwTrace) await this.startTracing();
      await this.returnTo(session, lost, 'the browser closed; relaunched');
    } else if (session.needsRecovery()) {
      const other = session.tab(session.activeTabId) === undefined ? session.allTabs().at(-1) : undefined;
      if (other) {
        this.notices.push(`tab ${session.activeTabId} is closed; now on ${other.id}`);
        session.activeTabId = other.id;
      } else {
        await session.recover();
        await this.returnTo(session, lost, 'the page crashed');
      }
    }
    const page = session.activePage();
    await this.attachPromises.get(page);
    this.lastUrl = page.url();
    return page;
  }

  private async startTracing(): Promise<void> {
    await this.requireSession().context.tracing.start({ screenshots: true, snapshots: true });
  }

  /** Where the session was, for when its browser disappears. */
  private lastUrl: string | undefined;

  /** Goes back to the address a crash took away, and leaves word of it. */
  private async returnTo(session: Session, url: string | undefined, what: string): Promise<void> {
    const page = session.activePage();
    await this.attachPromises.get(page);
    let where = '';
    if (url !== undefined && /^https?:/.test(url)) {
      this.adoptLate();
      const since = this.now();
      const back = await page.goto(url, { ...this.limits(PAGE_READ_MS), waitUntil: 'domcontentloaded' }).then(() => true, () => false);
      // This load is Rastro's own, not something the last action caused.
      for (const r of this.store.requests({ since })) if (r.bucket === null) this.store.setRequestAttribution(r.id, null, 'unattributed');
      where = back ? ` · back at ${shortUrl(url)}, without what was typed on it` : ` · ${shortUrl(url)} did not load again`;
    }
    this.notices.push(`recovered: ${what}${where}`);
  }

  /** The browser was opened by `flow check`, which allows no write: nobody chose that for what comes next. */
  openedToCheck = false;

  async open(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(OpenParamsSchema, rawParams);
    const launching = !this.session;
    const attach = params.attach === undefined ? undefined : resolveAttach(params.attach);
    if (attach !== undefined) {
      this.checkAttach(params, attach.endpoint);
      assertProfileAllowed(this.policy, attach.ref);
    }
    const defaults = launching && attach === undefined ? params.defaults : undefined;
    // The proxy is not one of them once here: replays and floods need it too (core/proxy.ts).
    const { proxy, ...asked } = params.settings ?? {};
    const askedProxy = proxy?.trim();
    const site = params.url === undefined ? (launching ? undefined : this.lastUrl) : toNavigableUrl(params.url);
    const settings = mergeSettings(launching ? (defaults?.settings ?? {}) : this.settings, loginSite(asked, site));
    // Before anything starts or closes: a typo must not cost the open page.
    const login = settings.httpAuth === undefined ? null : parseSecretRef(settings.httpAuth.slice(settings.httpAuth.indexOf(':') + 1));
    if (login !== null) assertSecretFor({ entry: login, declared: false }, settings.httpAuthOrigin, this.policy);
    for (const secret of resolveSettings(settings).secrets) this.secrets.add(secret);
    let note = '';
    let copied = '';
    // Nobody chose what a browser that `flow check` started allows: this is its real opening.
    const unchosen = this.openedToCheck;
    this.openedToCheck = false;

    if (params.copy && (params.profile === undefined || params.profile.trim().toLowerCase() === OWN_PROFILE)) {
      throw new RastroError('a copy of which profile?', 'rastro open --profile <browser[:profile]> --copy', 'usage');
    }
    if (params.profile !== undefined) {
      const wanted = params.profile.trim().toLowerCase() === OWN_PROFILE ? null : resolveProfileRef(params.profile);
      if (wanted !== null) assertProfileAllowed(this.policy, `${wanted.browser}:${wanted.profileDirectory}`);
      if (this.session) {
        // The profile decides the browser process, like headed, but unlike
        // headed it cannot be switched under the agent's feet: the old one may
        // be the user's own browser profile, which has to be released first.
        const bound = loadBinding(this.paths);
        if (!sameProfile(bound, wanted) || (params.copy && !bound?.copy)) {
          throw new RastroError(
            'this session is already running on another profile',
            'close it first (rastro close), or open the profile in another session (-s name)',
          );
        }
      } else {
        saveBinding(this.paths, wanted !== null && params.copy ? { ...wanted, copy: true } : wanted);
      }
    }

    let newProxy = false;
    if (askedProxy !== undefined) {
      const wanted = askedProxy === '' || askedProxy.toLowerCase() === 'none' ? null : parseProxy(askedProxy);
      newProxy = proxyKey(loadProxy(this.paths) ?? null) !== proxyKey(wanted);
      if (attach !== undefined || (newProxy && this.session?.attached !== undefined)) throw new RastroError('attach cannot be combined with a proxy', "it is the person's browser as they have it", 'usage');
      if (wanted?.password !== undefined) this.secrets.add(wanted.password);
      saveProxy(this.paths, wanted);
    }

    // Checked before anything starts: a session left open by a refused address
    // would then have to be widened instead of opened right.
    const allowFiles = params.allowFiles ?? this.session?.permissions().allowFiles ?? [];
    const url = params.url === undefined ? undefined : navigableUrl(params.url, allowFiles, this.policy, launching ? 'rastro open <file> --allow-file' : 'rastro allow --file');

    if (!this.session) {
      this.config = {
        quietMs: params.quietMs ?? this.config.quietMs,
        maxWindowMs: params.maxWindowMs ?? this.config.maxWindowMs,
        timeoutMs: params.timeoutMs ?? this.config.timeoutMs,
        actionTimeoutMs: params.timeoutMs ?? this.config.actionTimeoutMs,
        pwTrace: params.pwTrace ?? false,
      };

      this.sessionHeaded = params.headed ?? false;
      const bound = attach === undefined ? loadBinding(this.paths) : null;
      if (bound !== null) assertProfileAllowed(this.policy, `${bound.browser}:${bound.profileDirectory}`);
      // An explicit allowlist wins for this run; otherwise the one saved with
      // the borrowed profile applies.
      const permissions = initialPermissions(this.policy, params, bound?.allowWrite);
      const session = await Session.launch(
        this.paths,
        { headed: params.headed, dialogs: params.dialogs, settings, ...permissions, ...(attach !== undefined ? { attach } : {}) },
        {
          onPageCreated: (tab: TabRecord) => {
            const attaching = this.recorder.attach(tab.page, tab.id);
            attaching.catch(() => undefined); // a tab can close while it is being wired
            this.attachPromises.set(tab.page, attaching);
            // A new tab is activity: without this, a click that only opens a
            // popup (no network/DOM change on the opener) can go quiet before
            // the popup's own `tab_open` event has been recorded, dropping it
            // from the action's attribution window.
            this.recorder.markActivity();
          },
          onTabOpen: (tabId, url) => {
            this.store.addEvent({ t: this.now(), type: 'tab_open', actionId: null, bucket: null, tabId, requestId: null, data: { tabId, url } });
          },
          onTabClose: (tabId) => {
            this.recorder.detachTab(tabId);
            this.store.addEvent({ t: this.now(), type: 'tab_close', actionId: null, bucket: null, tabId, requestId: null, data: { tabId } });
          },
          onTabFallback: (tabId, backTo) => {
            this.recorder.markActivity();
            if (this.actionRunning) this.fellBack.push({ tabId, backTo });
            else this.notices.push(`tab ${tabId} closed, back on ${backTo}`);
          },
          onDialog: (tabId, dialog: SeenDialog) => {
            this.recorder.markActivity();
            this.store.addEvent({ t: this.now(), type: 'dialog', actionId: null, bucket: null, tabId, requestId: null, data: { ...dialog } });
          },
          onDownloadStart: (tabId, key, filename, url) => {
            this.recorder.markActivity();
            // One the server took its time to answer starts after its action.
            const late = this.actionRunning ? undefined : this.store.lastAction()?.id;
            this.downloadState.set(key, { running: true, ...(late === undefined ? {} : { lateFor: late }) });
            this.downloadUrls.add(url);
            this.store.addEvent({ t: this.now(), type: 'download_start', actionId: late ?? null, bucket: late === undefined ? null : 'attributed', tabId, requestId: null, data: { key, filename, url } });
          },
          onDownload: (tabId, key, file) => {
            const lateFor = this.downloadState.get(key)?.lateFor;
            this.downloadState.set(key, { running: false, endedAt: this.now() });
            // Its action is over: it belongs to it all the same, and somebody
            // has to be told that the file is there.
            this.store.addEvent({ t: this.now(), type: 'download', actionId: lateFor ?? null, bucket: lateFor === undefined ? null : 'attributed', tabId, requestId: null, data: { key, ...file } });
            if (lateFor !== undefined) this.notices.push(`from #${String(lateFor)}: ${describeDownload({ ...file })}`);
          },
          onBlockedWrite: (tabId, method, url, host, body, contentType) => {
            const data: Record<string, unknown> = { method, url, host };
            // What the click would have sent. Masked before it is stored, not
            // only on output: it never reached a server, so nothing downstream
            // (a link, a replay) needs the raw value.
            if (body !== undefined && Buffer.byteLength(body) <= MAX_BLOCKED_BODY_BYTES) {
              data.body = this.secrets.mask(maskBody(body, contentType, false));
              if (contentType !== undefined) data.contentType = contentType;
            }
            this.store.addEvent({ t: this.now(), type: 'blocked_write', actionId: null, bucket: null, tabId, requestId: null, data });
          },
          onBlockedRequest: (tabId, method, url) => {
            const host = URL.canParse(url) ? new URL(url).host || 'local file' : '';
            this.store.addEvent({ t: this.now(), type: 'blocked_request', actionId: null, bucket: null, tabId, requestId: null, data: { method, url, host } });
          },
          onWorkerSocketSent: (tabId, url, message) => {
            this.recorder.markActivity();
            this.store.addEvent({ t: this.now(), type: 'ws_sent', actionId: null, bucket: null, tabId, requestId: null, data: { url, bytes: message.length, payload: message } });
          },
          onHeldWrite: (write) => {
            if (write.networkId !== undefined) this.recorder.noteHeld(write.networkId);
            this.store.addEvent({ t: this.now(), type: 'held_write', actionId: null, bucket: null, tabId: write.tabId, requestId: null, data: { id: write.id, what: describeHeld(this, write) } });
          },
          onWriteSent: (tabId, method, url, resourceType, _networkId, held) => {
            this.recorder.markActivity();
            this.store.addEvent({ t: this.now(), type: 'write_sent', actionId: null, bucket: null, tabId, requestId: null, data: { method, url, resourceType, ...(held === undefined ? {} : { held }) } });
          },
          onRequestSeen: (tabId, method, url, resourceType, networkId) => {
            this.recorder.noteSighting(networkId, tabId, method, url, resourceType);
          },
          onWriteBody: (method, url, body) => {
            this.recorder.noteWriteBody(method, url, body);
          },
          onCrash: (tabId) => {
            this.recorder.detachTab(tabId);
            this.store.addEvent({ t: this.now(), type: 'crash', actionId: null, bucket: null, tabId, requestId: null, data: { target: tabId } });
          },
        },
        this.policy,
      );
      this.session = session;
      this.settings = settings;
      copied = await session.describeCopy();
      if (defaults !== undefined) note = `from ${defaults.source}: ${[describeSettings(defaults.settings), defaults.viewport].filter(Boolean).join(' · ') || 'nothing'}`;
      notePermissions(this, 'open', describePermissions(session.permissions()));
      if (this.config.pwTrace) await this.startTracing();
    } else {
      // R10: `open` on an already-open session must not silently drop these
      // params — apply them to the live session instead of ignoring them.
      this.config = {
        quietMs: params.quietMs ?? this.config.quietMs,
        maxWindowMs: params.maxWindowMs ?? this.config.maxWindowMs,
        timeoutMs: params.timeoutMs ?? this.config.timeoutMs,
        actionTimeoutMs: params.timeoutMs ?? this.config.actionTimeoutMs,
        pwTrace: this.config.pwTrace,
      };
      const next = unchosen ? initialPermissions(this.policy, params, loadBinding(this.paths)?.allowWrite) : narrowPermissions(this.session, params);
      setPermissions(this, next, 'open');
      if (params.dialogs !== undefined) this.session.applyOptions({ dialogs: params.dialogs });
      if (params.pwTrace && !this.config.pwTrace) {
        await this.startTracing();
        this.config.pwTrace = true;
        this.notices.push('recording for export pw-trace from now on; earlier actions are not in it');
      }
      // Headed is not a per-request option: it decides the browser process, so
      // switching it means relaunching, and the new value has to travel with
      // the call. Relying on the session to "keep" it left `record start`
      // relaunching headless on an already-open session.
      const headed = params.headed ?? this.sessionHeaded;
      const changed = !sameSettings(settings, this.settings);
      if (this.session.attached !== undefined && (changed || newProxy || headed !== this.sessionHeaded)) {
        throw new RastroError("this is the person's own browser: its window and settings are theirs", 'use another session (-s name) for different ones');
      }
      const restart = newProxy || needsRestart(this.settings, settings);
      if (restart || headed !== this.sessionHeaded) {
        const back = this.lastUrl;
        let lost = '';
        await this.session.relaunch(headed, settings);
        this.sessionHeaded = headed;
        if (this.config.pwTrace) await this.startTracing();
        if (params.url === undefined && back !== undefined && /^https?:/.test(back)) {
          await this.ensureAlive();
          // The new browser stands even if the page does not load in it.
          await this.session.activePage().goto(back, { ...this.limits(), waitUntil: 'domcontentloaded' }).catch((err: unknown) => {
            lost = ` · could not go back to ${sanitize(back, 200)}: ${explainActionError(err, { kind: 'goto' }).message}`;
          });
        }
        if (restart || lost) note = `browser restarted with: ${this.describeSetup(settings) || 'its own settings'}${lost}`;
      } else if (changed) await this.session.applySettings(settings);
      this.settings = settings;
    }

    const page = await this.ensureAlive();
    await this.importCookieJar();
    const viewport = params.viewport ?? (params.mobile === undefined ? defaults?.viewport : undefined);
    const mobile = params.mobile ?? (params.viewport === undefined ? defaults?.mobile : undefined);
    if (viewport !== undefined || mobile !== undefined) {
      await this.session!.setEmulation(parseViewport(viewport ?? 'mobile', { mobile }));
    }
    const result: RpcResult = url
      ? await this.runAction({
          kind: 'open',
          source: 'agent',
          value: url,
          perform: (page, ctx) => this.navigate(page, url, ctx),
        })
      : { text: `session open · ${page.url()}`, data: { url: page.url() } };
    if (launching && sandboxDisabled()) result.text = `${SANDBOX_WARNING}\n${result.text}`;
    if (note !== '') result.text = `${note}\n${result.text}`;
    if (launching && attach !== undefined) {
      const writes = describePermissions(this.session!.permissions());
      result.text = `attached to the person's browser (${attach.label}) · in a tab of its own · ${writes} · rastro close leaves the browser open\n${result.text}`;
    }
    const borrowed = launching && attach === undefined ? loadBinding(this.paths) : null;
    if (borrowed !== null) {
      // Said on every launch, because the inverse mistake is silent: starting
      // the browser by hand while Rastro holds its profile hands the new
      // window to Rastro's (often headless) instance instead of opening one.
      const writes = describePermissions(this.session!.permissions());
      if (borrowed.copy) {
        result.text = `profile: a copy of ${describeBinding(borrowed)}, deleted on close · ${writes} · ${copied}\n${result.text}`;
        return result;
      }
      result.text = `profile: ${describeBinding(borrowed)} (the user's own) · ${writes} · ${borrowed.label} must stay closed until this session closes (rastro close)\n${result.text}`;
    }
    return result;
  }

  /** Attaching is asked for each time and takes the browser as it is. */
  private checkAttach(params: z.infer<typeof OpenParamsSchema>, endpoint: string): void {
    if (this.session !== undefined && this.session.attached?.endpoint !== endpoint) {
      throw new RastroError('this session already has a browser', 'close it first (rastro close), or attach from another session (-s name)');
    }
    const own = params.settings !== undefined ? 'settings' : params.profile !== undefined || params.copy ? 'a profile' : params.headed !== undefined ? 'headed' : params.pwTrace ? 'pw-trace' : undefined;
    if (own !== undefined) throw new RastroError(`attach cannot be combined with ${own}`, "it is the person's browser as they have it", 'usage');
  }

  /** The settings and the proxy, for the line that says the browser restarted. */
  private describeSetup(settings: Settings): string {
    const proxy = loadProxy(this.paths);
    return [describeSettings(settings), proxy === undefined ? '' : `proxy ${proxy.server}`].filter(Boolean).join(' · ');
  }

  navigable(target: string): string {
    return navigableUrl(target, this.requireSession().permissions().allowFiles, this.policy, 'rastro allow --file');
  }

  async goto(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(NavParamsSchema, rawParams);
    if (!params.url) throw new RastroError('goto requires a url');
    await this.ensureAlive();
    const url = this.navigable(params.url);
    return this.runAction({
      kind: 'goto',
      source: 'agent',
      value: params.url,
      perform: (page, ctx) => this.navigate(page, url, ctx),
    });
  }

  /** An address that downloads is not a page: the browser cancels the
   * navigation, and Playwright calls that an error. */
  private async navigate(page: Page, url: string, ctx: RunActionCtx): Promise<void> {
    const before = this.requireSession().downloadsStarted;
    try {
      await page.goto(url, { ...this.limits(), waitUntil: 'domcontentloaded' });
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      if (this.isCancelled || !/ERR_ABORTED|Download is starting/.test(message)) throw err;
      const deadline = this.now() + DOWNLOAD_GRACE_MS;
      while (this.requireSession().downloadsStarted === before && !this.stayedOnPage(ctx) && this.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      if (this.requireSession().downloadsStarted === before) throw err;
      ctx.note = 'the address is a file, not a page: still on the previous one';
    }
  }

  private stayedOnPage(ctx: RunActionCtx): boolean {
    return this.requireSession().seenDialogs.slice(ctx.dialogsBefore).some((d) => d.kind === 'beforeunload' && d.handled === 'dismissed');
  }

  async back(): Promise<RpcResult> {
    return this.runAction({ kind: 'back', source: 'agent', perform: async (page) => {
      await page.goBack({ ...this.limits(), waitUntil: 'domcontentloaded' });
    } });
  }

  async forward(): Promise<RpcResult> {
    return this.runAction({ kind: 'forward', source: 'agent', perform: async (page) => {
      await page.goForward({ ...this.limits(), waitUntil: 'domcontentloaded' });
    } });
  }

  async reload(): Promise<RpcResult> {
    return this.runAction({ kind: 'reload', source: 'agent', perform: async (page) => {
      await page.reload({ ...this.limits(), waitUntil: 'domcontentloaded' });
    } });
  }

  // --- perception ----------------------------------------------------------

  private async safeTitle(page: Page): Promise<string> {
    try {
      return await within(1000, page.title(), cancelled);
    } catch {
      return '';
    }
  }

  /** The page's accessibility tree, with what its secret fields hold already
   * masked, or an error that says how to get out when the page is stuck and
   * will never give it. */
  private async readTree(page: Page, ms = PAGE_READ_MS): Promise<AriaNode[]> {
    const tabId = this.session?.tabIdForPage(page) ?? this.requireSession().activeTabId;
    const read = async (): Promise<AriaNode[]> => {
      const tree = (await page.ariaSnapshotJSON({ mode: 'ai' })) as unknown as AriaNode[];
      await maskPasswords(page, tree, (v) => {
        this.secrets.add(v);
      });
      return tree;
    };
    return within(ms, read(), () => new PageNotResponding(tabId, ms), this.call?.signal);
  }

  async snapshotNow(): Promise<{ url: string; title: string; tree: AriaNode[] }> {
    const page = await this.ensureAlive();
    const tree = await this.readTree(page);
    return { url: page.url(), title: await this.safeTitle(page), tree };
  }

  async view(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(ViewParamsSchema, rawParams);
    const page = await this.ensureAlive();
    const session = this.requireSession();
    const { url, title, tree } = await this.snapshotNow();
    this.adoptLate();
    this.store.addSnapshot({ t: this.now(), tabId: session.activeTabId, url, title, tree: this.maskData(tree) });

    if (params.all) {
      // S3: the aria YAML can hold a typed password/OTP verbatim; mask it
      // the same way as everything else this registry knows about, and keep
      // the file owner-only.
      const yamlText = await page.ariaSnapshot({ mode: 'ai' });
      const filePath = join(this.paths.out, `view-${Date.now()}.yaml`);
      writePrivateFile(filePath, maskText(this.secrets.mask(yamlText)));
      return { text: filePath, data: { file: filePath }, files: [filePath] };
    }

    const extra = await findExtraControls(page, tree, this.extraRefs);
    const view = buildView({ url, title, tree }, { ...params, extra });
    const shown = view.regions.flatMap((r) => (r.collapsed ? r.preview : r.items)).filter((i) => i.name === '' || i.invalid === true);
    await Promise.all(
      shown.slice(0, MAX_HINTS).map(async (item) => {
        const hint = await this.resolveRef(page, item.ref).then((l) => hintFor(l, item.invalid === true), () => undefined);
        if (hint !== undefined) item.hint = hint;
      }),
    );
    const [tools, markdown] = await Promise.all([listPageTools(page), markdownAlternate(page)]);
    const offered = tools.map((t) => t.tool);
    const more = [
      formatPageTools(offered),
      markdown === undefined ? '' : 'this page has a Markdown version, shorter to read: read --markdown',
    ].filter(Boolean);
    return {
      text: this.secrets.mask([formatView(view, { urls: params.urls, find: params.find }), ...more].join('\n')),
      data: this.maskData({ ...view, ...(offered.length > 0 ? { tools: offered } : {}), ...(markdown !== undefined ? { markdown } : {}) }),
    };
  }

  /** The text a person sees, which `view` leaves out: a region's, or one
   * element's. Masked like every other output. */
  async read(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(ReadParamsSchema, rawParams);
    const page = await this.ensureAlive();
    this.adoptLate();
    const opts: ReadOptions = { region: params.region, find: params.find, max: params.max, timeoutMs: this.config.timeoutMs };
    if (params.ref !== undefined) {
      // The ref table lives in the snapshot that minted it; take one so a ref
      // from the last `view` still resolves.
      await this.readTree(page);
      opts.locator = await this.resolveRef(page, params.ref);
    } else {
      const pdf = await this.savePdf(page);
      if (pdf !== undefined) return pdf;
      // Learns what the password fields hold before their text is read.
      await this.readTree(page);
    }
    let note = '';
    let result: ReadResult;
    if (params.as === undefined) {
      result = await readText(page, opts);
    } else {
      if (params.region !== undefined || params.ref !== undefined) throw new RastroError(`${params.as} is of the whole page`, 'drop the region and the ref, or narrow it with find', 'usage');
      const found = params.as === 'llms' ? await readLlms(page, this.config.timeoutMs) : await readMarkdown(page, this.config.timeoutMs);
      if (found === undefined) {
        note = ' (the site has no Markdown of it: this is the page)';
        result = await readText(page, opts);
      } else {
        result = finishText(normalizeText(found.text), found.from === 'llms.txt' ? 'llms.txt' : 'markdown', opts);
      }
    }
    const text = maskText(this.secrets.mask(result.text));
    const left = result.notRead.length === 0 ? '' : ` · not read: ${this.secrets.mask(result.notRead.slice(0, 5).map((n) => sanitize(n, 60)).join(', '))}${result.notRead.length > 5 ? ` and ${String(result.notRead.length - 5)} more` : ''} (rastro screenshot)`;
    const header = `${sanitize(page.url())} · ${quote(await this.safeTitle(page))} · ${result.region}${note} · ${result.chars} chars${left}`;
    const data = { url: page.url(), region: result.region, chars: result.chars, truncated: result.truncated, text, ...(result.notRead.length > 0 ? { notRead: result.notRead } : {}) };
    return { text: `${this.secrets.mask(header)}\n${fence(text)}`, data: this.maskData(data) };
  }

  /** The browser's PDF viewer has no text to read: hand over the file. */
  private async savePdf(page: Page): Promise<RpcResult | undefined> {
    const type = await page.evaluate(() => document.contentType).catch(() => '');
    if (type !== 'application/pdf') return undefined;
    const res = await page.context().request.get(page.url(), { headers: this.requireSession().authHeader(page.url()) });
    if (!res.ok()) throw new RastroError(`this page is a PDF and asking for it again answered ${String(res.status())}`, 'rastro screenshot shows what is on the screen');
    const body = await res.body();
    const path = reserveFile(this.paths.downloads, new URL(page.url()).pathname.split('/').at(-1) || 'document.pdf');
    writePrivateFile(path, body, { replace: true });
    return { text: `this page is a PDF, saved to ${quote(path, 400)} ${formatSize(body.length)}: read it from there`, data: { url: page.url(), file: path, size: body.length }, files: [path] };
  }

  /** Resolves a ref against the page's current aria tree. Callers must have
   * taken a snapshot on this page first (an action's "before" snapshot, or a
   * `view`) so the ref is known to Playwright. */
  async resolveRef(page: Page, ref: string): Promise<Locator> {
    const missing = (): never => {
      throw new RastroError(`ref ${sanitize(ref, 40)} not found`, 'run rastro view');
    };
    if (/^x\d+$/.test(ref)) return (await this.extraRefs.resolve(ref).catch(() => null)) ?? missing();
    if (!/^(?:f\d+)?e\d+$/.test(ref)) return missing();
    const locator = page.locator(`aria-ref=${ref}`);
    // A ref of a frame that is gone is not counted as 0: it throws.
    if ((await locator.count().catch(() => 0)) === 0) return missing();
    return locator;
  }

  async detail(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(RefParamsSchema, rawParams);
    const page = await this.ensureAlive();
    const tree = await this.readTree(page);
    const known = this.extraRefs.get(params.ref);
    const node = findRef(tree, params.ref);
    if (!node && !known) throw new RastroError(`ref ${sanitize(params.ref, 40)} not found`, 'run rastro view');
    const locator = await this.resolveRef(page, params.ref);
    const info = await locator.evaluate(detailInPage).catch(() => ({}) as Partial<ReturnType<typeof detailInPage>>);
    const extra: ExtraControls = known === undefined ? { byRef: new Map(), loose: [] } : await findExtraControls(page, tree, this.extraRefs);
    const item = interactiveItems(tree, { clickables: true, extra }).find((i) => i.ref === params.ref);
    const hint = await hintFor(locator, false).catch(() => undefined);
    const name = node ? nameOf(node) : known!.text;

    const { inputType } = info;
    const detail = {
      ref: params.ref,
      role: known?.role ?? item?.role ?? node!.role,
      name,
      ...info,
      ...(inputType === 'password' && info.value ? { value: MASK } : {}),
      ...(item?.row?.text ? { row: item.row.text } : {}),
      ...(name === '' && hint !== undefined ? { hint } : {}),
    };
    return { text: this.secrets.mask(formatDetail(detail)), data: this.maskData(detail) };
  }

  /** Timeout (ms) navigations, flow steps and waits should use: the call's
   * own, else the one set by `open`'s params. */
  get timeoutMs(): number {
    return this.call?.timeoutMs ?? this.config.timeoutMs;
  }

  // --- the action pipeline ---------------------------------------------

  /** Public: the flow runner and the human-capture handler both drive
   * actions (source 'flow'/'human') through this pipeline directly, rather
   * than through the source-'agent' RPC methods above. */
  async runAction(input: RunActionInput): Promise<RpcResult> {
    const page = await this.ensureAlive();
    this.actionRunning = true;
    try {
      return await this.runActionOn(page, input);
    } finally {
      this.actionRunning = false;
      this.notices.push(...this.fellBack.splice(0).map((f) => `tab ${f.tabId} closed, back on ${f.backTo}`));
      this.claimDownloads();
    }
  }

  /** One that started after its action's summary was made still belongs to it. */
  private claimDownloads(): void {
    const id = this.store.lastAction()?.id;
    if (id === undefined) return;
    for (const [key, download] of this.downloadState) {
      if (!download.running || download.lateFor !== undefined) continue;
      download.lateFor = id;
      const started = this.store.events({ since: this.store.lastAction()!.t0 }).filter((e) => e.type === 'download_start' && e.data['key'] === key);
      this.store.setEventAttribution(started.map((e) => e.id), id, 'attributed');
    }
  }

  private async runActionOn(page: Page, input: RunActionInput): Promise<RpcResult> {
    const session = this.requireSession();
    const tabId = session.activeTabId;

    // What the previous action caused after its own window closed is claimed
    // for it before this one starts its own classification (R8).
    this.adoptLate(input.startedAt);

    const t0 = input.startedAt ?? this.now();
    const urlBefore = page.url();
    // Counted before the snapshot, which waits while a person has one open.
    const dialogsBefore = session.seenDialogs.length;
    const beforeTree = await this.readTree(page);
    const id = this.store.nextActionId();
    // S3: snapshots are at-rest data; mask before storing, not before use —
    // `beforeTree` itself stays raw for ref lookups and the diff below.
    const snapshotBefore = this.store.addSnapshot({ t: t0, tabId, url: urlBefore, title: await this.safeTitle(page), tree: this.maskData(beforeTree) });
    const cookiesBefore = await this.recorder.cookies(session.context);
    const storageBefore = await this.recorder.storage(page);
    const domBefore = await this.recorder.domCounters(page);
    const moving = await this.recorder.alreadyMoving(page);
    const tabsBefore = new Set(session.allTabs().map((t) => t.id));

    const action: ActionRecord = {
      id,
      source: input.source,
      kind: input.kind,
      tabId,
      secret: input.secret ?? false,
      t0,
      urlBefore,
      snapshotBefore,
    };
    if (input.ref !== undefined) action.ref = input.ref;
    if (input.targetName !== undefined) action.targetName = input.targetName;
    if (input.value !== undefined) action.value = input.secret ? MASK : input.value;
    Object.assign(action, input.record);
    this.store.addAction(action);
    this.emitLifecycle('action_start', id, tabId, input.kind, input.source);

    // An armed answer is for one action, used or not: left for later it would
    // answer a question nobody has seen.
    session.dialogAnswer = input.dialog ?? this.armedDialog;
    this.armedDialog = undefined;

    const ctx: RunActionCtx = { beforeTree, dialogsBefore, secret: input.secret ?? false, requests: [] };
    if (input.value !== undefined) ctx.value = input.value;
    if (input.targetName !== undefined) ctx.targetName = input.targetName;
    if (input.target !== undefined) ctx.target = input.target;

    // Marks the action itself as activity, so the quiet check on the very
    // first loop iteration (before any poll) never fires on a stale
    // `lastActivity` from long before this action started.
    this.recorder.markActivity();

    let error: string | undefined;
    let hint: string | undefined;
    let kind: ErrorKind | undefined;
    try {
      this.performStarts.set(id, input.startedAt ?? this.now());
      await input.perform(page, ctx);
    } catch (err) {
      // The last click of a login window closes it, sometimes before the click
      // itself has returned.
      const closedItself = page.isClosed() && !session.dead && input.kind !== 'open' && input.kind !== 'goto';
      if (this.isCancelled) {
        error = cancelled().message;
      } else if (!closedItself) {
        const explained = this.stayedOnPage(ctx) && !(err instanceof RastroError)
          ? new RastroError('the page asked before leaving, and nobody said yes: still on it', 'to lose what is unsaved: rastro dialog accept, then repeat')
          : explainActionError(err, { kind: input.kind, ...(input.label ?? input.ref ? { target: input.label ?? input.ref } : {}), ...(input.value === undefined ? {} : { value: input.value }) });
        error = explained.message;
        hint = explained.hint;
        // The whole story stays where a person can find it: daemon.log.
        if (!(err instanceof RastroError)) console.error(this.secrets.mask(`rastro: #${String(id)} ${input.kind} failed\n${err instanceof Error ? err.message : String(err)}`));
      }
      kind = errorKind(err);
    }

    // S3: register the typed secret as soon as `perform` has run (not at the
    // end of the pipeline) so the "after" snapshot below, taken while it is
    // still on the page, is masked before it is ever written to disk.
    if (ctx.secret && ctx.value) this.secrets.add(ctx.value);

    // A failed action may have sent something all the same: a click whose
    // handler posted and then got stuck. It is watched like any other, only
    // for less time.
    // It may also have closed its own tab: what is left to watch then is the
    // one the session fell back to.
    const pageNow = (): Page => session.tab(tabId)?.page ?? session.activePage() ?? page;
    const maxWindowMs = error === undefined ? this.config.maxWindowMs : Math.min(this.config.maxWindowMs, FAILED_WINDOW_MS);
    const { timedOut } = await waitForQuiet({
      pending: () => (this.isCancelled || input.cut?.() ? 0 : this.recorder.pending(t0)),
      lastActivity: () => (this.isCancelled || input.cut?.() ? -Infinity : this.recorder.lastActivity()),
      now: () => this.now(),
      quietMs: input.quick ? Math.min(QUICK_QUIET_MS, this.config.quietMs) : this.config.quietMs,
      maxWindowMs,
      poll: async () => {
        const watched = pageNow();
        await this.recorder.pollDomActivity(watched, moving && watched.url() === urlBefore);
        await new Promise((resolve) => setTimeout(resolve, 30));
      },
    });
    const waiting = timedOut ? this.recorder.oldestPending(t0) : undefined;

    const t1 = this.now();
    const currentPage = pageNow();
    const stillOpen = session.tab(tabId) !== undefined;
    const urlAfter = session.tab(tabId)?.page.url() ?? urlBefore;
    session.dialogAnswer = undefined;
    let afterTree: AriaNode[] | undefined;
    let unread: string | undefined;
    const domAfter = stillOpen ? await this.recorder.domCounters(currentPage) : undefined;
    if (ctx.after && domAfter !== undefined && error === undefined) {
      const said = await within(PAGE_READ_MS, ctx.after(), () => new PageNotResponding(tabId, PAGE_READ_MS), this.call?.signal).catch(() => undefined);
      if (said !== undefined) ctx.note = ctx.note === undefined ? said : `${ctx.note} · ${said}`;
    }
    if (stillOpen && !session.needsRecovery()) {
      try {
        // A page that has just left a simple question unanswered gets less time for this one.
        afterTree = await this.readTree(currentPage, domAfter === undefined ? 2000 : PAGE_READ_MS);
      } catch (err) {
        unread = err instanceof PageNotResponding ? 'not responding' : err instanceof RastroError ? err.message : playwrightError(err);
        if (err instanceof PageNotResponding) hint ??= err.hint;
      }
    }
    const blocked = afterTree === undefined ? undefined : await detectBlocked(currentPage, { headers: this.documentHeaders(currentPage) }).catch(() => undefined);

    const snapshotAfter = afterTree && this.store.addSnapshot({ t: t1, tabId, url: urlAfter, title: await this.safeTitle(currentPage), tree: this.maskData(afterTree) });

    if (!session.dead) {
      const cookieDiff = this.recorder.diffCookies(cookiesBefore, await this.recorder.cookies(session.context));
      if (cookieDiff.added.length || cookieDiff.changed.length || cookieDiff.removed.length) {
        this.store.addEvent({ t: t1, type: 'cookie_diff', actionId: null, bucket: null, tabId, requestId: null, data: cookieDiff });
      }
    }
    // Another origin has another storage: comparing the two would invent
    // changes, and so would comparing with a page that could not be read.
    const storageAfter = afterTree && (await this.recorder.storage(currentPage));
    if (storageBefore && storageAfter && storageBefore.origin === storageAfter.origin) {
      for (const area of ['local', 'session'] as const) {
        const diff = this.recorder.diffStorage(storageBefore[area], storageAfter[area]);
        if (diff.added.length || diff.changed.length || diff.removed.length) {
          this.store.addEvent({ t: t1, type: 'storage_diff', actionId: null, bucket: null, tabId, requestId: null, data: { area, ...diff } });
        }
      }
    }
    const domDelta = this.recorder.domDelta(domBefore, domAfter);
    if (domDelta && (domDelta.added || domDelta.removed || domDelta.attributes)) {
      this.store.addEvent({ t: t1, type: 'dom_delta', actionId: null, bucket: null, tabId, requestId: null, data: { ...domDelta } });
    }

    this.recorder.recordUntraced(stillOpen && domAfter === undefined ? tabId : undefined);

    const openedTabIds = session.allTabs().map((t) => t.id).filter((tid) => !tabsBefore.has(tid));
    const window: ActionWindow = { id, t0, t1, tabId, navigated: urlAfter !== urlBefore, openedTabIds };

    const inWindowRequests = this.store.requests({ since: t0, until: t1 });
    for (const r of inWindowRequests) {
      // The browser drops the navigation once it knows it is a download.
      if (r.failed === undefined || !this.downloadUrls.has(r.url)) continue;
      delete r.failed;
      this.store.upsertRequest(r);
    }
    // R16: recurrence detection only needs recent history, not the whole
    // session's request table; bound the lookback instead of loading
    // everything on every action.
    // ponytail: fixed multiple of the window, not an index — revisit if a
    // session runs long enough for this to show up in profiling.
    const historyWindowMs = Math.max(this.config.maxWindowMs * 10, 30_000);
    const history = this.store.requests({ since: Math.max(0, t0 - historyWindowMs), until: t0 });
    const reqBuckets = attributeRequests(window, inWindowRequests, history, { starts: this.performStarts, start: this.performStarts.get(id)! });
    for (const reqId of ctx.requests) reqBuckets.set(reqId, 'attributed');
    for (const [reqId, bucket] of reqBuckets) {
      this.store.setRequestAttribution(reqId, bucket === 'attributed' ? id : null, bucket);
    }

    let hiddenBackground = 0;
    let hiddenUnattributed = 0;
    const count = (bucket: EventBucket): void => {
      if (bucket === 'background') hiddenBackground++;
      else if (bucket === 'unattributed') hiddenUnattributed++;
    };
    for (const bucket of reqBuckets.values()) count(bucket);

    // A download that started while the page was being read is of this action too.
    const inWindowEvents = this.store.events({ since: t0 }).filter((e) => e.t <= t1 || e.type === 'download_start');
    const attributedEvents: typeof inWindowEvents = [];
    for (const ev of inWindowEvents) {
      if (ev.actionId !== null) continue;
      // R7: a request/response/redirect/... event takes its request's own
      // bucket, wherever that request started; it is one thing that happened,
      // not two, so only the request is counted.
      const request = NETWORK_EVENT_TYPES.includes(ev.type) && ev.requestId ? this.store.getRequest(ev.requestId) : null;
      if (request) {
        if (request.bucket !== null) this.store.setEventAttribution([ev.id], request.actionId, request.bucket);
        if (request.actionId === id) attributedEvents.push({ ...ev, actionId: id, bucket: 'attributed' });
        continue;
      }
      // A page that was already changing by itself proves nothing by changing.
      const bucket = ev.type === 'dom_delta' && moving && urlAfter === urlBefore ? 'background' : attributeEvent(window, ev.type, ev.tabId, ev.data);
      count(bucket);
      this.store.setEventAttribution([ev.id], bucket === 'attributed' ? id : null, bucket);
      if (bucket === 'attributed') attributedEvents.push({ ...ev, actionId: id, bucket });
    }

    const attributedRequests = inWindowRequests
      .filter((r) => reqBuckets.get(r.id) === 'attributed')
      .map((r) => ({ ...r, actionId: id, bucket: 'attributed' as const }));

    for (const e of attributedEvents) {
      const key = e.data['key'] as number;
      const download = e.type === 'download_start' ? this.downloadState.get(key) : undefined;
      if (download?.running) download.lateFor = id;
    }

    if (blocked) {
      this.store.addEvent({ t: t1, type: 'blocked_state', actionId: id, bucket: 'attributed', tabId, requestId: null, data: { reason: blocked } });
      attributedEvents.push({ id: -1, t: t1, type: 'blocked_state', actionId: id, bucket: 'attributed', tabId, requestId: null, data: { reason: blocked } });
    }

    const learned: string[] = [];
    const page_ = afterTree && diffPages(beforeTree, afterTree);
    if (page_ && input.ref !== undefined && (input.kind === 'fill' || input.kind === 'type')) {
      // What was typed is reported below, as what the field holds now.
      page_.states = page_.states.filter((s) => s.ref !== input.ref || s.state !== '=');
    }
    if (ctx.note !== undefined) learned.push(ctx.note);
    // An alert asks nothing; the last question is the one that decided.
    const asked = session.seenDialogs.slice(dialogsBefore).filter((d) => d.kind !== 'alert').at(-1);
    if (asked?.handled === 'dismissed' && error === undefined) learned.push(asked.kind === 'prompt' ? 'to answer: rastro dialog accept <text>, then repeat' : 'to say yes: rastro dialog accept, then repeat');

    const summary = this.maskData(
      buildSummary({
        action: { ...action, urlAfter, t1 },
        attributedRequests,
        attributedEvents,
        hiddenBackground,
        hiddenUnattributed,
        newElements: afterTree ? newInteractiveCount(beforeTree, afterTree) : 0,
        ...(page_ ? { page: page_ } : {}),
        ...(unread === undefined ? {} : { unread }),
        ...(blocked === undefined ? {} : { blocked }),
      }),
    );
    if (timedOut) summary.windowCutMs = maxWindowMs;

    const patch: Partial<Omit<ActionRecord, 'id'>> = { t1, urlAfter, summary, secret: ctx.secret };
    if (snapshotAfter !== undefined) patch.snapshotAfter = snapshotAfter;
    if (ctx.target !== undefined) patch.target = ctx.target;
    if (ctx.targetName !== undefined) patch.targetName = ctx.targetName;
    if (ctx.to !== undefined) patch.to = ctx.to;
    if (asked !== undefined) patch.dialog = { action: asked.handled === 'accepted' ? 'accept' : 'dismiss', ...(asked.text === undefined ? {} : { text: this.secrets.mask(asked.text) }) };
    if (ctx.value !== undefined) patch.value = ctx.secret ? MASK : ctx.value;
    if (error !== undefined) patch.error = this.secrets.mask(error);
    this.store.updateAction(id, patch);
    this.emitLifecycle('action_end', id, tabId, input.kind, input.source);
    if (stillOpen) this.lastUrl = urlAfter;
    if (id % PRUNE_EVERY === 0) pruneToSize(this.store, this.bodies, traceCapBytes());

    // Its own line says both things at once.
    const fellBack = this.fellBack.splice(0);
    learned.push(...fellBack.map((f) => `tab ${f.tabId} closed, back on ${f.backTo}`));
    const shown: EffectSummary = { ...summary, tabsClosed: summary.tabsClosed?.filter((t) => !fellBack.some((f) => f.tabId === t)) };
    if (error !== undefined && this.stayedOnPage(ctx)) shown.dialogs = []; // the error is about it

    if (error !== undefined) {
      // A flow names its own failed step; what it needs from here is whether
      // something left.
      const sent = formatSent(summary, urlBefore);
      const line = input.source === 'agent' ? formatSummary(id, shown, { error, base: urlBefore, extra: learned }) : `${error}${input.source === 'flow' && sent ? ` · ${sent} · do not retry before checking` : ''}`;
      throw new RastroError(this.secrets.mask(line), hint, kind);
    }

    // R6: `waitForQuiet` already tells us when it hit the ceiling instead of
    // settling; say so instead of silently reporting a summary as if the
    // window had closed naturally.
    const line = withWindowCutNote(formatSummary(id, shown, { base: urlBefore, extra: learned }), timedOut, maxWindowMs, waiting);
    const tail = unread !== undefined && hint !== undefined ? `\nhint: ${hint}` : '';
    const data: ActOutcome = { action: id, summary, ...(ctx.note === undefined ? {} : { note: ctx.note }) };
    return { text: `${this.takeNotice()}${this.secrets.mask(line)}${tail}`, data: this.maskData(data) };
  }

  /** Headers of the document `page` is showing. */
  private documentHeaders(page: Page): Record<string, string> | undefined {
    const url = page.url().split('#')[0];
    const doc = this.store.requests({ since: Math.max(0, this.now() - 60_000) }).filter((r) => r.isNavigation && r.url.split('#')[0] === url).at(-1);
    return doc?.responseHeaders && Object.fromEntries(Object.entries(doc.responseHeaders).map(([k, v]) => [k.toLowerCase(), v]));
  }

  /** When each action really touched the page, on the session clock. */
  private readonly performStarts = new Map<number, number>();

  /**
   * Gives the last action what it caused after its window closed: an autosave,
   * a debounced search, the answer it was still waiting for. Asked before the
   * next action starts and before the page or the trace is read, so that neither sees them
   * as nobody's. The next answer says it: `late from #4: POST /draft 200`.
   */
  private adoptLate(before = Infinity): void {
    this.recorder.recordUntraced();
    this.recorder.flushBodies();
    this.store.inheritAttribution(NETWORK_EVENT_TYPES);
    const last = this.store.lastAction();
    if (last?.t1 === undefined || !last.summary) return;
    const news: string[] = [];
    let summary: EffectSummary = last.summary;
    const outcome = (r: { method: string; url: string; status?: number; failed?: unknown }): string =>
      `${sanitize(r.method)} ${shortUrl(r.url, last.urlBefore)} ${r.failed ? 'failed' : String(r.status ?? '(no answer yet)')}`;

    // Answers to writes that had none when the action was reported.
    const answered = (summary.writes ?? []).map((w) => {
      if (w.status !== undefined || w.failed) return w;
      const r = this.store.getRequest(w.id);
      if (r === null || (r.status === undefined && !r.failed)) return w;
      const now = { ...w, ...(r.status === undefined ? {} : { status: r.status }), ...(r.failed ? { failed: true } : {}) };
      news.push(outcome(now));
      return now;
    });
    if (news.length > 0) summary = { ...summary, writes: answered };

    const late = this.store.requests({ since: last.t1 }).filter((r) => r.bucket === null && r.t < before);
    const mine: RequestRecord[] = [];
    if (late.length > 0) {
      const earlier = this.store.requests({ since: Math.max(0, last.t0 - 30_000), until: last.t1 });
      for (const r of late) {
        const window: ActionWindow = { id: last.id, t0: r.t, t1: this.now(), tabId: last.tabId, navigated: false, openedTabIds: summary.tabsOpened };
        const bucket = attributeRequests(window, [r], earlier, { starts: this.performStarts }).get(r.id)!;
        const actionId = bucket === 'attributed' ? last.id : null;
        this.store.setRequestAttribution(r.id, actionId, bucket);
        earlier.push({ ...r, actionId });
        if (actionId !== null) mine.push(r);
      }
      this.store.inheritAttribution(NETWORK_EVENT_TYPES);
    }
    if (mine.length > 0) {
      summary = this.maskData(withLateRequests(summary, mine));
      news.push(...mine.map(outcome));
    }
    if (summary !== last.summary) this.store.updateAction(last.id, { summary });
    if (news.length > 0) this.notices.push(`late from #${String(last.id)}: ${news.slice(0, 3).join(', ')}${news.length > 3 ? ` +${String(news.length - 3)}` : ''}`);
    this.noteLateEvents(last);
  }

  /** A write that was blocked or that left from another frame, a download, a
   * dialog: with no request that says who started it, only the time is known. */
  private noteLateEvents(last: ActionRecord): void {
    const recorded = new Map<string, number>();
    for (const r of this.store.requests({ since: last.t1! })) recorded.set(`${r.method} ${r.url}`, (recorded.get(`${r.method} ${r.url}`) ?? 0) + 1);
    const said: string[] = [];
    for (const ev of this.store.events({ since: last.t1!, types: LATE_EVENTS })) {
      if (ev.bucket !== null) continue;
      this.store.setEventAttribution([ev.id], null, 'unattributed');
      const d = ev.data as { method?: string; url?: string; filename?: string; message?: string; handled?: string };
      const write = `${sanitize(d.method ?? '')} ${shortUrl(d.url ?? '', last.urlBefore)}`;
      if (ev.type === 'download') said.push(describeDownload(ev.data));
      else if (ev.type === 'dialog') said.push(describeDialog(ev.data));
      else if (ev.type === 'blocked_write') said.push(`blocked ${write}`);
      else {
        const key = `${d.method ?? ''} ${d.url ?? ''}`;
        const left = recorded.get(key) ?? 0;
        if (left > 0) recorded.set(key, left - 1);
        else said.push(`${write} sent from another frame or worker`);
      }
    }
    if (said.length > 0) this.notices.push(`since #${String(last.id)}: ${said.slice(0, 3).join(', ')}${said.length > 3 ? ` +${String(said.length - 3)}` : ''}`);
  }

  private emitLifecycle(type: 'action_start' | 'action_end', actionId: number, tabId: string, kind: ActionKind, source: ActionRecord['source']): void {
    this.store.addEvent({ t: this.now(), type, actionId, bucket: 'attributed', tabId, requestId: null, data: { kind, source } });
  }

  async act(rawParams: Record<string, unknown>): Promise<RpcResult> {
    return this.runAct(parse(ActParamsSchema, rawParams), false);
  }

  private async runAct(given: ActParams, quick: boolean): Promise<RpcResult> {
    // `press - Enter`: the page itself, wherever the focus is.
    const asked = withStored(given.ref === '-' ? { ...given, ref: undefined } : given);
    checkActParams(asked);
    const entry = asked.from === undefined ? undefined : storedEntry(asked.from);
    const params: ActParams = entry === undefined ? asked : { ...asked, value: this.storedSecret(entry), secret: true };
    const label = params.ref ?? (params.text === undefined ? undefined : targetLabel(params));
    const input: RunActionInput = {
      // Emptying a field is filling it with nothing, for a flow as well.
      kind: params.kind === 'clear' ? 'fill' : params.kind,
      source: 'agent',
      ref: params.ref,
      value: params.kind === 'clear' ? '' : params.value,
      secret: params.secret,
      quick,
      record: {
        ...(params.values ? { values: params.secret ? params.values.map(() => MASK) : params.values } : {}),
        ...(params.button ? { button: params.button } : {}),
        ...(params.modifiers ? { modifiers: params.modifiers } : {}),
        ...(params.until ? { until: params.until } : {}),
        ...(entry === undefined ? {} : { vault: entry }),
      },
      ...(label === undefined ? {} : { label }),
      ...answerOf(params),
      perform: async (page, ctx) => {
        let locator: Locator | undefined;
        if (params.ref !== undefined) locator = await this.resolveRef(page, params.ref);
        else if (params.text !== undefined) locator = await locateByText(page, params.text, params.kind);
        if (locator !== undefined) {
          const node = params.ref === undefined ? null : findRef(ctx.beforeTree, params.ref);
          ctx.targetName = node ? nameOf(node) : (params.text ?? this.extraRefs.get(params.ref!)?.text ?? '');
          try {
            ctx.target = await captureBundle(locator, node ?? undefined);
          } catch {
            // best effort: an unresolvable bundle just means detail()/flows lose a fallback locator.
          }
          if (ctx.target?.inputType === 'password') ctx.secret = true;
          else if (params.kind === 'fill' || params.kind === 'type') {
            // Not `evaluateAll`: it looks a ref up in the page's own world, which has none.
            const [held] = await locator.evaluate(secretValues).catch(() => [null]);
            if (held != null) ctx.secret = true;
          }
          // Registered before it is typed: an error message can quote it.
          if (ctx.secret && ctx.value) this.secrets.add(ctx.value);
        }
        const done = await performAct({
          page,
          params,
          locator,
          resolve: (ref) => this.resolveRef(page, ref),
          assertUploadAllowed: (path) => {
            this.assertUploadAllowed(path);
          },
          secret: ctx.secret,
          ...(entry === undefined || locator === undefined ? {} : {
            enter: async (kind, limits) => {
              await enterSecret(locator, { kind, value: params.value!, uses: [{ entry, declared: false }] }, this.policy, limits);
            },
          }),
          ...this.limits(this.call?.timeoutMs ?? this.config.actionTimeoutMs),
        });
        if (done.note !== undefined) ctx.note = done.note;
        if (done.after) ctx.after = done.after;
        if (done.to) ctx.to = done.to;
      },
    };
    return this.runAction(input);
  }

  /** A value of the keyring, known from here on to everything that masks. */
  private storedSecret(entry: string): string {
    const value = secretGet(entry);
    if (value === null) throw new RastroError(`no secret ${entry}`, `store it: rastro secret set ${entry}`);
    this.secrets.add(value);
    return value;
  }

  /** Several fields, and the button that sends them, in one call. */
  async fillForm(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(FillFormSchema, rawParams);
    const page = await this.ensureAlive();
    await this.readTree(page);
    return fillForm(params, {
      locate: async (ref) => this.resolveRef(await this.ensureAlive(), ref),
      act: async (act, quick) => {
        const { text, data } = await this.runAct(act, quick);
        return { text, outcome: data as ActOutcome };
      },
    });
  }

  async steps(rawParams: Record<string, unknown>): Promise<RpcResult> {
    return runSteps(parse(StepsSchema, rawParams), (method, params) => {
      // The daemon only saw a call to `steps`.
      assertMethodAllowed(this.policy, method, params);
      return this[method](params);
    });
  }

  async wait(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(WaitParamsSchema, rawParams);
    let page = await this.ensureAlive();
    if (params.ref !== undefined) await this.readTree(page);
    const since = this.store.lastAction()?.t0 ?? 0;
    const reached = await waitFor(params, {
      page: () => (page = this.session?.activePage() ?? page),
      resolve: (p, ref) => this.resolveRef(p, ref),
      downloads: () => {
        const all = [...this.downloadState.values()];
        return { running: all.filter((d) => d.running).length, ended: all.filter((d) => (d.endedAt ?? -1) >= since).length };
      },
      now: () => this.now(),
      sleep: async (ms) => {
        await new Promise((r) => setTimeout(r, ms));
        if (this.isCancelled) throw cancelled();
      },
    });
    return { text: this.secrets.mask(reached), data: { reached: this.secrets.mask(reached), url: this.maskData(page.url()) } };
  }

  /** Arms the answer to what the next action asks, or tells what was asked. */
  async dialog(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(DialogSchema, rawParams);
    const session = this.requireSession();
    if (params.answer === undefined) {
      if (params.text !== undefined) throw new RastroError('a text only goes with accept');
      const seen = session.seenDialogs.slice(-5).map((d) => describeDialog({ ...d }));
      const armed = this.armedDialog === undefined ? 'nothing armed' : `next action: ${this.armedDialog.action}`;
      const text = `${armed} · otherwise questions are ${session.dialogs === 'accept' ? 'accepted' : 'dismissed'}${seen.length === 0 ? ' · no dialogs so far' : `\n${seen.join('\n')}`}`;
      return { text: this.secrets.mask(text), data: this.maskData({ armed: this.armedDialog ?? null, policy: session.dialogs, seen: session.seenDialogs.slice(-5) }) };
    }
    if (params.answer === 'dismiss' && params.text !== undefined) throw new RastroError('a text only goes with accept');
    this.armedDialog = { action: params.answer, ...(params.text === undefined ? {} : { text: params.text }) };
    const what = params.answer === 'accept' ? `accepted${params.text === undefined ? '' : ` with ${quote(params.text)}`}` : 'dismissed';
    return { text: this.secrets.mask(`what the next action asks will be ${what}: repeat it now`), data: this.maskData({ armed: this.armedDialog }) };
  }

  /** S7: a page (hostile or not) can point `upload` anywhere on disk it can
   * name; only the session's own uploads dir and whatever `open
   * --allow-upload` added are fair game. Symlinks are resolved first so a
   * link inside an allowed dir cannot point back out. */
  /** A stored response body, for the flow-link compiler. Stays in the daemon. */
  readBody(hash: string): Buffer | null {
    return this.bodies.read(hash);
  }

  /** Writes the cookies for `hosts` where the HTTP runner of a linked flow
   * reads them. Only called for flows that have a recipe, and only with the
   * recipe's hosts: a plain-text jar is worth having only for what replays it. */
  async exportCookieJar(hosts: string[]): Promise<void> {
    if (!this.session || hosts.length === 0) return;
    await this.withJar(async () => {
      // An HTTP run may have rotated the session since the browser last looked.
      await this.adoptFreshCookies();
      // Other recipes of the session keep theirs: only what these hosts would receive is replaced.
      const stored = CookieJar.load(this.paths.cookies);
      const mine = new Set(stored.forHosts(hosts));
      stored.cookies = [...stored.cookies.filter((c) => !mine.has(c)), ...CookieJar.fromBrowser(await this.session!.context.cookies(), hosts).cookies];
      stored.save(this.paths.cookies);
    });
  }

  /** What an HTTP run rotated is newer than what the browser has: without it, the next page finds itself logged out. */
  async importCookieJar(): Promise<void> {
    // Logins made over HTTP are this session's, not the person's browser's.
    if (!this.session || this.session.attached !== undefined || !existsSync(this.paths.cookies)) return;
    await this.withJar(() => this.adoptFreshCookies());
  }

  /** An HTTP run holding the jar delays the browser, never fails it: what it rotated is adopted next time. */
  private async withJar(fn: () => Promise<void>): Promise<void> {
    await withFileLock(`${this.paths.cookies}.lock`, fn, 10_000).catch((err: unknown) => {
      if (!(err instanceof SessionBusy)) throw err;
    });
  }

  private async adoptFreshCookies(): Promise<void> {
    const jar = CookieJar.load(this.paths.cookies);
    const fresh = jar.cookies.filter((c) => c.fresh);
    if (fresh.length === 0) return;
    await this.session!.context.addCookies(
      fresh.map((c) => ({ name: c.name, value: c.value, domain: c.hostOnly ? c.domain : `.${c.domain}`, path: c.path, secure: c.secure, expires: c.expires, httpOnly: c.httpOnly ?? false, ...(c.sameSite ? { sameSite: c.sameSite } : {}) })),
    );
    for (const c of fresh) delete c.fresh;
    jar.save(this.paths.cookies);
  }

  /** Why the run in progress has to stop, if somebody asked: checked before every flow step. */
  stopReason: string | undefined;

  /** The caller gave up, or its time ran out: from here on nothing it asked for is sent. */
  stopRun(reason: string): void {
    this.stopReason ??= reason;
    if (this.session) this.session.writesHeld = true;
  }

  /** A new request starts clean. */
  resumeRuns(): void {
    this.stopReason = undefined;
    if (this.session) this.session.writesHeld = false;
  }

  assertUploadAllowed(filePath: string): void {
    assertInsideDirs(filePath, this.requireSession().uploadDirs);
  }

  /** Calls a tool the page declares; without a name, lists them. */
  async pageTool(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(z.object({ name: z.string().optional(), input: z.record(z.string(), z.unknown()).optional() }), rawParams);
    const { name, input = {} } = params;
    if (name === undefined) {
      const tools = (await listPageTools(await this.ensureAlive())).map((t) => t.tool);
      return { text: this.secrets.mask(formatPageTools(tools)) || 'this page offers no tools', data: this.maskData({ tools }) };
    }
    // Before it counts as an action: a name that is not there did nothing.
    const frame = await findPageTool(await this.ensureAlive(), name);
    let answer: string | undefined;
    let failed = false;
    const result = await this.runAction({
      kind: 'tool',
      source: 'agent',
      targetName: name,
      value: JSON.stringify(input),
      perform: async () => {
        const raw: unknown = await frame.webmcp.callTool(name, input as never, { timeout: this.config.timeoutMs });
        failed = (raw as { isError?: unknown } | null)?.isError === true;
        answer = this.secrets.mask(answerText(raw));
      },
    });
    if (answer === undefined) return result;
    // In «»: the page wrote it, and it may well be written for an agent.
    return {
      ...result,
      text: `${result.text}\nthe tool ${failed ? 'failed' : 'answered'}: ${quote(answer, MAX_TOOL_ANSWER)}`,
      data: { ...(result.data as Record<string, unknown>), ...(failed ? { ok: false } : {}), answer },
    };
  }

  // --- investigation -----------------------------------------------------

  async history(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(
      z.object({ limit: z.number().optional(), from: z.number().optional(), to: z.number().optional() }),
      rawParams,
    );
    this.adoptLate();
    const query: { limit?: number; from?: number; to?: number } = {};
    if (params.from !== undefined) query.from = params.from;
    if (params.to !== undefined) query.to = params.to;
    query.limit = params.limit ?? (params.from === undefined && params.to === undefined ? 20 : undefined);
    if (query.limit === undefined) delete query.limit;
    const actions = this.store.actions(query);
    return { text: formatHistory(actions, this.secrets), data: this.maskData(actions) };
  }

  private windowFor(action: ActionRecord): { since: number; until: number } {
    return { since: action.t0, until: action.t1 ?? this.now() };
  }

  async effects(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(ActionIdSchema.extend({ all: z.boolean().optional() }), rawParams);
    const action = this.store.getAction(params.action);
    if (!action) throw new RastroError(`no action #${params.action}`, 'run rastro history');
    this.adoptLate();
    // R9: everything in the time window regardless of tab used to leak a
    // second tab's activity into this action's effects; keep what was actually
    // attributed to this action, whenever it arrived, plus the unclassified
    // (background/unattributed) events of its own tab during its window.
    const { since, until } = this.windowFor(action);
    const mine = <T extends { id: number | string; t: number; actionId: number | null; tabId: string }>(owned: T[], near: T[]): T[] => {
      const ids = new Set(owned.map((r) => r.id));
      return [...owned, ...near.filter((r) => !ids.has(r.id) && r.actionId === null && r.tabId === action.tabId)].sort((a, b) => a.t - b.t);
    };
    const requests = mine(this.store.requests({ actionId: action.id }), this.store.requests({ since, until }));
    const events = mine(this.store.events({ actionId: action.id }), this.store.events({ since, until }));
    const pruned = action.id < (this.store.prunedBefore() ?? 0);
    const text = formatEffects(
      {
        action,
        requests,
        events,
        hiddenBackground: action.summary?.hiddenBackground ?? 0,
        hiddenUnattributed: action.summary?.hiddenUnattributed ?? 0,
        all: params.all ?? false,
        pruned,
      },
      this.secrets,
    );
    return { text, data: this.maskData({ action, requests, events }) };
  }

  async trace(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(
      z.object({
        action: z.number().optional(),
        since: z.number().optional(),
        type: z.array(z.string()).optional(),
        bg: z.boolean().optional(),
        limit: z.number().optional(),
        find: z.string().min(1).optional(),
        url: z.string().min(1).optional(),
        method: z.string().min(1).optional(),
        status: z.string().min(1).optional(),
      }),
      rawParams,
    );

    this.adoptLate();

    if ([params.find, params.url, params.method, params.status].some((f) => f !== undefined)) {
      const found = searchTraffic(
        this.store.requests({
          ...(params.action === undefined ? {} : { actionId: params.action }),
          ...(params.since === undefined ? {} : { since: params.since }),
        }),
        params,
        {
          url: (r) => maskUrlSecrets(this.secrets.mask(r.url)),
          sent: (r) => (r.postData === undefined ? undefined : this.secrets.mask(maskBody(r.postData, headerValueOf(r.requestHeaders, 'content-type'), false))),
          answer: (r) => {
            const body = r.bodyHash === undefined ? null : this.bodies.read(r.bodyHash);
            return body === null || body.includes(0) ? undefined : this.maskBodyBytes(body, r.mimeType).toString('utf8');
          },
        },
      );
      return { text: formatTraffic(found, params.limit ?? 30), data: this.maskData(found) };
    }

    const query: Parameters<TraceStore['events']>[0] = {};
    if (params.action !== undefined) query.actionId = params.action;
    if (params.since !== undefined) query.since = params.since;
    if (params.type?.length) query.types = params.type as EventType[];

    // R8: filtering with `buckets: ['attributed', 'unattributed']` drops a
    // row whose bucket is still SQL NULL (never fell inside any action's
    // window) along with the background ones we actually mean to hide;
    // post-filter instead so null/unattributed both show by default.
    let events = this.store.events(query);
    if (!params.bg) events = events.filter((e) => e.bucket !== 'background');
    // The last ones, as in `history`: what just happened is what gets asked.
    if (params.limit !== undefined) events = events.slice(-params.limit);

    const actions = this.store.actions();
    const requests = new Map(this.store.requests().map((r) => [r.id, r]));
    return { text: formatTrace({ actions, events, requests }, this.secrets), data: this.maskData(events) };
  }

  async request(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(RequestParamsSchema, rawParams);
    this.adoptLate();
    const rec = this.store.getRequest(params.id);
    if (!rec) throw new RastroError(`no request ${params.id}`, 'rastro trace --url <part of the address> finds it');
    const reveal = params.reveal ?? false;

    if (reveal && rec.sealed) assertRaw(rec);
    if (params.curl) {
      return { text: toCurl(rec, reveal, this.secrets), data: this.maskData(rec, reveal) };
    }

    let body: { text: string; truncated: boolean } | null = null;
    const files: string[] = [];
    if ((params.body || params.full) && rec.bodyHash) {
      if (params.full) {
        const buf = this.bodies.read(rec.bodyHash);
        if (buf) {
          const filePath = join(this.paths.out, `${rec.id}-body`);
          writePrivateFile(filePath, reveal ? buf : this.maskBodyBytes(buf, rec.mimeType), { replace: true });
          files.push(filePath);
        }
      } else {
        // Masked whole, then cut: half a JSON document cannot be masked by field.
        const buf = this.bodies.read(rec.bodyHash);
        const whole = buf === null ? null : (reveal ? buf : this.maskBodyBytes(buf, rec.mimeType));
        if (whole) body = { text: whole.subarray(0, 1024).toString('utf8'), truncated: whole.length > 1024 };
      }
    }

    const missing = (params.body || params.full) && !rec.bodyHash ? `\nbody not available: ${whyNoBody(rec)}` : '';
    const text = formatRequest(rec, { body, reveal }, this.secrets) + missing + (files.length ? `\nbody written to ${files[0]}` : '');
    // --json used to drop the body entirely, so a caller asking for both got
    // headers and nothing else. Carry whatever the text form carries.
    const data = { ...this.maskData(rec, reveal), ...(body ? { body: body.text, bodyTruncated: body.truncated } : {}) };
    return { text, data, ...(files.length ? { files } : {}) };
  }

  private maskedJson(value: unknown): string {
    return JSON.stringify(maskDeep(value, (text) => maskText(this.secrets.mask(text)), { keys: true }));
  }

  /** A stored body with its credential fields masked; binary content as is. */
  private maskBodyBytes(buf: Buffer, mimeType: string | undefined): Buffer {
    const text = buf.toString('utf8');
    if (text.includes('\u0000')) return buf;
    return Buffer.from(this.secrets.mask(maskBody(text, mimeType, false)));
  }

  async snapshot(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(ActionIdSchema.extend({ phase: z.enum(['before', 'after']).optional() }), rawParams);
    const action = this.store.getAction(params.action);
    if (!action) throw new RastroError(`no action #${params.action}`, 'run rastro history');
    const snapshotId =
      params.phase === 'before' ? action.snapshotBefore : (action.snapshotAfter ?? action.snapshotBefore);
    if (snapshotId === undefined) throw new RastroError(`no snapshot for action #${params.action}`);
    const snap = this.store.getSnapshot(snapshotId);
    if (!snap) throw new RastroError(`no snapshot for action #${params.action}`);
    const view = buildView(snap, {});
    return { text: formatView(view), data: this.maskData(snap) };
  }

  async screenshot(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(z.object({ path: z.string().optional(), full: z.boolean().optional(), force: z.boolean().optional() }), rawParams);
    const page = await this.ensureAlive();
    const filePath = params.path ?? join(this.paths.out, `screenshot-${Date.now()}.png`);
    const type = /\.jpe?g$/i.test(filePath) ? 'jpeg' : 'png';
    writePrivateFile(filePath, await page.screenshot({ type, fullPage: params.full ?? false }), { replace: params.force });
    if (params.full) await this.session!.reapplyEmulation(page, true);
    return { text: filePath, data: { file: filePath }, files: [filePath] };
  }

  async console(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(z.object({ errors: z.boolean().optional(), limit: z.number().optional(), all: z.boolean().optional() }), rawParams);
    let events = this.store.events({ types: ['console', 'exception'] });
    if (params.errors) events = events.filter((e) => e.type === 'exception' || e.data.level === 'error');
    const last = this.store.lastAction();
    if (!params.all && last) events = events.filter((e) => e.t >= last.t0);
    if (params.limit !== undefined) events = events.slice(-params.limit);
    const none = `nothing in the console${params.all || !last ? '' : ` since #${String(last.id)} (--all for the whole session)`}`;
    return { text: events.length === 0 ? none : formatConsole(events, this.secrets), data: this.maskData(events) };
  }

  async cookies(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(RevealParamsSchema, rawParams);
    const reveal = params.reveal ?? false;
    const session = this.requireSession();
    const cookies = await this.recorder.cookies(session.context);
    return { text: formatCookies(cookies, reveal), data: this.maskData(cookies, reveal) };
  }

  async storage(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(RevealParamsSchema, rawParams);
    const reveal = params.reveal ?? false;
    const page = await this.ensureAlive();
    const raw = await this.recorder.storage(page);
    const entries = [
      ...Object.entries(raw?.local ?? {}).map(([key, value]) => ({ area: 'local' as const, key, value })),
      ...Object.entries(raw?.session ?? {}).map(([key, value]) => ({ area: 'session' as const, key, value })),
    ];
    // Same rule the formatted text already applies: a field named like a
    // credential is masked even if its value was never typed through `act`
    // (so never registered in `secrets`) — e.g. a token the page set itself.
    if (raw === undefined) return { text: 'this page has no readable storage', data: [] };
    const masked = entries.map((e) => (!reveal && isSensitiveFieldName(e.key) ? { ...e, value: MASK } : reveal ? e : { ...e, value: maskBody(e.value, undefined, false) }));
    return { text: formatStorage(masked, reveal, this.secrets), data: this.maskData(masked, reveal) };
  }

  async tabs(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(z.object({ select: z.string().optional(), close: z.string().optional() }), rawParams);
    const session = this.requireSession();
    if (params.select) {
      const theirs = session.theirTabs().find((t) => t.id === params.select);
      const tab = theirs !== undefined ? await session.adopt(theirs.page) : session.tab(params.select);
      if (!tab) throw new RastroError(`no tab ${params.select}`, 'run rastro tabs');
      session.activeTabId = tab.id;
      await tab.page.bringToFront().catch(() => undefined);
    }
    if (params.close) {
      const tab = session.tab(params.close);
      if (!tab) throw new RastroError(`no tab ${params.close}`, 'run rastro tabs');
      if (session.isAdopted(tab.page)) throw new RastroError(`${tab.id} is the person's own tab`, 'they close it themselves');
      // The way out of a page that no longer answers, so it neither asks the
      // page anything nor refuses to close the last one: a blank tab replaces it.
      const next = session.allTabs().find((t) => t.id !== tab.id) ?? (await session.openTab());
      if (session.activeTabId === tab.id) session.activeTabId = next.id;
      await within(CLOSE_TAB_MS, tab.page.close(), () => new RastroError(`tab ${tab.id} does not close`, 'rastro kill, then rastro open <url> (history is kept)'));
    }
    const tabs = await Promise.all(
      session.allTabs().map(async (t) => ({
        id: t.id,
        url: t.page.url(),
        title: await this.safeTitle(t.page),
        active: t.id === session.activeTabId,
      })),
    );
    const theirs = await Promise.all(session.theirTabs().map(async (t) => ({ id: t.id, url: t.page.url(), title: await this.safeTitle(t.page), active: false, theirs: true })));
    const own = theirs.length === 0 ? '' : `\nthe person's own tabs (select one only if they asked for it):\n${formatTabs(theirs)}`;
    return { text: this.secrets.mask(`${formatTabs(tabs)}${own}`), data: this.maskData([...tabs, ...theirs]) };
  }

  async eval(rawParams: Record<string, unknown>): Promise<RpcResult> {
    assertMethodAllowed(this.policy, 'eval', rawParams);
    const params = parse(z.object({ ref: z.string().optional(), expr: z.string() }), rawParams);
    const page = await this.ensureAlive();
    let result: unknown;
    if (params.ref) {
      const locator = await this.resolveRef(page, params.ref);
      result = await locator.evaluate(new Function('el', `return (${params.expr});`) as (el: Element) => unknown);
    } else {
      result = await page.evaluate(params.expr).catch((err: unknown) => {
        // The first line says what broke; the rest is a stack of the tool's own.
        throw new RastroError(this.secrets.mask(quote((err instanceof Error ? err.message : String(err)).split('\n')[0]!.replace(/^page\.evaluate: /, ''), 300).slice(1, -1)));
      });
    }
    // No truncation here: the CLI already spills anything over 4 KB to a 0600
    // file. Cutting at 1 KB in the engine silently ate the tail of any real
    // extraction and left no marker saying so.
    return { text: JSON.stringify(result ?? null), data: result };
  }

  async replay(rawParams: Record<string, unknown>): Promise<RpcResult> {
    assertMethodAllowed(this.policy, 'replay', rawParams);
    const params = parse(ReplayParamsSchema, rawParams);
    if (!params.yes) {
      // An error, not a note: this exits non-zero, so a script that replays
      // without the flag cannot mistake the refusal for a completed replay.
      throw new RastroError(
        `replay of ${params.id} requires --yes: it may have real effects`,
        `rastro replay ${params.id} --yes`,
      );
    }
    const rec = this.store.getRequest(params.id);
    if (!rec) throw new RastroError(`no request ${params.id}`);
    assertRaw(rec);
    const session = this.requireSession();

    return this.runAction({
      kind: 'replay',
      source: 'agent',
      targetName: rec.url,
      perform: async (_page, ctx) => {
        const host = URL.canParse(rec.url) ? new URL(rec.url).hostname : '';
        const allowed = session.mayWrite(rec.method, rec.url) && session.mayReach(rec.url);
        if (!allowed) {
          this.store.addEvent({
            t: this.now(),
            type: 'blocked_write',
            actionId: null,
            bucket: null,
            tabId: session.activeTabId,
            requestId: null,
            data: { method: rec.method, url: rec.url, host },
          });
          return;
        }
        ctx.requests.push(await this.sendReplay(session, rec, ctx));
      },
    });
  }

  /** What the pages downloaded, newest last. */
  async downloads(): Promise<RpcResult> {
    const files = this.store.events({ types: ['download'] }).map((e) => ({
      name: String(e.data.filename ?? ''),
      path: String(e.data.path ?? ''),
      ...(typeof e.data.size === 'number' ? { size: e.data.size } : {}),
      action: e.actionId,
    }));
    const lines = files.map((f) => `${f.path}${'size' in f ? ` · ${String(f.size)} bytes` : ''}${f.action !== null ? ` · from #${String(f.action)}` : ''} · ${quote(f.name)}`);
    return { text: lines.join('\n') || 'no downloads', data: files };
  }

  /** The session as one HTML page for a person. Needs no open browser. */
  async report(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(z.object({ path: z.string().optional() }), rawParams);
    const actions = this.store.actions();
    if (actions.length === 0) throw new RastroError('nothing to report: this session has done nothing yet');
    this.adoptLate();
    const session = this.store.getSession();
    const html = toReport({
      session: session?.name ?? 'default',
      startedAt: session?.startedAt ?? '',
      version: VERSION,
      // Masked before the markup is built: afterwards a value cut or escaped
      // by it no longer looks like the one to hide.
      actions: this.maskData(actions),
      requests: this.maskData(this.store.requests()),
      events: this.maskData(this.store.events({ types: ['blocked_write'] })),
    });
    const filePath = params.path ?? join(this.paths.exports, `report-${Date.now()}.html`);
    writePrivateFile(filePath, maskUrlSecrets(this.secrets.mask(html)), { replace: true });
    return { text: filePath, data: { file: filePath }, files: [filePath] };
  }

  /** The logins of this session (cookies and localStorage) in a file, 0600,
   * in Playwright's storageState format so other tools read it too. */
  async stateExport(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(z.object({ path: z.string() }), rawParams);
    const session = this.requireSession();
    const state = await session.context.storageState();
    writePrivateFile(params.path, `${JSON.stringify(state, null, 2)}\n`, { replace: true });
    return {
      text: `${params.path} · ${plural(state.cookies.length, 'cookie')} · ${plural(state.origins.length, 'site')} with storage · whoever has this file is logged in as you`,
      data: { file: params.path, cookies: state.cookies.length, origins: state.origins.length },
      files: [params.path],
    };
  }

  async stateImport(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(z.object({ path: z.string() }), rawParams);
    const session = this.requireSession();
    const bound = loadBinding(this.paths);
    if (session.attached !== undefined || (bound !== null && !bound.copy)) {
      throw new RastroError("this session runs on the person's own browser or profile", 'import into another session (-s name): it replaces the logins of the one it goes to');
    }
    // Somebody's logins from a file, like a borrowed profile: a list of profiles leaves them out.
    assertProfileAllowed(this.policy, 'a saved session');
    let state: { cookies: unknown[]; origins: unknown[] };
    try {
      state = JSON.parse(readFileSync(params.path, 'utf8')) as typeof state;
      if (!Array.isArray(state.cookies) || !Array.isArray(state.origins)) throw new Error('no cookies or origins');
    } catch {
      throw new RastroError(`${params.path} is not a saved session`, 'write one with rastro session export <file>', 'usage');
    }
    await session.context.setStorageState(params.path);
    return {
      text: `${plural(state.cookies.length, 'cookie')} and the storage of ${plural(state.origins.length, 'site')} imported · reload to use them`,
      data: { cookies: state.cookies.length, origins: state.origins.length },
    };
  }

  async allow(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const result = allow(this, rawParams);
    this.openedToCheck = false; // now somebody chose
    return result;
  }

  async approve(rawParams: Record<string, unknown>): Promise<RpcResult> {
    return approve(this, rawParams);
  }

  /** Sends a recorded request again and records it as one more, so that what
   * it did is in the trace like everything else. Returns its id. */
  private async sendReplay(session: Session, rec: RequestRecord, ctx: RunActionCtx): Promise<string> {
    const t = this.now();
    const id = this.store.nextRequestId();
    const tabId = session.activeTabId;
    const sent: RequestRecord = {
      id,
      cdpId: `replay-${id}`,
      tabId,
      t,
      method: rec.method,
      url: rec.url,
      resourceType: 'fetch',
      initiator: { type: 'other', stackHasInterval: false },
      requestHeaders: rec.requestHeaders,
      timing: { startMs: t },
      origin: 'other',
      isNavigation: false,
      actionId: null,
      bucket: null,
    };
    if (rec.postData !== undefined) sent.postData = rec.postData;
    this.store.upsertRequest(sent);
    this.store.addEvent({ t, type: 'request', actionId: null, bucket: null, tabId, requestId: id, data: { method: rec.method, url: rec.url, source: 'replay' } });

    // The session's own proxy is the browser context's, which its request
    // client uses too; one from the environment only the browser would see.
    // One with a login is answered by the guard, which this request does not pass.
    const saved = loadProxy(this.paths);
    const proxy = saved !== undefined && saved.username === undefined ? undefined : proxyFor(this.paths, rec.url);
    const own = proxy && (await playwrightRequest.newContext({ proxy, storageState: await session.context.storageState() }));
    try {
      // `context.request` bypasses page routing (it is not a page navigation
      // or fetch), so the caller applies the write guard by hand. Redirects
      // are never followed: a 307 would hand the same body to a host nobody
      // checked. What it answered is what the caller needs to know.
      const res = await (own ?? session.context.request).fetch(rec.url, {
        ...this.limits(),
        method: rec.method,
        headers: { ...session.authHeader(rec.url), ...rec.requestHeaders },
        maxRedirects: 0,
        ...(rec.postData === undefined ? {} : { data: rec.postData }),
      });
      sent.timing.responseMs = this.now();
      sent.status = res.status();
      sent.statusText = res.statusText();
      sent.responseHeaders = {};
      for (const { name, value } of res.headersArray()) sent.responseHeaders[name] = name in sent.responseHeaders ? `${sent.responseHeaders[name]!}\n${value}` : value;
      const mimeType = res.headers()['content-type']?.split(';')[0];
      if (mimeType) sent.mimeType = mimeType;
      const body = await res.body();
      if (body.length > 0) Object.assign(sent, { bodyHash: this.bodies.put(body).hash, bodySize: body.length });
      if (own) await session.context.addCookies((await own.storageState()).cookies);
      const location = res.headers()['location'];
      ctx.note = `replayed ${sanitize(rec.method)} ${shortUrl(rec.url)} → ${String(sent.status)}${location ? ` · redirect to ${sanitize(location)} not followed` : ''}`;
    } catch (err) {
      sent.failed = playwrightError(err);
      ctx.requests.push(id);
      throw new RastroError(`replayed ${sanitize(rec.method)} ${shortUrl(rec.url)}, no answer: ${sent.failed}`);
    } finally {
      sent.timing.endMs = this.now();
      this.store.upsertRequest(sent);
      this.store.addEvent({ t: this.now(), type: sent.failed === undefined ? 'response' : 'request_failed', actionId: null, bucket: null, tabId, requestId: id, data: sent.failed === undefined ? { status: sent.status, url: rec.url } : { url: rec.url, reason: sent.failed } });
      await own?.dispose();
    }
    return id;
  }

  async export(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(ExportParamsSchema, rawParams);
    const sessionRec = this.store.getSession();
    const startedAt = sessionRec?.startedAt ?? new Date().toISOString();

    if (params.format === 'har') {
      const har = toHar({
        startedAt,
        creatorVersion: VERSION,
        requests: this.store.requests(),
        actions: this.store.actions(),
        // S5: explicit, rather than relying on toHar's own no-mask-given
        // default, so this stays safe even if that default ever changes;
        // request bodies are opt-in via `--bodies` (R11) — omitted, response
        // content is omitted too, matching how `request --body` behaves.
        mask: (h) => maskHeaders(h, false),
        ...(params.bodies
          ? {
              body: (hash: string) => {
                const buf = this.bodies.read(hash);
                if (!buf) return undefined;
                return buf.includes(0) ? { text: buf.toString('base64'), encoding: 'base64' as const } : { text: buf.toString('utf8') };
              },
            }
          : {}),
      });
      const filePath = params.path ?? join(this.paths.exports, `export-${Date.now()}.har`);
      // Belt-and-suspenders: also scrub any typed secret that slipped past
      // the structural header/body masking above (e.g. echoed into a URL).
      writePrivateFile(filePath, this.maskedJson(har), { replace: params.force });
      return { text: filePath, data: { file: filePath }, files: [filePath] };
    }

    if (params.format === 'perfetto') {
      const perfetto = toPerfetto({
        requests: this.store.requests(),
        actions: this.store.actions(),
        events: this.store.events(),
        sessionName: sessionRec?.name ?? 'default',
      });
      const filePath = params.path ?? join(this.paths.exports, `export-${Date.now()}.json`);
      writePrivateFile(filePath, this.maskedJson(perfetto), { replace: params.force });
      return { text: filePath, data: { file: filePath }, files: [filePath] };
    }

    const session = this.requireSession(); // the other formats only need the stored trace
    if (!this.config.pwTrace) {
      throw new RastroError('pw-trace export requires a recording', 'start one now, on this same session: rastro open --pw-trace');
    }
    // S4: a Playwright trace holds the cookies, headers and bodies of the whole
    // session and cannot be redacted, whether or not a password was typed.
    if (!params.reveal) {
      throw new RastroError('export pw-trace refused: it holds cookies, headers and typed text in clear', 'pass --reveal to export it anyway, or export har');
    }
    const filePath = params.path ?? join(this.paths.exports, `export-${Date.now()}.zip`);
    const zip = join(this.paths.out, `trace-${Date.now()}.zip`);
    await session.context.tracing.stop({ path: zip });
    // tracing.stop ends the recording; restart it so later actions keep being traced.
    await session.context.tracing.start({ screenshots: true, snapshots: true });
    try {
      writePrivateFile(filePath, readFileSync(zip), { replace: params.force });
    } finally {
      rmSync(zip, { force: true });
    }
    const warning = 'warning: pw-trace is NOT redacted; it contains typed text and cookies';
    return { text: `${filePath}\n${warning}`, data: { file: filePath }, files: [filePath] };
  }

  /** Shows, sets or clears the screen size every tab of the session renders at. */
  async viewport(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(ViewportParamsSchema, rawParams);
    const session = this.requireSession();
    await this.ensureAlive();
    const changing = params.size !== undefined || params.mobile !== undefined || params.scale !== undefined;
    if (changing) {
      const current = session.emulation;
      const spec = params.size ?? (current ? `${current.width}x${current.height}` : 'mobile');
      // Without a size, the flags change on top of the current emulation.
      const keep = params.size === undefined ? current : null;
      await session.setEmulation(parseViewport(spec, { mobile: params.mobile ?? keep?.mobile, scale: params.scale ?? keep?.scale }));
    }
    let text = describeViewport(session.emulation, this.sessionHeaded);
    // The user agent travels with requests: a server that picks a mobile
    // layout from it only sees the new one on the next load.
    if (changing && session.emulation?.mobile) text += ' · reload for server-side mobile detection';
    return { text, data: session.emulation ?? null };
  }

  async status(): Promise<RpcResult> {
    const open = this.session !== undefined;
    const data = {
      open,
      version: VERSION,
      url: open ? this.session!.activePage().url() : undefined,
      activeTab: open ? this.session!.activeTabId : undefined,
      actions: this.store.actions().length,
      // Somebody may be sitting in front of it, however quiet it is here.
      attended: open && !this.session!.dead && (this.sessionHeaded || this.flows.recording),
      // It keeps something of the person's from them, or a copy of their logins.
      borrowed: open && (this.session!.attached !== undefined || loadBinding(this.paths) !== null),
    };
    return { text: `session ${open ? 'open' : 'closed'}${open ? ` · ${data.url}` : ''}`, data };
  }

  async close(rawParams: Record<string, unknown> = {}): Promise<RpcResult> {
    const params = parse(CloseParamsSchema, rawParams);
    await this.shutdown();
    return closeTrace(this.paths, params);
  }

  async recordStart(rawParams: Record<string, unknown>): Promise<RpcResult> {
    return this.flows.recordStart(rawParams);
  }
  async recordStop(rawParams: Record<string, unknown>): Promise<RpcResult> {
    return this.flows.recordStop(rawParams);
  }
  async flowSave(rawParams: Record<string, unknown>): Promise<RpcResult> {
    return this.flows.flowSave(rawParams);
  }
  async flowRun(rawParams: Record<string, unknown>): Promise<RpcResult> {
    return this.flows.flowRun(rawParams);
  }
  async flowCheck(rawParams: Record<string, unknown>): Promise<RpcResult> {
    return this.flows.flowCheck(rawParams);
  }
  async routineRun(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(RoutineRunParamsSchema, rawParams);
    const input: RoutineRunInput = { file: params.file };
    if (params.params !== undefined) input.params = params.params;
    if (params.limitMs !== undefined) input.limitMs = params.limitMs;
    if (params.trustedOnly !== undefined) input.trustedOnly = params.trustedOnly;
    const result = await runRoutineInBrowser(this, input);
    return { text: formatRoutineResult(result), data: result };
  }
  async flowLink(rawParams: Record<string, unknown>): Promise<RpcResult> {
    return linkFlow(this, parse(FlowLinkParamsSchema, rawParams));
  }
  async flowExport(rawParams: Record<string, unknown>): Promise<RpcResult> {
    return this.flows.flowExport(rawParams);
  }
  async flowImport(rawParams: Record<string, unknown>): Promise<RpcResult> {
    return this.flows.flowImport(rawParams);
  }
  async floodStep(rawParams: Record<string, unknown>): Promise<RpcResult> {
    return floodStep(this, rawParams);
  }
  async floodExport(params: Record<string, unknown> = {}): Promise<RpcResult> {
    return floodExport(this, params);
  }
  async floodImport(rawParams: Record<string, unknown>): Promise<RpcResult> {
    return floodImport(this, rawParams);
  }
}

export async function createEngine(session: string): Promise<Engine & { shutdown(): Promise<void> }> {
  return EngineCore.create(session);
}
