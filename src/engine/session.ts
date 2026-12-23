// Browser/context/page lifecycle: tabs registry, dialog policy, downloads,
// popups, crash detection with lazy relaunch, and the write guard.

import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright-core';
import type { SessionPaths } from '../core/paths.ts';
import { assertProfileFree, backupSavedSession, loadBinding, restoreSavedSession, type ProfileBinding } from '../core/profiles.ts';
import { hostAllowed } from '../core/target.ts';
import { RastroError } from '../core/types.ts';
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
  dialogs?: 'accept' | 'dismiss';
}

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
  onCrash(tabId: string): void;
  /**
   * Best-effort sighting of every context-wide request as Playwright's own
   * router sees it: synchronous and active from the moment the context
   * exists, so (unlike a per-page CDP session, which attaches lazily and can
   * miss a popup's opening requests, R5) it never misses a popup's earliest
   * traffic. Optional: callers that don't need it aren't forced to wire it.
   */
  onRequestSeen?(tabId: string, method: string, url: string, resourceType: string): void;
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
   * never fired.
   */
  onWriteSent?(tabId: string, method: string, url: string, resourceType: string): void;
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

export { hostAllowed };

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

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
export function browserEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env = Object.fromEntries(Object.entries(base).filter((e): e is [string, string] => e[1] !== undefined));
  if (base.RASTRO_KEEP_GPU_ENV === '1') return env;
  const list = (dir: string): string[] => {
    try {
      return readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
  };
  const egl = list(EGL_VENDOR_DIR);
  if (egl.some((f) => f.includes('nvidia')) && env.__EGL_VENDOR_LIBRARY_FILENAMES === undefined) {
    const others = egl.filter((f) => !f.includes('nvidia')).map((f) => join(EGL_VENDOR_DIR, f));
    if (others.length) env.__EGL_VENDOR_LIBRARY_FILENAMES = others.join(':');
    env.__GLX_VENDOR_LIBRARY_NAME ??= 'mesa';
  }
  const icds = list(VULKAN_ICD_DIR);
  if (icds.some((f) => f.includes('nvidia')) && env.VK_ICD_FILENAMES === undefined && env.VK_DRIVER_FILES === undefined) {
    const others = icds.filter((f) => !f.includes('nvidia')).map((f) => join(VULKAN_ICD_DIR, f));
    if (others.length) env.VK_ICD_FILENAMES = others.join(':');
  }
  env.CUDA_VISIBLE_DEVICES ??= '';
  return env;
}

export class Session {
  context: BrowserContext;
  readonly downloadsPath: string;
  allowWrite: string[];
  /** Session uploads dir plus any `allowUpload` dirs from the latest options. */
  uploadDirs: string[];
  dialogs: 'accept' | 'dismiss';
  activeTabId = '';
  /** No write leaves, whatever the allowlist says: the caller of the run in progress is gone. */
  writesHeld = false;
  /** Overrides `dialogs` for the action in progress. */
  dialogAnswer: DialogAnswer | undefined;
  /** Every dialog and download of the session, oldest first: an action compares
   * lengths to know whether it caused one. */
  readonly seenDialogs: SeenDialog[] = [];
  downloadsStarted = 0;
  /** Set by a flood: why a GET must not be sent, or undefined. */
  denyGet?: (url: string) => string | undefined;
  /** A person is at the window (`record start`): they answer the dialogs. */
  personAnswers = false;
  private geolocation: { latitude: number; longitude: number } | undefined;
  private httpAuth: { username: string; password: string; origin: string } | undefined;
  /** Screen-size emulation every tab gets, new ones and relaunches included. */
  emulation: Emulation | null = null;

  private readonly emulationClients = new Map<Page, CDPSession>();
  private readonly tabs = new Map<string, TabRecord>();
  private readonly crashedTabs = new Set<string>();
  private readonly writeGuardReady = new Map<Page, Promise<void>>();
  private readonly hooks: SessionHooks;
  private readonly paths: SessionPaths;
  private headed: boolean;
  private nextTabSeq = 0;
  private closedByUs = false;
  private recovery: string | undefined;
  private isDead = false;

  private constructor(context: BrowserContext, paths: SessionPaths, opts: SessionOptions, hooks: SessionHooks) {
    this.hooks = hooks;
    this.context = context;
    this.paths = paths;
    this.downloadsPath = paths.downloads;
    this.allowWrite = opts.allowWrite ?? [];
    this.uploadDirs = [paths.uploads, ...(opts.allowUpload ?? [])];
    // Nobody was asked, so the answer that changes nothing: «Delete the
    // account?» accepted by default did delete it.
    this.dialogs = opts.dialogs ?? 'dismiss';
    this.headed = opts.headed ?? false;
  }

  /** True after an unexpected context or browser close (not our own
   * `close()`), or after a page crash. Call `relaunch()` to recover. */
  get dead(): boolean {
    return this.isDead;
  }

  static async launch(paths: SessionPaths, opts: SessionOptions, hooks: SessionHooks): Promise<Session> {
    const context = await Session.createContext(paths, opts);
    const session = new Session(context, paths, opts, hooks);
    session.wireContext();

    const initial = context.pages()[0] ?? (await context.newPage());
    session.registerPage(initial, false);
    await session.whenWriteGuardReady(initial);
    return session;
  }

  /**
   * Points the profile's omnibox at DuckDuckGo.
   *
   * Chromium's built-in default is Google, and Google refuses automated
   * browsers: anything typed in the address bar that is not already a URL
   * becomes a Google search and lands on a reCAPTCHA that will not validate no
   * matter who clicks it — not even a human driving a recording. DuckDuckGo
   * serves the same browser without complaint.
   *
   * Written before launch, because Chromium rewrites Preferences on exit and
   * would drop an edit made while it is running. A profile that has no
   * Preferences yet gets this on its second launch, which is soon enough: the
   * first one has no omnibox history to search from either.
   */
  private static seedSearchEngine(profile: string): void {
    const file = join(profile, 'Default', 'Preferences');
    if (!existsSync(file)) return;
    try {
      const prefs = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      if (prefs.default_search_provider_data !== undefined) return;
      prefs.default_search_provider_data = {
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
      writeFileSync(file, JSON.stringify(prefs), { mode: 0o600 });
    } catch {
      // A corrupt or unreadable Preferences file is Chromium's to rebuild;
      // the search engine is a convenience, never a reason not to launch.
    }
  }

  private static async createContext(paths: SessionPaths, opts: SessionOptions): Promise<BrowserContext> {
    const borrowed = loadBinding(paths);
    if (borrowed === null) {
      Session.seedSearchEngine(paths.profile);
    } else {
      if (!existsSync(borrowed.executable)) {
        throw new RastroError(`${borrowed.label} is no longer installed at ${borrowed.executable}`, `bind the profile again: rastro profile use ${borrowed.browser}:${borrowed.profileDirectory}`);
      }
      // Checked on every launch, relaunches included: the user may have
      // reopened their browser while this session sat dead.
      assertProfileFree(borrowed);
      backupSavedSession(borrowed, paths.profileSessionsBackup);
    }
    const headed = opts.headed ?? false;
    const args = [
      '--disable-gpu',
      ...(headed && process.env.WAYLAND_DISPLAY ? ['--ozone-platform=wayland'] : []),
      // Only a hint: a tiling compositor sizes the window itself.
      ...(headed ? ['--window-size=1280,900'] : []),
      ...(borrowed === null ? [] : [`--profile-directory=${borrowed.profileDirectory}`]),
      ...extensionArgs(),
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
      return await Session.launchContext(paths, borrowed, headed, args, keyringArgs);
    } catch (err) {
      if (borrowed !== null) restoreSavedSession(borrowed, paths.profileSessionsBackup);
      throw err;
    }
  }

  private static launchContext(
    paths: SessionPaths,
    borrowed: ProfileBinding | null,
    headed: boolean,
    args: string[],
    keyringArgs: string[],
  ): Promise<BrowserContext> {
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
      // escape away from a profile holding live logins. Keep the sandbox.
      chromiumSandbox: true,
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
    });
  }

  /** Wires the context-level listeners (write guard, popups, crash
   * detection) that must be re-installed on every fresh context, whether
   * from `launch()` or `relaunch()`. */
  private wireContext(): void {
    this.guardInstalled = this.installWriteGuard();
    this.guardInstalled.catch(() => undefined); // surfaced by whenWriteGuardReady
    this.context.on('page', (page) => this.registerPage(page, true));
    this.context.on('close', () => {
      if (this.closedByUs) return;
      this.isDead = true;
      this.safeHook(() => this.hooks.onCrash(this.activeTabId));
    });
  }

  /**
   * Rebuilds the browser/tab state after `dead` becomes true: launches a
   * fresh persistent context and initial page with the same paths/options,
   * reinstalls the write guard, and re-registers tabs. The engine re-attaches
   * the recorder to the new active page afterwards by reading `activePage()`.
   */
  async relaunch(headed?: boolean): Promise<void> {
    // Headed is a property of the browser process, so it can only change by
    // relaunching — which means the new value has to arrive here. It used to
    // be set on the engine and never handed over, so `record start` on an
    // already-open headless session relaunched headless and the human watching
    // saw nothing while the CLI said "recording started".
    if (headed !== undefined) this.headed = headed;
    // The old context may still be alive (e.g. a caller proactively
    // relaunching after a single tab crash without a context close): close it
    // ourselves so its 'close' handler doesn't fire a second, stale crash.
    this.closedByUs = true;
    await this.context.close().catch(() => {});
    this.restoreBorrowedProfile();

    this.tabs.clear();
    this.crashedTabs.clear();
    this.emulationClients.clear();
    this.activeTabId = '';
    this.closedByUs = false;
    this.isDead = false;

    const opts: SessionOptions = { headed: this.headed, allowWrite: this.allowWrite, dialogs: this.dialogs };
    this.context = await Session.createContext(this.paths, opts);
    this.wireContext();
    await this.applyAccess();

    const initial = this.context.pages()[0] ?? (await this.context.newPage());
    this.registerPage(initial, false);
    await this.whenWriteGuardReady(initial);
  }

  /** Mutates the live session's allowlist/dialog policy in place. */
  applyOptions(opts: { allowWrite?: string[]; allowUpload?: string[]; dialogs?: 'accept' | 'dismiss' }): void {
    if (opts.allowWrite !== undefined) this.allowWrite = opts.allowWrite;
    if (opts.allowUpload !== undefined) this.uploadDirs = [this.paths.uploads, ...opts.allowUpload];
    if (opts.dialogs !== undefined) this.dialogs = opts.dialogs;
  }

  /** Where the browser says it is, for the pages that ask. */
  async setGeolocation(geolocation: { latitude: number; longitude: number }): Promise<void> {
    this.geolocation = geolocation;
    await this.applyAccess();
  }

  /** User and password for a site that asks for them before showing any page.
   * Only that origin gets them: any other can answer 401 too. */
  async setHttpAuth(httpAuth: { username: string; password: string; origin: string }): Promise<void> {
    this.httpAuth = httpAuth;
    await this.applyAccess();
  }

  private async applyAccess(): Promise<void> {
    if (this.geolocation !== undefined) {
      await this.context.grantPermissions(['geolocation']);
      await this.context.setGeolocation(this.geolocation);
    }
    // Deprecated for tests, which can start another context; a session cannot.
    if (this.httpAuth !== undefined) await this.context.setHTTPCredentials(this.httpAuth);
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

  /** Replaces a crashed active page with a fresh one, recording that the
   * next action summary should mention the recovery. Only valid while the
   * context itself is still alive — once the whole session is `dead`, the
   * context is closed and `context.newPage()` would throw; call `relaunch()`
   * instead. */
  async recover(): Promise<Page> {
    if (this.isDead) throw new Error('session is dead; call relaunch() instead of recover()');
    const crashed = this.crashedTabs.delete(this.activeTabId);
    const page = await this.context.newPage();
    const id = this.activeTabId || this.allocateTabId();
    this.activeTabId = id;
    this.tabs.set(id, { id, page });
    this.writeGuardReady.set(page, this.wirePage(page, id));
    this.safeHook(() => this.hooks.onPageCreated({ id, page }));
    await this.whenWriteGuardReady(page);
    this.recovery = crashed ? 'recovered: page crashed' : 'the last tab was closed: this is a new blank one';
    return page;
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

  /** Reads and clears why the active page had to be replaced, if it was. */
  consumeRecovered(): string | undefined {
    const value = this.recovery;
    this.recovery = undefined;
    return value;
  }

  tabIdForPage(page: Page): string | undefined {
    for (const tab of this.tabs.values()) {
      if (tab.page === page) return tab.id;
    }
    return undefined;
  }

  async close(): Promise<void> {
    this.closedByUs = true;
    try {
      await this.context.close();
    } finally {
      this.restoreBorrowedProfile();
    }
  }

  /** Gives a borrowed profile its user's saved tabs back once the browser
   * has exited and written its own. Never throws: a failed restore leaves the
   * backup in place, and the next launch restores it before anything else. */
  private restoreBorrowedProfile(): void {
    try {
      const borrowed = loadBinding(this.paths);
      if (borrowed !== null) restoreSavedSession(borrowed, this.paths.profileSessionsBackup);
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

  private registerPage(page: Page, isPopup: boolean): TabRecord {
    const id = this.allocateTabId();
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
  /** Main-frame (target) id → tab id, to credit a write to its tab. */
  private readonly tabByTarget = new Map<string, string>();

  private wirePage(page: Page, id: string): Promise<void> {
    page.on('crash', () => {
      this.crashedTabs.add(id);
      this.isDead = true;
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
      // An alert asks nothing: closing it is all there is to do.
      const answer: DialogAnswer = kind === 'alert' ? { action: 'accept' } : (this.dialogAnswer ?? { action: this.dialogs });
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
    await client.detach();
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
   * Not requests, so not seen here: WebSocket messages and WebRTC.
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
    await client.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    // Workers already running (an extension's starts with the browser) keep the
    // unguarded loader they were born with: stop them, the next event starts
    // them again behind the guard.
    const page = this.context.pages()[0] ?? (await this.context.newPage());
    const local = await this.context.newCDPSession(page);
    await local.send('ServiceWorker.enable');
    await local.send('ServiceWorker.stopAllWorkers');
    await local.detach();
  }

  private async guardRequest(client: CDPSession, event: CdpFetchRequestPaused): Promise<void> {
    const { requestId, request } = event;
    const resourceType = event.resourceType.toLowerCase();
    const tabId = (event.frameId === undefined ? undefined : this.tabByTarget.get(event.frameId)) ?? this.activeTabId;
    this.safeHook(() => this.hooks.onRequestSeen?.(tabId, request.method, request.url, resourceType));

    const host = URL.canParse(request.url) ? new URL(request.url).hostname : '';
    if (IDEMPOTENT_METHODS.has(request.method.toUpperCase())) {
      // A flood presses things nobody chose: a GET whose URL says it logs
      // out, deletes or buys is held like a write would be.
      const denied = !/^(?:script|stylesheet|image|font|media)$/.test(resourceType) && this.denyGet?.(request.url) !== undefined;
      if (denied) {
        this.safeHook(() => this.hooks.onBlockedWrite(tabId, request.method, request.url, host));
        await client.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
        return;
      }
      await client.send('Fetch.continueRequest', { requestId });
      return;
    }

    const body = postDataOf(request);
    if (this.writesHeld || !hostAllowed(host, this.allowWrite)) {
      const contentType = Object.entries(request.headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
      this.safeHook(() => this.hooks.onBlockedWrite(tabId, request.method, request.url, host, body, contentType));
      await client.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
      return;
    }
    if (body !== undefined) this.safeHook(() => this.hooks.onWriteBody?.(request.method, request.url, body));
    this.safeHook(() => this.hooks.onWriteSent?.(tabId, request.method, request.url, resourceType));
    await client.send('Fetch.continueRequest', { requestId });
  }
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
  postDataEntries?: { bytes?: string }[];
}

interface CdpFetchRequestPaused {
  requestId: string;
  frameId?: string;
  resourceType: string;
  request: CdpFetchRequest;
}
