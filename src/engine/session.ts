// Browser/context/page lifecycle: tabs registry, dialog policy, downloads,
// popups, crash detection with lazy relaunch, and the write guard.

import { chmodSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright-core';
import type { SessionPaths } from '../core/paths.ts';
import { assertProfileFree, backupSavedSession, loadBinding, restoreSavedSession, type ProfileBinding } from '../core/profiles.ts';
import { RastroError } from '../core/types.ts';

export interface TabRecord {
  id: string;
  page: Page;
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
  onDialog(tabId: string, kind: string, message: string, handled: 'accepted' | 'dismissed'): void;
  onDownload(tabId: string, filename: string, path: string, size: number | undefined): void;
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

/** Strips a single trailing dot (a trailing-dot FQDN is the same host as its
 * bare form) and lowercases, so allowlist entries and hosts compare equal
 * regardless of case or a trailing-dot form. */
function normalizeHost(host: string): string {
  const lower = host.toLowerCase();
  return lower.endsWith('.') ? lower.slice(0, -1) : lower;
}

/**
 * `host` matches the allowlist exactly or as a subdomain; `*` allows any
 * host. An empty host or an empty/blank allowlist entry never matches
 * anything (S10) — otherwise `host.endsWith('.' + '')` is true for every
 * host, silently turning `['']` into an allow-all.
 */
export function hostAllowed(host: string, allowlist: string[]): boolean {
  if (allowlist.includes('*')) return true;
  const normalizedHost = normalizeHost(host);
  if (!normalizedHost) return false;
  return allowlist.some((raw) => {
    if (!raw) return false;
    const allowed = normalizeHost(raw);
    if (!allowed) return false;
    return normalizedHost === allowed || normalizedHost.endsWith(`.${allowed}`);
  });
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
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
  /** Set by a flood: why a GET must not be sent, or undefined. */
  denyGet?: (url: string) => string | undefined;

  private readonly tabs = new Map<string, TabRecord>();
  private readonly crashedTabs = new Set<string>();
  private readonly writeGuardReady = new Map<Page, Promise<void>>();
  private readonly hooks: SessionHooks;
  private readonly paths: SessionPaths;
  private headed: boolean;
  private nextTabSeq = 0;
  private closedByUs = false;
  private recoveredFromCrash = false;
  private isDead = false;

  private constructor(context: BrowserContext, paths: SessionPaths, opts: SessionOptions, hooks: SessionHooks) {
    this.hooks = hooks;
    this.context = context;
    this.paths = paths;
    this.downloadsPath = paths.downloads;
    this.allowWrite = opts.allowWrite ?? [];
    this.uploadDirs = [paths.uploads, ...(opts.allowUpload ?? [])];
    this.dialogs = opts.dialogs ?? 'accept';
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
    this.installWriteGuard();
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
    this.activeTabId = '';
    this.closedByUs = false;
    this.isDead = false;

    const opts: SessionOptions = { headed: this.headed, allowWrite: this.allowWrite, dialogs: this.dialogs };
    this.context = await Session.createContext(this.paths, opts);
    this.wireContext();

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
    this.crashedTabs.delete(this.activeTabId);
    const page = await this.context.newPage();
    const id = this.activeTabId || this.allocateTabId();
    this.activeTabId = id;
    this.tabs.set(id, { id, page });
    this.writeGuardReady.set(page, this.wirePage(page, id));
    this.safeHook(() => this.hooks.onPageCreated({ id, page }));
    await this.whenWriteGuardReady(page);
    this.recoveredFromCrash = true;
    return page;
  }

  /** Reads and clears the "recovered from a crash" flag. */
  consumeRecovered(): boolean {
    const value = this.recoveredFromCrash;
    this.recoveredFromCrash = false;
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
    if (isPopup) this.safeHook(() => this.hooks.onTabOpen(id, page.url()));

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
    await this.writeGuardReady.get(page);
  }

  private wirePage(page: Page, id: string): Promise<void> {
    page.on('crash', () => {
      this.crashedTabs.add(id);
      this.isDead = true;
      this.safeHook(() => this.hooks.onCrash(id));
    });

    page.on('close', () => {
      this.writeGuardReady.delete(page);
      if (this.tabs.get(id)?.page !== page) return;
      this.tabs.delete(id);
      if (!this.crashedTabs.has(id)) this.safeHook(() => this.hooks.onTabClose(id));
    });

    page.on('dialog', (dialog) => {
      const accept = this.dialogs !== 'dismiss';
      const handled = accept ? 'accepted' : 'dismissed';
      const kind = dialog.type();
      const message = dialog.message();
      void (accept ? dialog.accept() : dialog.dismiss())
        .then(() => {
          this.safeHook(() => this.hooks.onDialog(id, kind, message, handled));
        })
        .catch((err: unknown) => {
          // The page/context can close between the dialog firing and us
          // accepting/dismissing it; that leaves nothing to record, but must
          // never surface as an unhandled rejection (R1).
          console.error('rastro: dialog handling failed', err);
        });
    });

    page.on('download', (download) => {
      void (async () => {
        const filename = download.suggestedFilename();
        const dest = join(this.downloadsPath, filename);
        await download.saveAs(dest);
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
        let size: number | undefined;
        try {
          size = statSync(dest).size;
        } catch {
          // best effort only; the download event still fires without a size.
        }
        this.safeHook(() => this.hooks.onDownload(id, filename, dest, size));
      })().catch((err: unknown) => {
        console.error('rastro: download handling failed', err);
      });
    });

    // No `page.on('popup', ...)` listener: the context-level `page` event
    // registered in `launch()`/`relaunch()` already fires for every new
    // page, including popups, and adding both would register each popup as
    // two tabs.

    return this.installRedirectGuard(page).catch((err: unknown) => {
      console.error('rastro: redirect guard failed to attach', err);
    });
  }

  /**
   * Blocks unsafe methods to hosts outside the allowlist, for every request
   * the context routes.
   *
   * Blind spot: what the context routes is page traffic. An extension's
   * background service worker is its own target, so its requests bypass this
   * entirely — they are not blocked and not traced. Extensions are enabled
   * (see `createContext`), so a session is only as trustworthy as the
   * extensions in its profile.
   */
  private installWriteGuard(): void {
    void this.context.route('**/*', async (route) => {
      const request = route.request();
      const method = request.method();

      let tabId: string | undefined;
      try {
        tabId = this.tabIdForPage(request.frame().page());
      } catch {
        // requests without an owning frame (e.g. from a worker) fall back below.
      }
      const resolvedTabId = tabId ?? this.activeTabId;
      this.safeHook(() => this.hooks.onRequestSeen?.(resolvedTabId, method, request.url(), request.resourceType()));

      if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
        // A flood presses things nobody chose: a GET whose URL says it logs
        // out, deletes or buys is held like a write would be.
        const why = /^(?:script|stylesheet|image|font|media)$/.test(request.resourceType()) ? undefined : this.denyGet?.(request.url());
        if (why === undefined) {
          await route.continue();
          return;
        }
        let getHost = '';
        try {
          getHost = new URL(request.url()).hostname;
        } catch {
          // keep it empty
        }
        this.safeHook(() => this.hooks.onBlockedWrite(resolvedTabId, method, request.url(), getHost, undefined, undefined));
        await route.abort('blockedbyclient');
        return;
      }

      let host = '';
      try {
        host = new URL(request.url()).hostname;
      } catch {
        // malformed URL: falls through to blocked below.
      }

      if (hostAllowed(host, this.allowWrite)) {
        const body = request.postData();
        if (body !== null) this.safeHook(() => this.hooks.onWriteBody?.(method, request.url(), body));
        await route.continue();
        return;
      }

      const blockedBody = request.postData() ?? undefined;
      const contentType = request.headers()['content-type'];
      this.safeHook(() => this.hooks.onBlockedWrite(resolvedTabId, method, request.url(), host, blockedBody, contentType));
      await route.abort('blockedbyclient');
    });
  }

  /**
   * `context.route()` only sees the leg it was given: a POST to an allowed
   * host that 301/302/303/307/308-redirects to a disallowed host is
   * delivered with its method and body intact, because Chromium's network
   * stack follows the redirect itself without re-invoking Playwright's route
   * handler for the new leg (verified against this project's Chromium build
   * — a POST redirected cross-host reached the second host unblocked). The
   * CDP Fetch domain, unlike `route()`, does re-pause at the *response*
   * stage of a redirect, so it can inspect the `Location` header before the
   * browser follows it (S6).
   */
  private async installRedirectGuard(page: Page): Promise<void> {
    const client = await page.context().newCDPSession(page);
    await client.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Response' }] });
    client.on('Fetch.requestPaused', (event) => {
      void this.handleRedirectPaused(client, page, event as CdpFetchRequestPaused).catch((err: unknown) => {
        console.error('rastro: redirect guard failed to resolve a paused request', err);
      });
    });
  }

  private async handleRedirectPaused(client: CDPSession, page: Page, event: CdpFetchRequestPaused): Promise<void> {
    const { requestId, request, responseStatusCode, responseHeaders } = event;
    const isRedirect = responseStatusCode !== undefined && REDIRECT_STATUSES.has(responseStatusCode);
    const nonIdempotent = !IDEMPOTENT_METHODS.has(request.method);

    if (isRedirect && nonIdempotent) {
      const location = responseHeaders?.find((h) => h.name.toLowerCase() === 'location')?.value;
      if (location) {
        let host = '';
        try {
          host = new URL(location, request.url).hostname;
        } catch {
          // malformed Location: treat as blocked below, same as an unresolvable host anywhere else.
        }
        if (!hostAllowed(host, this.allowWrite)) {
          const tabId = this.tabIdForPage(page) ?? this.activeTabId;
          this.safeHook(() => this.hooks.onBlockedWrite(tabId, request.method, location, host));
          await client.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
          return;
        }
      }
    }

    await client.send('Fetch.continueResponse', { requestId });
  }
}

// --- Minimal shape of the CDP Fetch payload this module reads; see the note
// atop recorder.ts's own CDP interfaces for why these are hand-written rather
// than imported from playwright-core's unexported protocol module.

interface CdpFetchHeaderEntry {
  name: string;
  value: string;
}

interface CdpFetchRequestPaused {
  requestId: string;
  request: { url: string; method: string };
  responseStatusCode?: number;
  responseHeaders?: CdpFetchHeaderEntry[];
}
