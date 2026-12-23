// Browser/context/page lifecycle: tabs registry, dialog policy, downloads,
// popups, crash detection with lazy relaunch, and the write guard.

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright-core';
import type { SessionPaths } from '../core/paths.ts';
import { assertProfileFree, backupSavedSession, loadBinding, restoreSavedSession, type ProfileBinding } from '../core/profiles.ts';
import { copyNotes, createProfileCopy, currentProfileCopy, removeProfileCopy, sweepProfileCopies } from '../core/profile-copy.ts';
import { resolveSettings, type HttpAuth, type Settings } from './settings.ts';
import { connectAttached, leaveDialogsAlone, RequestOwner, type AttachTarget } from './attach.ts';
import { writePrivateFile } from '../core/files.ts';
import { RastroError } from '../core/types.ts';
import { dirsBeyond, NO_POLICY, type Policy } from '../security/policy.ts';
import { hostAllowed, isWriteMethod, requestAllowed } from '../security/rules.ts';
import { HeldWrites, type HeldWrite } from './held.ts';
import { guardBlobWorkers, guardWebSockets, WorkerGuard, type WebSocketGuard } from './websocket-guard.ts';
import { loadProxy } from '../core/proxy.ts';
import { within } from './deadline.ts';
import { assertDisplay, explainLaunchError, sandboxDisabled } from './launch.ts';
import { applyEmulation, type Emulation } from './viewport.ts';
import { reserveFile } from './downloads.ts';

export interface TabRecord {
  id: string;
  page: Page;
  /** The tab that opened this one: where to go back to when it closes itself. */
  openerId?: string;
}

/** How to answer the questions (`confirm`, `prompt`, leave-page) one action opens. */
export interface DialogAnswer {
  action: 'accept' | 'dismiss';
  /** Typed into a `prompt`; the page's own default text when absent. */
  text?: string;
}

export interface SeenDialog {
  kind: string;
  message: string;
  handled: 'accepted' | 'dismissed';
  /** What a prompt was answered. */
  text?: string;
  defaultText?: string;
}

export interface SessionOptions {
  headed?: boolean;
  allowWrite?: string[];
  /** Absolute directories `upload` may read from, besides the session uploads dir. */
  allowUpload?: string[];
  /** Hosts pages may talk to at all, reads included; absent, any. */
  allowHosts?: string[];
  /** Absolute directories whose files may be opened as pages. */
  allowFiles?: string[];
  /** Hold a write outside the allowlist for a person instead of blocking it. */
  approveWrites?: boolean;
  dialogs?: 'accept' | 'dismiss';
  /** Language, time zone, proxy…: what the browser starts with (settings.ts). */
  settings?: Settings;
  /** Work in this browser of the person's instead of launching one. */
  attach?: AttachTarget;
}

/** The part of the options that says what the session may do. */
export type Permissions = Required<Pick<SessionOptions, 'allowWrite' | 'allowUpload' | 'allowFiles' | 'approveWrites'>> & Pick<SessionOptions, 'allowHosts'>;

/** Callbacks the engine wires up to turn session lifecycle moments into trace
 * events; session.ts has no store dependency of its own. */
export interface SessionHooks {
  onPageCreated(tab: TabRecord): void;
  onTabOpen(tabId: string, url: string): void;
  onTabClose(tabId: string): void;
  onDialog(tabId: string, dialog: SeenDialog): void;
  /** A download began. The page's navigation to it, if any, will be reported
   * by the browser as cancelled: that is not a failure. */
  onDownloadStart(tabId: string, key: number, filename: string, url: string): void;
  /** It ended; `failure` says why when there is no file. */
  onDownload(tabId: string, key: number, file: { filename: string; path: string; size?: number; failure?: string }): void;
  /** The active tab closed itself and `backTo` is active now. */
  onTabFallback(tabId: string, backTo: string): void;
  /** `body` and `contentType` are what the browser built for the aborted
   * request, when it exposes them; they never left the browser. */
  onBlockedWrite(tabId: string, method: string, url: string, host: string, body?: string, contentType?: string): void;
  /** A request of any method to a place pages may not reach. */
  onBlockedRequest?(tabId: string, method: string, url: string): void;
  /** A WebSocket message that left from a worker, where no recorder listens. */
  onWorkerSocketSent?(tabId: string, url: string, message: string): void;
  /** A write waiting for a person; the server has received nothing. */
  onHeldWrite?(write: HeldWrite): void;
  onCrash(tabId: string): void;
  /**
   * Every request the guard lets out, reads included. Unlike a per-page CDP
   * session it misses neither a popup's first requests (R5) nor a worker's.
   * `networkId` is what CDP's Network domain calls the same request.
   */
  onRequestSeen?(tabId: string, method: string, url: string, resourceType: string, networkId?: string): void;
  /**
   * The body of an allowed write, as the router saw it. CDP's Network domain
   * leaves some bodies out — a multipart form posted into an iframe (how
   * Moodle uploads a file) has none there, and `getRequestPostData` cannot find
   * it — but the router gets the full structure.
   */
  onWriteBody?(method: string, url: string, body: string): void;
  /**
   * Every write the guard let out, whichever frame, worker or tab sent it and
   * whether or not the recorder is attached to that target. The one complete
   * list of writes a session makes: "no write was sent" is only true if this
   * never fired. `heldId` names the held write a person approved.
   */
  onWriteSent?(tabId: string, method: string, url: string, resourceType: string, networkId?: string, heldId?: string): void;
}

/**
 * Browsers to fall back to, in order, when `RASTRO_CHROMIUM` is unset.
 *
 * Chromium stays first so an existing profile keeps the binary that wrote it:
 * switching engines under a persistent profile is what corrupts it. A real
 * Google Chrome is worth pointing at deliberately, though — only Chrome reports
 * a `Google Chrome` brand in `navigator.userAgentData`, so only Chrome gets
 * past the "switch to Chrome to install extensions" wall on the Web Store and
 * past sites that gate on that brand.
 */
const BROWSER_CANDIDATES = [
  // Linux
  '/usr/bin/chromium',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/brave',
  '/usr/bin/brave-origin',
  '/usr/bin/microsoft-edge',
  // macOS. Not platform-gated: these simply never exist on Linux.
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

/**
 * Throws rather than returning undefined when nothing matches. Undefined would
 * send playwright-core looking for its own bundled download and fail with
 * `run npx playwright install` — advice that is wrong here, because rastro
 * drives the user's real browser and profile, never a downloaded one.
 */
export function resolveExecutablePath(): string {
  const fromEnv = process.env.RASTRO_CHROMIUM;
  if (fromEnv) return fromEnv;
  const home = homedir();
  const found = [...BROWSER_CANDIDATES, ...BROWSER_CANDIDATES.filter((p) => p.startsWith('/Applications/')).map((p) => join(home, p))].find(
    (path) => existsSync(path),
  );
  if (found) return found;
  throw new RastroError(
    'no Chromium-family browser found',
    `install Chromium, Chrome, Brave or Edge, or point $RASTRO_CHROMIUM at the binary. Looked in: ${BROWSER_CANDIDATES.join(', ')}`,
  );
}

/**
 * Unpacked extension directories from `RASTRO_EXTENSIONS` (`:`-separated), for
 * extensions that must be present without a human clicking through the Web
 * Store — the only way to get one into a headless replay.
 *
 * Extensions the profile already has installed need nothing here; they load
 * because we drop Playwright's `--disable-extensions` (see `createContext`).
 */
function extensionArgs(): string[] {
  const raw = process.env.RASTRO_EXTENSIONS;
  if (!raw) return [];
  const dirs = raw
    .split(':')
    .map((d) => d.trim())
    .filter((d) => d && existsSync(d));
  return dirs.length ? [`--load-extension=${dirs.join(',')}`] : [];
}

/** WebMCP: tools a page declares for agents (page-tools.ts). A second
 * --enable-features replaces Playwright's own, so its two go along. */
const ENABLED_FEATURES = '--enable-features=WebMCP,CDPScreenshotNewSurface,SkipListAccountsWithoutGaiaCookies';

export { hostAllowed };

/** Whether a `file:` address is inside the session's directories and the policy's. */
export function mayOpenFile(url: string, allowFiles: string[], policy: Policy): boolean {
  let path: string;
  try {
    path = fileURLToPath(url);
  } catch {
    return false;
  }
  return dirsBeyond([path], allowFiles).length === 0 && dirsBeyond([path], policy.allowFiles).length === 0;
}

const EGL_VENDOR_DIR = '/usr/share/glvnd/egl_vendor.d';
const VULKAN_ICD_DIR = '/usr/share/vulkan/icd.d';

/**
 * Environment for the browser process. `--disable-gpu` alone still lets
 * Chromium's gpu-process load libEGL_nvidia and open /dev/nvidiactl (measured
 * on a muxless laptop), which keeps a discrete NVIDIA GPU awake. When NVIDIA's
 * vendor files are installed, point GLVND and the Vulkan loader at the
 * non-NVIDIA ones instead. Explicit user values win; RASTRO_KEEP_GPU_ENV=1
 * disables the override.
 */
export function browserEnv(base: NodeJS.ProcessEnv = process.env, dirs = { egl: EGL_VENDOR_DIR, vulkan: VULKAN_ICD_DIR }): Record<string, string> {
  const env = Object.fromEntries(Object.entries(base).filter((e): e is [string, string] => e[1] !== undefined));
  if (base.RASTRO_KEEP_GPU_ENV === '1') return env;
  const list = (dir: string): string[] => {
    try {
      return readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
  };
  const egl = list(dirs.egl);
  if (egl.some((f) => f.includes('nvidia')) && env.__EGL_VENDOR_LIBRARY_FILENAMES === undefined) {
    const others = egl.filter((f) => !f.includes('nvidia')).map((f) => join(dirs.egl, f));
    if (others.length) env.__EGL_VENDOR_LIBRARY_FILENAMES = others.join(':');
    env.__GLX_VENDOR_LIBRARY_NAME ??= 'mesa';
  }
  const icds = list(dirs.vulkan);
  if (icds.some((f) => f.includes('nvidia')) && env.VK_ICD_FILENAMES === undefined && env.VK_DRIVER_FILES === undefined) {
    const others = icds.filter((f) => !f.includes('nvidia')).map((f) => join(dirs.vulkan, f));
    if (others.length) env.VK_ICD_FILENAMES = others.join(':');
  }
  env.CUDA_VISIBLE_DEVICES ??= '';
  return env;
}

/** How long a browser gets to close by itself. Flushing a profile takes well
 * under a second. */
const CLOSE_MS = 3000;

export class Session {
  context: BrowserContext;
  readonly downloadsPath: string;
  allowWrite: string[];
  /** Session uploads dir plus any `allowUpload` dirs from the latest options. */
  uploadDirs: string[];
  allowHosts: string[] | undefined;
  allowFiles: string[];
  approveWrites: boolean;
  /** The person's ceiling, checked on every request next to the session's own lists. */
  readonly policy: Policy;
  readonly held = new HeldWrites();
  dialogs: 'accept' | 'dismiss';
  activeTabId = '';
  /** No write leaves, whatever the allowlist says: the caller of the run in progress is gone. */
  writesHeld = false;
  /** Set by a flood or a `flow check`, asked before any request that is not a write goes out:
   * `blocked` holds it as a write would be, `silent` holds it unrecorded. */
  refuse?: (request: { url: string; method: string; resourceType: string; mainFrame: boolean }) => 'blocked' | 'silent' | undefined;
  /** Overrides `dialogs` for the action in progress. */
  dialogAnswer: DialogAnswer | undefined;
  /** Every dialog and download of the session, oldest first: an action compares
   * lengths to know whether it caused one. */
  readonly seenDialogs: SeenDialog[] = [];
  downloadsStarted = 0;
  /** A person is at the window (`record start`): they answer the dialogs. */
  personAnswers = false;
  /** Screen-size emulation every tab gets, new ones and relaunches included. */
  emulation: Emulation | null = null;

  private readonly emulationClients = new Map<Page, CDPSession>();
  private readonly tabs = new Map<string, TabRecord>();
  private readonly crashedTabs = new Set<string>();
  private readonly writeGuardReady = new Map<Page, Promise<void>>();
  private readonly hooks: SessionHooks;
  private readonly paths: SessionPaths;
  private headed: boolean;
  private settings: Settings;
  readonly attached: AttachTarget | undefined;
  /** Tabs of the person's that they handed over: never closed by us. */
  private readonly adopted = new Set<Page>();
  private owner: RequestOwner | undefined;
  private nextTabSeq = 0;
  private closedByUs = false;
  private isDead = false;
  /** Set while `openTab` waits for its page: that one is ours, not a popup. */
  private openingTab: { id?: string } | undefined;

  private constructor(context: BrowserContext, paths: SessionPaths, opts: SessionOptions, hooks: SessionHooks, policy: Policy) {
    this.hooks = hooks;
    this.policy = policy;
    this.context = context;
    this.paths = paths;
    this.downloadsPath = paths.downloads;
    this.allowWrite = opts.allowWrite ?? [];
    this.uploadDirs = [paths.uploads, ...(opts.allowUpload ?? [])];
    this.allowHosts = opts.allowHosts;
    this.allowFiles = opts.allowFiles ?? [];
    this.approveWrites = opts.approveWrites ?? false;
    // Nobody was asked, so the answer that changes nothing: «Delete the
    // account?» accepted by default did delete it.
    this.dialogs = opts.dialogs ?? 'dismiss';
    this.headed = opts.headed ?? false;
    this.settings = opts.settings ?? {};
    this.attached = opts.attach;
  }

  /** True after an unexpected context or browser close (not our own
   * `close()`). Call `relaunch()` to recover. */
  get dead(): boolean {
    return this.isDead;
  }

  static async launch(paths: SessionPaths, opts: SessionOptions, hooks: SessionHooks, policy: Policy = NO_POLICY): Promise<Session> {
    sweepProfileCopies();
    const context = await Session.createContext(paths, opts, true);
    const session = new Session(context, paths, opts, hooks, policy);
    session.wireContext();

    const initial = await session.firstPage();
    session.registerPage(initial, false);
    await session.whenWriteGuardReady(initial);
    return session;
  }

  /** The tab the session starts in. In the person's browser, always a new one. */
  private async firstPage(): Promise<Page> {
    if (this.attached !== undefined) {
      // The guard first: here nothing else stands between the tab and a write.
      await this.guardInstalled;
      return this.context.newPage();
    }
    return this.context.pages()[0] ?? (await this.context.newPage());
  }

  /**
   * Settles two preferences of Rastro's own profile before the browser starts
   * (Chromium rewrites the file on exit and would drop a later edit).
   *
   * - The omnibox searches DuckDuckGo: Google, the built-in default, answers
   *   automated browsers with a CAPTCHA nobody can pass, not even a person
   *   driving a recording.
   * - No password leak check: with it on, Chromium asks a Google server about
   *   every password submitted, traffic no trace of ours can show.
   */
  private static seedPreferences(profile: string): void {
    const file = join(profile, 'Default', 'Preferences');
    try {
      const prefs = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : {};
      const inner = (prefs.profile ?? {}) as Record<string, unknown>;
      if (prefs.default_search_provider_data !== undefined && inner.password_manager_leak_detection === false) return;
      prefs.profile = { ...inner, password_manager_leak_detection: false };
      prefs.default_search_provider_data ??= {
        template_url_data: {
          short_name: 'DuckDuckGo',
          keyword: 'duckduckgo.com',
          url: 'https://duckduckgo.com/?q={searchTerms}',
          suggestions_url: 'https://duckduckgo.com/ac/?q={searchTerms}&type=list',
          favicon_url: 'https://duckduckgo.com/favicon.ico',
          safe_for_autoreplace: false,
          prepopulate_id: 92,
          synced_guid: '485bf7d3-0215-45af-87dc-538868000092',
          id: '2',
        },
      };
      mkdirSync(join(profile, 'Default'), { recursive: true, mode: 0o700 });
      writePrivateFile(file, JSON.stringify(prefs), { replace: true });
    } catch {
      // A corrupt or unreadable Preferences file is Chromium's to rebuild;
      // neither preference is a reason not to launch.
    }
  }

  private static async createContext(paths: SessionPaths, opts: SessionOptions, first = false): Promise<BrowserContext> {
    if (opts.attach !== undefined) return (await connectAttached(opts.attach, paths.downloads)).contexts()[0]!;
    let borrowed = loadBinding(paths);
    if (borrowed === null) {
      Session.seedPreferences(paths.profile);
    } else {
      if (!existsSync(borrowed.executable)) {
        throw new RastroError(`${borrowed.label} is no longer installed at ${borrowed.executable}`, `bind the profile again: rastro profile use ${borrowed.browser}:${borrowed.profileDirectory}`);
      }
      // Checked on every launch, relaunches included: the user may have
      // reopened their browser while this session sat dead.
      if (borrowed.copy) {
        // A relaunch goes on with the copy it has: the session's own logins are in it.
        borrowed = (first ? undefined : currentProfileCopy(borrowed, paths)) ?? (await createProfileCopy(borrowed, paths));
      } else {
        assertProfileFree(borrowed);
        backupSavedSession(borrowed, paths.profileSessionsBackup);
      }
    }
    const headed = opts.headed ?? false;
    assertDisplay(headed);
    const args = [
      '--disable-gpu',
      ...(headed && process.env.WAYLAND_DISPLAY ? ['--ozone-platform=wayland'] : []),
      // Only a hint: a tiling compositor sizes the window itself.
      ...(headed ? ['--window-size=1280,900'] : []),
      // The browser's own chatter with accounts.google.com, which no trace of
      // ours shows. A borrowed profile keeps its account.
      ...(borrowed === null ? ['--gaia-url=http://127.0.0.1:9'] : [`--profile-directory=${borrowed.profileDirectory}`]),
      // WebRTC sends packets no guard can judge by host: off, unless every
      // host may be written to. (WebTransport: websocket-guard.ts.)
      ...(opts.allowWrite?.includes('*') ? [] : ['--webrtc-ip-handling-policy=disable_non_proxied_udp']),
      ...extensionArgs(),
      ENABLED_FEATURES,
    ];
    /**
     * A borrowed profile's cookies and saved passwords are encrypted with the
     * key in the system keyring. Playwright's `--password-store=basic` and
     * `--use-mock-keychain` swap that for a fixed key, so every login would
     * read as gone. Dropping them lets the browser pick its store the way it
     * does when the user starts it, including a distro wrapper's flags file
     * (`~/.config/brave-origin-flags.conf`), whose switches the wrapper puts
     * before ours and which `basic` would otherwise override.
     */
    const keyringArgs = borrowed === null ? [] : ['--password-store=basic', '--use-mock-keychain'];
    try {
      return await Session.launchContext(paths, borrowed, headed, args, keyringArgs, opts.settings ?? {});
    } catch (err) {
      if (borrowed?.copy) removeProfileCopy(paths);
      else if (borrowed !== null) restoreSavedSession(borrowed, paths.profileSessionsBackup);
      throw explainLaunchError(err);
    }
  }

  private static launchContext(
    paths: SessionPaths,
    borrowed: ProfileBinding | null,
    headed: boolean,
    args: string[],
    keyringArgs: string[],
    settings: Settings,
  ): Promise<BrowserContext> {
    // Only the session's own: the environment's reaches Chromium by itself.
    const proxy = loadProxy(paths);
    return chromium.launchPersistentContext(borrowed?.userDataDir ?? paths.profile, {
      executablePath: borrowed?.executable ?? resolveExecutablePath(),
      headless: !headed,
      args,
      /**
       * Playwright turns every extension off by default. The profile here is
       * the user's own and keeps whatever they installed in it, so those two
       * switches mean a password manager, an ad blocker or a work extension
       * silently does nothing — and `--load-extension` is ignored too.
       *
       * Dropped for headless as well as headed, on purpose: a flow recorded
       * with an extension shaping the page has to replay against the same
       * page, or the recorded selectors no longer match.
       *
       * The cost is real and lives in `installWriteGuard`: an extension's
       * background service worker is not a page, so its requests never reach
       * `context.route` — they are neither blocked by the allowlist nor
       * counted in the trace.
       */
      ignoreDefaultArgs: ['--disable-extensions', '--disable-component-extensions-with-background-pages', ...keyringArgs],
      // Playwright defaults this off, which adds `--no-sandbox` — a renderer
      // escape away from a profile holding live logins. Keep the sandbox,
      // unless the user said otherwise for this machine (root in a container).
      chromiumSandbox: !sandboxDisabled(),
      // Without its login: Playwright would answer it by intercepting requests
      // itself, and two interceptors stop each other. The guard answers.
      ...(proxy ? { proxy: { server: proxy.server, ...(proxy.bypass === undefined ? {} : { bypass: proxy.bypass }) } } : {}),
      env: browserEnv(),
      acceptDownloads: true,
      downloadsPath: paths.downloads,
      /**
       * `null` headed: an emulated viewport is applied through
       * `Emulation.setDeviceMetricsOverride`, which suppresses scrollbars, so
       * a human driving a recording cannot scroll or even see how much page is
       * left. Headless keeps the fixed size, where nothing renders a scrollbar
       * anyway and screenshots have to stay a predictable size.
       */
      viewport: headed ? null : { width: 1280, height: 900 },
      ...resolveSettings(settings).options,
    });
  }

  /** Wires the context-level listeners (write guard, popups, crash
   * detection) that must be re-installed on every fresh context, whether
   * from `launch()` or `relaunch()`. */
  private wireContext(): void {
    this.guardInstalled = this.installWriteGuard();
    this.guardInstalled.catch(() => undefined); // surfaced by whenWriteGuardReady
    const gone = (): void => {
      if (this.closedByUs || this.isDead) return;
      this.isDead = true;
      this.safeHook(() => this.hooks.onCrash(this.activeTabId));
    };
    if (this.attached !== undefined) {
      // Tabs the person opens are theirs; only popups of ours are ours, and
      // those are registered from the opener (wirePage).
      this.owner = new RequestOwner(this.context, (page) => this.tabIdForPage(page), this.tabByTarget);
      for (const page of this.context.pages()) leaveDialogsAlone(page);
      this.context.on('page', leaveDialogsAlone);
      this.context.browser()?.on('disconnected', gone);
      return;
    }
    this.context.on('page', (page) => this.registerPage(page, this.openingTab === undefined, this.openingTab?.id));
    this.context.on('close', gone);
  }

  /**
   * Rebuilds the browser/tab state after `dead` becomes true: launches a
   * fresh persistent context and initial page with the same paths/options,
   * reinstalls the write guard, and re-registers tabs. The engine re-attaches
   * the recorder to the new active page afterwards by reading `activePage()`.
   */
  async relaunch(headed?: boolean, settings?: Settings): Promise<void> {
    // Headed is a property of the browser process, so it can only change by
    // relaunching — which means the new value has to arrive here. It used to
    // be set on the engine and never handed over, so `record start` on an
    // already-open headless session relaunched headless and the human watching
    // saw nothing while the CLI said "recording started".
    assertDisplay(headed ?? this.headed); // before closing the browser that does work
    const previous = this.headed;
    if (headed !== undefined) this.headed = headed;
    if (settings !== undefined) this.settings = settings;
    // The old context may still be alive (e.g. a caller proactively
    // relaunching after a single tab crash without a context close): close it
    // ourselves so its 'close' handler doesn't fire a second, stale crash.
    this.closedByUs = true;
    await this.leave().catch(() => {});
    this.restoreBorrowedProfile();

    this.tabs.clear();
    this.crashedTabs.clear();
    this.emulationClients.clear();
    this.activeTabId = '';
    this.closedByUs = false;
    this.isDead = false;

    this.held.clear();
    const opts: SessionOptions = {
      headed: this.headed,
      dialogs: this.dialogs,
      settings: this.settings,
      ...this.permissions(),
      ...(this.attached !== undefined ? { attach: this.attached } : {}),
    };
    let failure: unknown;
    try {
      this.context = await Session.createContext(this.paths, opts);
    } catch (err) {
      this.isDead = true;
      if (this.headed === previous) throw err;
      // The visible browser does not start: go back to the one that did.
      this.headed = previous;
      this.context = await Session.createContext(this.paths, { ...opts, headed: previous });
      this.isDead = false;
      failure = err;
    }
    this.wireContext();

    const initial = await this.firstPage();
    this.registerPage(initial, false);
    await this.whenWriteGuardReady(initial);
    if (failure !== undefined) throw failure;
  }

  /** Mutates the live session's allowlist/dialog policy in place. */
  applyOptions(opts: Partial<Permissions> & { dialogs?: 'accept' | 'dismiss' }): void {
    if (opts.allowWrite !== undefined) this.allowWrite = opts.allowWrite;
    if (opts.allowUpload !== undefined) this.uploadDirs = [this.paths.uploads, ...opts.allowUpload];
    if (opts.allowHosts !== undefined) this.allowHosts = opts.allowHosts;
    if (opts.allowFiles !== undefined) this.allowFiles = opts.allowFiles;
    if (opts.approveWrites !== undefined) this.approveWrites = opts.approveWrites;
    if (opts.dialogs !== undefined) this.dialogs = opts.dialogs;
  }

  /** What the session may do right now, as a copy: to report it, or to put it back. */
  permissions(): Permissions {
    return {
      allowWrite: [...this.allowWrite],
      allowUpload: this.uploadDirs.slice(1),
      allowFiles: [...this.allowFiles],
      approveWrites: this.approveWrites,
      ...(this.allowHosts === undefined ? {} : { allowHosts: [...this.allowHosts] }),
    };
  }

  private underCeiling(method: string, url: string): boolean {
    return this.policy.allowWrite === undefined || requestAllowed(method, url, this.policy.allowWrite);
  }

  /** Whether a write may leave: the session's list says so and the policy does not object. */
  mayWrite(method: string, url: string): boolean {
    return !this.writesHeld && requestAllowed(method, url, this.allowWrite) && this.underCeiling(method, url);
  }

  /** Whether a page may talk to `url` at all. */
  mayReach(url: string): boolean {
    if (url.startsWith('file:')) return mayOpenFile(url, this.allowFiles, this.policy);
    if (!/^(?:https?|wss?):/i.test(url)) return true;
    return [this.allowHosts, this.policy.allowHosts].every((list) => list === undefined || requestAllowed('GET', url, list));
  }

  /** Changes that need no new browser: a place, an HTTP login (settings.ts
   * says which those are). */
  async applySettings(settings: Settings): Promise<void> {
    this.settings = settings;
    const { options } = resolveSettings(settings);
    if (options.permissions !== undefined) await this.context.grantPermissions(options.permissions);
    if (options.geolocation !== undefined) await this.context.setGeolocation(options.geolocation);
  }

  /** User and password for a site that asks for them before showing any page.
   * Only that origin gets them: any other can answer 401 too. The guard answers
   * for it, as Playwright would intercept requests a second time. */
  private get httpAuth(): HttpAuth | undefined {
    return resolveSettings(this.settings).httpAuth;
  }

  /** The login for `url` as a header, for a request sent outside any page. */
  authHeader(url: string): Record<string, string> {
    const login = this.httpAuth;
    if (login === undefined || !URL.canParse(url) || new URL(url).origin !== login.origin) return {};
    return { authorization: `Basic ${Buffer.from(`${login.username}:${login.password}`).toString('base64')}` };
  }

  /** Sets (or with null, clears) the screen-size emulation on every open tab. */
  async setEmulation(emulation: Emulation | null): Promise<void> {
    this.emulation = emulation;
    await Promise.all(this.allTabs().map((tab) => this.reapplyEmulation(tab.page)));
  }

  /** Puts the session's emulation on `page`. A no-op when there is none and
   * the page never had one. `afterPlaywright`: Playwright has just applied
   * device metrics of its own (a full-page screenshot does), and Chromium
   * ignores an override identical to the one this session already holds, so
   * it is cleared first to make the re-send count. */
  async reapplyEmulation(page: Page, afterPlaywright = false): Promise<void> {
    if (!this.emulation && !this.emulationClients.has(page)) return;
    let client = this.emulationClients.get(page);
    if (!client) {
      client = await page.context().newCDPSession(page);
      this.emulationClients.set(page, client);
    }
    if (afterPlaywright && this.emulation) await client.send('Emulation.clearDeviceMetricsOverride');
    await applyEmulation(client, this.emulation, this.headed);
  }

  browser(): Browser | null {
    return this.context.browser();
  }

  tab(id: string): TabRecord | undefined {
    return this.tabs.get(id);
  }

  allTabs(): TabRecord[] {
    return [...this.tabs.values()];
  }

  activePage(): Page {
    const tab = this.tabs.get(this.activeTabId);
    if (!tab) throw new Error(`no active tab (id ${this.activeTabId})`);
    return tab.page;
  }

  /** True when the active page crashed or the whole context closed
   * unexpectedly since the last call. */
  needsRecovery(): boolean {
    return this.crashedTabs.has(this.activeTabId) || !this.tabs.has(this.activeTabId);
  }

  /** Replaces a crashed active page with a fresh one. Only valid while the
   * context itself is still alive — once the whole session is `dead`, the
   * context is closed and `context.newPage()` would throw; call `relaunch()`
   * instead. */
  async recover(): Promise<Page> {
    if (this.isDead) throw new Error('session is dead; call relaunch() instead of recover()');
    const crashed = this.tabs.get(this.activeTabId)?.page;
    this.crashedTabs.delete(this.activeTabId);
    const tab = await this.openTab(this.activeTabId || undefined);
    // A renderer that is gone may never confirm that it closed.
    if (crashed) await within(2000, crashed.close(), () => new Error('not closed')).catch(() => undefined);
    return tab.page;
  }

  /** Opens a blank tab and makes it the active one, under `id` when given. */
  async openTab(id?: string): Promise<TabRecord> {
    this.openingTab = { ...(id === undefined ? {} : { id }) };
    try {
      const page = await this.context.newPage(); // registered by the `page` listener
      if (this.tabIdForPage(page) === undefined) this.registerPage(page, false, id); // there is none in the person's browser
      await this.whenWriteGuardReady(page);
      return this.tabs.get(this.activeTabId)!;
    } finally {
      this.openingTab = undefined;
    }
  }

  /** Learns how a person answered a dialog that was left to them. */
  private async watchAnswer(page: Page, tabId: string, seen: SeenDialog): Promise<void> {
    try {
      const client = await page.context().newCDPSession(page);
      client.once('Page.javascriptDialogClosed', (e) => {
        if (e.result) seen.handled = 'accepted';
        if (seen.kind === 'prompt' && e.result) seen.text = e.userInput;
        this.seenDialogs.push(seen);
        this.safeHook(() => this.hooks.onDialog(tabId, seen));
        void client.detach().catch(() => undefined);
      });
      await client.send('Page.enable');
    } catch (err) {
      console.error('rastro: could not follow a dialog', err);
    }
  }

  tabIdForPage(page: Page): string | undefined {
    for (const tab of this.tabs.values()) {
      if (tab.page === page) return tab.id;
    }
    return undefined;
  }

  /** Ends the browser, by force when it does not go by itself: a page in a
   * loop must not keep a closed session's browser alive. */
  async close(): Promise<void> {
    this.closedByUs = true;
    try {
      await this.leave();
    } finally {
      this.restoreBorrowedProfile();
      removeProfileCopy(this.paths);
    }
  }

  /** What to say of a copied profile, right after launching it. Its cookies are
   * encrypted, so having them is not yet being able to read them. */
  async describeCopy(): Promise<string> {
    const notes = copyNotes(this.paths);
    if (notes === undefined) return '';
    const readable = Math.min((await this.context.cookies()).filter((c) => c.expires > 0).length, notes.cookies);
    const logins = readable < notes.cookies ? `only ${String(readable)} of its ${String(notes.cookies)} saved cookies can be read here: some logins are missing` : `${String(readable)} saved cookies`;
    const stores = notes.unsettled > 0 ? ` · ${String(notes.unsettled)} site stores kept changing while copied and may be incomplete` : '';
    // The browser saves cookies every half minute, and only the disk is read.
    return `${logins} (not those of the last half minute), no extensions${stores}`;
  }

  /** Closes the browser, by force when it does not go by itself; in the
   * person's own, only our tabs, and we hang up. */
  private async leave(): Promise<void> {
    if (this.attached !== undefined) {
      const mine = this.allTabs().map((t) => t.page).filter((p) => !this.adopted.has(p));
      const gone = Promise.all(mine.map((page) => page.close().catch(() => undefined)));
      await within(CLOSE_MS, gone, () => new Error('no answer')).catch(() => undefined);
      await this.context.browser()?.close();
      return;
    }
    const pid = await within(1000, this.browserPid(), () => new Error('no answer')).catch(() => undefined);
    await within(CLOSE_MS, this.context.close(), () => new Error('no answer')).catch(() => {
      if (pid !== undefined) process.kill(pid, 'SIGKILL');
    });
  }

  /** The person's own tabs, by the name `tabs --select` takes. */
  theirTabs(): TabRecord[] {
    if (this.attached === undefined) return [];
    return this.context.pages().filter((p) => this.tabIdForPage(p) === undefined).map((page, i) => ({ id: `p${String(i + 1)}`, page }));
  }

  isAdopted(page: Page): boolean {
    return this.adopted.has(page);
  }

  /** Takes over a tab the person hands to the session; from here on it is
   * guarded like the others. It is still theirs when the session closes. */
  async adopt(page: Page): Promise<TabRecord> {
    this.adopted.add(page);
    page.removeAllListeners('dialog');
    const tab = this.registerPage(page, false);
    this.owner?.forget();
    await guardLoadedPage(page);
    await this.whenWriteGuardReady(page);
    return tab;
  }

  private async browserPid(): Promise<number | undefined> {
    const client = await this.context.browser()?.newBrowserCDPSession();
    if (!client) return undefined;
    const { processInfo } = (await client.send('SystemInfo.getProcessInfo')) as { processInfo: { type: string; id: number }[] };
    return processInfo.find((p) => p.type === 'browser')?.id;
  }

  /** Gives a borrowed profile its user's saved tabs back once the browser
   * has exited and written its own. Never throws: a failed restore leaves the
   * backup in place, and the next launch restores it before anything else. */
  private restoreBorrowedProfile(): void {
    try {
      const borrowed = loadBinding(this.paths);
      if (borrowed !== null && !borrowed.copy) restoreSavedSession(borrowed, this.paths.profileSessionsBackup);
    } catch {
      // Kept for the next launch; see backupSavedSession.
    }
  }

  private allocateTabId(): string {
    this.nextTabSeq += 1;
    return `t${this.nextTabSeq}`;
  }

  /** Runs a hook callback without letting it escape into whatever
   * EventEmitter (Playwright's `page`/`dialog`/`download`/`close`) invoked
   * us — a throwing hook must not be able to crash the browser session or
   * leave a `page`/`context` listener half-run (R1). */
  private safeHook(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      console.error('rastro: session hook threw', err);
    }
  }

  private registerPage(page: Page, isPopup: boolean, reuse?: string): TabRecord {
    const id = reuse ?? this.allocateTabId();
    const tab: TabRecord = { id, page };
    this.tabs.set(id, tab);
    if (!isPopup) this.activeTabId = id;

    this.writeGuardReady.set(page, this.wirePage(page, id));
    this.safeHook(() => this.hooks.onPageCreated(tab));

    // Recorded immediately (not after the popup's own load settles) so it
    // lands inside the opening action's attribution window; the URL is
    // best-effort and may still be about:blank at this instant.
    if (isPopup) {
      // The tab in use is almost always the opener; the browser's own answer
      // corrects it, and is null for a `noopener` link.
      tab.openerId = this.activeTabId;
      void page.opener().then((opener) => {
        const openerId = opener === null ? undefined : this.tabIdForPage(opener);
        if (openerId !== undefined) tab.openerId = openerId;
      }).catch(() => undefined);
      this.safeHook(() => this.hooks.onTabOpen(id, page.url()));
    }

    return tab;
  }

  /**
   * Resolves once `page`'s per-page write guard (the redirect-blocking CDP
   * Fetch session, S6) has finished attaching. `launch()`/`relaunch()` await
   * this for the initial page so a caller that navigates immediately after
   * (every real caller does — `open()` is exactly that) can't race the CDP
   * handshake and slip a request past the guard. Best-effort for a page this
   * session never registered.
   */
  private async whenWriteGuardReady(page: Page): Promise<void> {
    await this.guardInstalled; // throws: a session without its guard must not open
    await this.writeGuardReady.get(page);
  }

  private guardInstalled: Promise<void> = Promise.resolve();
  private sockets: WebSocketGuard | undefined;
  private workers: WorkerGuard | undefined;
  /** Main-frame (target) id → tab id, to credit a write to its tab. */
  private readonly tabByTarget = new Map<string, string>();

  private wirePage(page: Page, id: string): Promise<void> {
    if (this.owner !== undefined) {
      this.owner.track(page);
      page.on('popup', (popup) => {
        if (this.tabIdForPage(popup) === undefined) this.registerPage(popup, true);
      });
    }
    page.on('crash', () => {
      // Only this page is gone: the browser, its other tabs and the session
      // cookies are still there, so `recover()` is enough.
      this.crashedTabs.add(id);
      this.safeHook(() => this.hooks.onCrash(id));
    });

    page.on('close', () => {
      this.writeGuardReady.delete(page);
      this.emulationClients.delete(page);
      const tab = this.tabs.get(id);
      if (tab?.page !== page) return;
      this.tabs.delete(id);
      if (this.crashedTabs.has(id)) return;
      this.safeHook(() => this.hooks.onTabClose(id));
      if (this.activeTabId !== id || this.closedByUs || this.isDead) return;
      // A login popup closes itself when it is done: go back to who opened it.
      const next = (tab.openerId === undefined ? undefined : this.tabs.get(tab.openerId)) ?? this.allTabs().at(-1);
      if (next === undefined) return;
      this.activeTabId = next.id;
      this.safeHook(() => this.hooks.onTabFallback(id, next.id));
    });

    page.on('dialog', (dialog) => {
      const kind = dialog.type();
      if (this.personAnswers) {
        void this.watchAnswer(page, id, { kind, message: dialog.message(), handled: 'dismissed', ...(kind === 'prompt' ? { defaultText: dialog.defaultValue() } : {}) });
        return;
      }
      // An alert asks nothing: closing it is all there is to do. In a flood,
      // dismissing «leave this page?» would undo a navigation it asked for.
      const nothingToAsk = kind === 'alert' || (kind === 'beforeunload' && this.refuse !== undefined);
      const answer: DialogAnswer = nothingToAsk ? { action: 'accept' } : (this.dialogAnswer ?? { action: this.dialogs });
      const accept = answer.action === 'accept';
      const seen: SeenDialog = { kind, message: dialog.message(), handled: accept ? 'accepted' : 'dismissed' };
      if (kind === 'prompt') {
        seen.defaultText = dialog.defaultValue();
        if (accept) seen.text = answer.text ?? seen.defaultText;
      }
      this.seenDialogs.push(seen);
      void (accept ? dialog.accept(seen.text) : dialog.dismiss())
        .then(() => {
          this.safeHook(() => this.hooks.onDialog(id, seen));
        })
        .catch((err: unknown) => {
          // The page/context can close between the dialog firing and us
          // accepting/dismissing it; that leaves nothing to record, but must
          // never surface as an unhandled rejection (R1).
          console.error('rastro: dialog handling failed', err);
        });
    });

    page.on('download', (download) => {
      this.downloadsStarted += 1;
      const key = this.downloadsStarted;
      const suggested = download.suggestedFilename();
      this.safeHook(() => this.hooks.onDownloadStart(id, key, suggested, download.url()));
      void (async () => {
        const dest = reserveFile(this.downloadsPath, suggested);
        const filename = basename(dest);
        try {
          await download.saveAs(dest);
        } catch (err) {
          rmSync(dest, { force: true });
          const why = (await download.failure().catch(() => null)) ?? (err instanceof Error ? err.message.split('\n')[0]! : String(err));
          this.safeHook(() => this.hooks.onDownload(id, key, { filename, path: dest, failure: why }));
          return;
        }
        try {
          chmodSync(dest, 0o600);
        } catch {
          // best effort only: saveAs already succeeded, permissions are cosmetic.
        }
        // saveAs copies out of Playwright's own artifact, which stays on disk at
        // the default 0644 — a second, world-readable copy of whatever was
        // downloaded. Drop it so only the 0600 file above survives.
        try {
          await download.delete();
        } catch {
          // best effort only: the 0600 copy is already in place.
        }
        const file: { filename: string; path: string; size?: number } = { filename, path: dest };
        try {
          file.size = statSync(dest).size;
        } catch {
          // best effort only; the download event still fires without a size.
        }
        this.safeHook(() => this.hooks.onDownload(id, key, file));
      })().catch((err: unknown) => {
        console.error('rastro: download handling failed', err);
      });
    });

    // No `page.on('popup', ...)` listener: the context-level `page` event
    // registered in `launch()`/`relaunch()` already fires for every new
    // page, including popups, and adding both would register each popup as
    // two tabs.

    const noted = this.noteTarget(page, id).catch((err: unknown) => {
      console.error('rastro: could not read the target id of a page', err);
    });
    // Before the first navigation, like the guard: a phone-sized session's
    // new tab must not load its first page at desktop size.
    const emulated = this.reapplyEmulation(page).catch((err: unknown) => {
      console.error('rastro: viewport emulation failed to attach', err);
    });
    return Promise.all([noted, emulated]).then(() => {});
  }

  private async noteTarget(page: Page, id: string): Promise<void> {
    const client = await page.context().newCDPSession(page);
    const { targetInfo } = (await client.send('Target.getTargetInfo')) as { targetInfo: { targetId: string } };
    this.tabByTarget.set(targetInfo.targetId, id);
    await this.guardInstalled.catch(() => undefined); // it makes the socket guard
    if (this.sockets === undefined) return;
    if (this.attached !== undefined) await guardWebSockets(page, this.sockets);
    await guardBlobWorkers(client, this.sockets);
    // A frame from another site runs in its own process, workers included.
    const sockets = this.sockets;
    const seen = new WeakSet<object>();
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame() || seen.has(frame)) return;
      void (async () => {
        const own = await page.context().newCDPSession(frame);
        seen.add(frame);
        await guardBlobWorkers(own, sockets);
      })().catch(() => undefined); // same process as the page: its session covers it
    });
  }

  /**
   * Blocks unsafe methods to hosts outside the allowlist.
   *
   * One Fetch session on the *browser*, not on a page and not through
   * `context.route`. Chromium pauses here every request of every target:
   * cross-site iframes, a popup's first script, workers, shared and service
   * workers, and the beacons a page fires while it unloads or its tab closes,
   * which `route` never sees (Playwright continues any paused request without
   * a networkId). Each redirect hop comes back too, with the method the
   * browser will really use, so a 302 after a login goes on as the GET it is
   * and a 307 to another host is judged as the write it is.
   *
   * Not requests, so not seen here: WebSocket messages (websocket-guard.ts),
   * WebRTC (switched off in `createContext`) and WebTransport (removed there too).
   */
  private async installWriteGuard(): Promise<void> {
    const browser = this.context.browser();
    if (browser === null) throw new RastroError('cannot install the write guard: no browser handle');
    const client = await browser.newBrowserCDPSession();
    client.on('Fetch.requestPaused', (event) => {
      void this.guardRequest(client, event as CdpFetchRequestPaused).catch(() => {
        // The request died with its page before we answered: nothing was sent.
      });
    });
    const answered = new Set<string>();
    client.on('Fetch.authRequired', (event) => {
      const { requestId, authChallenge } = event as { requestId: string; authChallenge: { source?: string; origin: string } };
      const proxy = loadProxy(this.paths);
      const site = this.httpAuth;
      const login =
        authChallenge.source === 'Proxy' ? (proxy?.username === undefined ? undefined : { username: proxy.username, password: proxy.password ?? '' })
        : site?.origin === authChallenge.origin ? { username: site.username, password: site.password }
        : undefined;
      // Once each: asked again for the same request, the login was wrong.
      const go = login !== undefined && !answered.has(requestId);
      answered.add(requestId);
      const authChallengeResponse = go ? { response: 'ProvideCredentials' as const, ...login } : { response: login === undefined ? ('Default' as const) : ('CancelAuth' as const) };
      void client.send('Fetch.continueWithAuth', { requestId, authChallengeResponse }).catch(() => undefined);
    });
    const sockets: WebSocketGuard = {
      maySend: (url) => this.mayWrite('GET', url) || this.mayWrite('POST', url),
      mayConnect: (url) => this.mayReach(url),
      onBlocked: (url, message) => {
        const host = URL.canParse(url) ? new URL(url).hostname : '';
        if (message === undefined) this.safeHook(() => this.hooks.onBlockedRequest?.(this.activeTabId, 'WEBSOCKET', url));
        else this.safeHook(() => this.hooks.onBlockedWrite(this.activeTabId, 'WEBSOCKET', url, host, message));
      },
      onWorkerSent: (url, message) => this.safeHook(() => this.hooks.onWorkerSocketSent?.(this.activeTabId, url, message)),
    };
    this.sockets = sockets;
    // In the person's browser only our tabs are routed (wirePage).
    if (this.attached === undefined) await guardWebSockets(this.context, sockets);
    this.workers = new WorkerGuard(await browser.newBrowserCDPSession(), sockets);
    await this.workers.watch((url) => this.owner?.visited(url) ?? true);
    await client.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }], handleAuthRequests: true });
    // Workers already running (an extension's starts with the browser) keep the
    // unguarded loader they were born with: stop them, the next event starts
    // them again behind the guard.
    const page = this.context.pages()[0] ?? (await this.context.newPage());
    // In the person's browser too: a site's worker is made to be stopped at
    // any time, and one left running would write unseen for our tab.
    const local = await this.context.newCDPSession(page);
    await local.send('ServiceWorker.enable');
    await local.send('ServiceWorker.stopAllWorkers');
    await local.detach();
  }

  /** Approved form posts on their way, by address: the navigation that
   * `replayable` starts is a GET until the guard gives it its body back. */
  private readonly replays = new Map<string, { id: string; method: string; headers: Record<string, string>; postData: string }>();

  /** How to send a cancelled form post later, exactly as captured. Undefined
   * for one with a file in it, whose bytes the browser does not hand over. */
  private replayable(event: CdpFetchRequestPaused): ((id: () => string) => Promise<number | undefined>) | undefined {
    const { request, frameId } = event;
    const parts = request.postDataEntries ?? [];
    if (request.hasPostData && (parts.length === 0 || parts.some((p) => p.bytes === undefined))) return undefined;
    const tabId = frameId === undefined ? undefined : this.tabByTarget.get(frameId);
    const page = tabId === undefined ? undefined : this.tab(tabId)?.page;
    if (page === undefined) return undefined; // inside a frame: nothing to navigate from outside
    const from = page.url();
    return async (id) => {
      if (page.isClosed() || page.url() !== from) throw new Error('page gone');
      const postData = Buffer.concat(parts.map((p) => Buffer.from(p.bytes ?? '', 'base64'))).toString('base64');
      // The guard sees addresses without their fragment.
      const url = request.url.replace(/#.*$/, '');
      this.replays.set(url, { id: id(), method: request.method, headers: request.headers, postData });
      try {
        return (await page.goto(url, { waitUntil: 'commit' }))?.status();
      } catch {
        // Sent already, or not: the entry is taken when the request leaves.
        if (this.replays.has(url)) throw new Error('page gone');
        return undefined;
      } finally {
        this.replays.delete(url);
      }
    };
  }

  private async guardRequest(client: CDPSession, event: CdpFetchRequestPaused): Promise<void> {
    const { requestId, request } = event;
    const resourceType = event.resourceType.toLowerCase();
    let tabId = (event.frameId === undefined ? undefined : this.tabByTarget.get(event.frameId)) ?? this.activeTabId;
    if (this.owner !== undefined) {
      // The person's own browsing passes untouched and unrecorded. Only a
      // write, or a worker that could write, is worth finding out whose it is.
      const mine = isWriteMethod(request.method)
        ? await this.owner.tabFor(event, this.activeTabId)
        : (this.owner.known(event) ?? (isWorkerScript(event) && this.owner.visited(request.url) ? this.activeTabId : null));
      if (mine === null) {
        await client.send('Fetch.continueRequest', { requestId });
        return;
      }
      tabId = mine;
    }
    const seen = (): void => this.safeHook(() => this.hooks.onRequestSeen?.(tabId, request.method, request.url, resourceType, event.networkId));

    const host = URL.canParse(request.url) ? new URL(request.url).hostname : '';
    if (!this.mayReach(request.url)) {
      this.safeHook(() => this.hooks.onBlockedRequest?.(tabId, request.method, request.url));
      await client.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
      return;
    }
    const replay = resourceType === 'document' ? this.replays.get(request.url) : undefined;
    if (replay !== undefined) {
      this.replays.delete(request.url);
      this.safeHook(() => this.hooks.onWriteSent?.(tabId, replay.method, request.url, resourceType, event.networkId, replay.id));
      seen();
      await client.send('Fetch.continueRequest', { requestId, method: replay.method, postData: replay.postData, headers: headerList({ ...request.headers, ...replay.headers }) });
      return;
    }
    if (!isWriteMethod(request.method)) {
      const mainFrame = event.frameId !== undefined && this.tabByTarget.has(event.frameId);
      const refused = this.refuse?.({ url: request.url, method: request.method, resourceType, mainFrame });
      if (refused !== undefined) {
        if (refused === 'blocked') this.safeHook(() => this.hooks.onBlockedWrite(tabId, request.method, request.url, host));
        await client.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
        return;
      }
      seen();
      if (isWorkerScript(event)) await this.workers?.attach(event.networkId!);
      await client.send('Fetch.continueRequest', { requestId });
      return;
    }

    const body = postDataOf(request);
    if (!this.mayWrite(request.method, request.url)) {
      const contentType = Object.entries(request.headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
      // Approving one write is a way past the session's list, never past the
      // policy's: a write beyond that one is blocked like any other.
      const navigation = resourceType === 'document' ? this.replayable(event) : undefined;
      if (this.approveWrites && !this.writesHeld && !this.held.full && this.underCeiling(request.method, request.url) && (resourceType !== 'document' || navigation !== undefined)) {
        const write = this.held.add(
          { tabId, method: request.method, url: request.url, host, body, contentType, ...(navigation === undefined && event.networkId !== undefined ? { networkId: event.networkId } : {}) },
          async (go) => {
            if (navigation !== undefined) return go ? navigation(() => write.id) : undefined;
            if (go) {
              seen();
              await client.send('Fetch.continueRequest', { requestId });
              if (body !== undefined) this.safeHook(() => this.hooks.onWriteBody?.(request.method, request.url, body));
              this.safeHook(() => this.hooks.onWriteSent?.(tabId, request.method, request.url, resourceType, event.networkId, write.id));
            } else await client.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
            return undefined;
          },
        );
        this.safeHook(() => this.hooks.onHeldWrite?.(write));
        // `Aborted` leaves the page where it was; any other reason would put
        // an error page in its place.
        if (navigation !== undefined) await client.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' });
        return;
      }
      this.safeHook(() => this.hooks.onBlockedWrite(tabId, request.method, request.url, host, body, contentType));
      await client.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
      return;
    }
    if (body !== undefined) this.safeHook(() => this.hooks.onWriteBody?.(request.method, request.url, body));
    seen();
    // Noted before it leaves: a write nobody knows about is worse than one
    // noted and lost with its page.
    this.safeHook(() => this.hooks.onWriteSent?.(tabId, request.method, request.url, resourceType, event.networkId));
    await client.send('Fetch.continueRequest', { requestId });
  }
}

/** A page loaded before the guard keeps fetching around it until something
 * makes the browser build its loaders again; switching interception on and off
 * in each of its targets does, without touching the page. */
async function guardLoadedPage(page: Page): Promise<void> {
  for (const frame of page.frames()) {
    // Throws for a frame that shares its parent's target, which covers it.
    const client = await page.context().newCDPSession(frame === page.mainFrame() ? page : frame).catch(() => undefined);
    if (client === undefined) continue;
    await client.send('Fetch.enable', { patterns: [] });
    await client.send('Fetch.disable');
    await client.detach();
  }
}

/** The main script of a worker: the browser asks for it itself, so it lacks the
 * User-Agent every request of a page carries, and its id is the worker's. */
function isWorkerScript(event: CdpFetchRequestPaused): boolean {
  return event.resourceType === 'Other' && event.networkId !== undefined && !Object.keys(event.request.headers).some((n) => n.toLowerCase() === 'user-agent');
}

function headerList(headers: Record<string, string>): { name: string; value: string }[] {
  return Object.entries(headers).map(([name, value]) => ({ name, value }));
}

function postDataOf(request: CdpFetchRequest): string | undefined {
  if (request.postData !== undefined) return request.postData;
  const parts = request.postDataEntries?.map((e) => e.bytes ?? '').filter(Boolean);
  return parts?.length ? parts.map((b) => Buffer.from(b, 'base64').toString('utf8')).join('') : undefined;
}

// --- Minimal shape of the CDP Fetch payload this module reads; see the note
// atop recorder.ts's own CDP interfaces for why these are hand-written rather
// than imported from playwright-core's unexported protocol module.

interface CdpFetchRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  postData?: string;
  hasPostData?: boolean;
  postDataEntries?: { bytes?: string }[];
}

interface CdpFetchRequestPaused {
  requestId: string;
  /** The Network domain's id for the same request. */
  networkId?: string;
  frameId?: string;
  resourceType: string;
  request: CdpFetchRequest;
}
