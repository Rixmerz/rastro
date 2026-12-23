// Attaching to a browser the person already has open, over its DevTools
// endpoint, instead of launching one: `rastro open --attach 9222`.
//
// It is their browser before, during and after. Rastro works in a tab of its
// own (or one they hand over), their other tabs keep working as if it were not
// there, and closing the session only hangs up.
//
// The write guard is one Fetch session for the whole browser, so it also sees
// what the person does in their own tabs. This module tells the two apart.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright-core';
import { KNOWN_BROWSERS, userDataDirOf } from '../core/profiles.ts';
import { isLoopback } from '../core/target.ts';
import { closest } from '../core/suggest.ts';
import { RastroError } from '../core/types.ts';

export interface AttachTarget {
  endpoint: string;
  label: string;
  /** What a policy's `profiles` calls it: the whole browser, not one profile. */
  ref: string;
}

const HOW_TO =
  'the person turns it on in that browser: chrome://inspect/#remote-debugging, or start it with --remote-debugging-port=9222 and a --user-data-dir of its own';

/** `9222`, `http://localhost:9222`, `ws://127.0.0.1:9222/devtools/browser/…` or
 * a browser's name (`chrome`), whose running instance says its own port. */
export function resolveAttach(spec: string, env: NodeJS.ProcessEnv = process.env): AttachTarget {
  const text = spec.trim();
  if (/^\d+$/.test(text)) {
    const port = Number(text);
    if (port < 1 || port > 65535) throw new RastroError(`bad port ${text}`, undefined, 'usage');
    return { endpoint: `http://127.0.0.1:${text}`, label: `port ${text}`, ref: `port ${text}` };
  }
  if (text.includes('://')) {
    const url = URL.canParse(text) ? new URL(text) : undefined;
    if (url === undefined || !['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) throw new RastroError('bad endpoint', 'a port, http://127.0.0.1:9222 or ws://127.0.0.1:9222/devtools/browser/…', 'usage');
    // Whoever answers at the other end sees everything the session types.
    if (!isLoopback(url.hostname)) throw new RastroError(`${url.hostname} is another machine`, 'attach only works with a browser on this one', 'usage');
    return { endpoint: text, label: url.host, ref: url.host };
  }
  const id = text.toLowerCase();
  const browser = KNOWN_BROWSERS.find((b) => b.id === id);
  if (browser === undefined) {
    const near = closest(id, KNOWN_BROWSERS.map((b) => b.id));
    throw new RastroError(`unknown browser "${text}"${near !== undefined ? `, did you mean ${near}?` : ''}`, `a port, a ws:// endpoint, or one of ${KNOWN_BROWSERS.map((b) => b.id).join(', ')}`, 'usage');
  }
  // `chrome` may be the Snap or Flatpak one.
  const file = [browser, ...KNOWN_BROWSERS.filter((b) => b.confined !== undefined && b.id.startsWith(`${id}-`))]
    .flatMap((b) => userDataDirOf(b, env) ?? [])
    .map((dir) => join(dir, 'DevToolsActivePort'))
    .find((path) => existsSync(path));
  if (file === undefined) throw new RastroError(`${browser.label} is not accepting connections`, HOW_TO);
  const [port = '', path = ''] = readFileSync(file, 'utf8').split('\n').map((l) => l.trim());
  if (!/^\d+$/.test(port) || !/^\/devtools\/browser\/[\w-]+$/.test(path)) throw new RastroError(`${browser.label} left no usable address in ${file}`, HOW_TO);
  return { endpoint: `ws://127.0.0.1:${port}${path}`, label: browser.label, ref: id };
}

export async function connectAttached(target: AttachTarget, artifactsDir: string): Promise<Browser> {
  let browser: Browser;
  try {
    // noDefaults: without it Playwright changes the person's own tabs too
    // (focus emulation, media settings, where downloads go).
    browser = await chromium.connectOverCDP(target.endpoint, { noDefaults: true, isLocal: true, artifactsDir, timeout: 30_000 });
  } catch {
    throw new RastroError(`cannot attach to the browser at ${target.label}`, `is it still open, and did the person allow the connection? ${HOW_TO}`);
  }
  if (browser.contexts().length === 0) {
    await browser.close();
    throw new RastroError(`the browser at ${target.label} has no window to work in`, 'open one and try again');
  }
  return browser;
}

/** Playwright dismisses a dialog nobody listens for. In a tab of the person's
 * that would answer their own "delete this?" for them. */
export function leaveDialogsAlone(page: Page): void {
  page.on('dialog', () => {});
}

interface PausedRequest {
  frameId?: string;
  request: { headers: Record<string, string> };
}

interface FrameTree {
  frame: { id: string };
  childFrames?: FrameTree[];
}

function treeIds(tree: FrameTree): string[] {
  return [tree.frame.id, ...(tree.childFrames ?? []).flatMap(treeIds)];
}

const LOOKUP_MS = 3000;

function originOf(value: string | undefined): string | undefined {
  if (value === undefined || !URL.canParse(value)) return undefined;
  const { origin } = new URL(value);
  return origin === 'null' ? undefined : origin;
}

/** Whose request is it: the session's, or the person's own? */
export class RequestOwner {
  private readonly context: BrowserContext;
  private readonly tabOf: (page: Page) => string | undefined;
  private readonly targets: ReadonlyMap<string, string>;
  /** Frame id → tab id, or null for the person's. */
  private readonly frames = new Map<string, string | null>();
  /** Where the session's tabs have been: a worker names only its site. */
  private readonly origins = new Set<string>();

  constructor(context: BrowserContext, tabOf: (page: Page) => string | undefined, targets: ReadonlyMap<string, string>) {
    this.context = context;
    this.tabOf = tabOf;
    this.targets = targets;
  }

  /** A tab was handed over: what was known about its frames is stale. */
  forget(): void {
    this.frames.clear();
  }

  track(page: Page): void {
    page.on('framenavigated', (frame) => {
      const origin = originOf(frame.url());
      if (origin !== undefined) this.origins.add(origin);
    });
    for (const frame of page.frames()) {
      const origin = originOf(frame.url());
      if (origin !== undefined) this.origins.add(origin);
    }
  }

  /** A worker names only its site: it is ours when a tab of ours has been there. */
  visited(url: string): boolean {
    const origin = originOf(url);
    return origin !== undefined && this.origins.has(origin);
  }

  /** The session's tab of a request when it is known without asking. */
  known(event: PausedRequest): string | undefined {
    if (event.frameId === undefined) return undefined;
    return this.targets.get(event.frameId) ?? this.frames.get(event.frameId) ?? undefined;
  }

  /** The session's tab that sent it, or null when it is the person's. A
   * request that cannot be told is the session's: it stays guarded. */
  async tabFor(event: PausedRequest, fallback: string): Promise<string | null> {
    const { frameId } = event;
    if (frameId !== undefined && frameId !== '') {
      const known = this.known(event);
      if (known !== undefined) return known;
      if (this.frames.get(frameId) === null) return null;
      const found = await this.locate(frameId);
      if (found !== undefined) {
        this.frames.set(frameId, found);
        return found;
      }
    }
    // A worker, or a frame that is already gone.
    const headers = new Map(Object.entries(event.request.headers).map(([k, v]) => [k.toLowerCase(), v]));
    const origin = originOf(headers.get('origin')) ?? originOf(headers.get('referer'));
    return origin !== undefined && !this.origins.has(origin) ? null : fallback;
  }

  private async locate(frameId: string): Promise<string | null | undefined> {
    const pages = this.context.pages();
    const ours = pages.filter((p) => this.tabOf(p) !== undefined);
    const theirs = pages.filter((p) => this.tabOf(p) === undefined);
    for (const page of [...ours, ...theirs]) {
      const { ids, opener } = await withTimeout(this.framesOf(page)).catch(() => ({ ids: [] as string[], opener: undefined }));
      if (!ids.includes(frameId)) continue;
      // A popup asks for things before it is registered as a tab.
      return this.tabOf(page) ?? (opener === undefined ? null : (this.targets.get(opener) ?? null));
    }
    return undefined;
  }

  private async framesOf(page: Page): Promise<{ ids: string[]; opener?: string }> {
    const main = await this.context.newCDPSession(page);
    try {
      const { targetInfo } = (await main.send('Target.getTargetInfo')) as { targetInfo: { targetId: string; openerId?: string } };
      const ids = [targetInfo.targetId, ...(await idsIn(main))];
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        // Only a frame of another site has a target of its own; asking for
        // one of the others throws.
        const own = await this.context.newCDPSession(frame).catch(() => undefined);
        if (own === undefined) continue;
        ids.push(...(await idsIn(own)));
        await own.detach().catch(() => undefined);
      }
      return { ids, ...(targetInfo.openerId !== undefined ? { opener: targetInfo.openerId } : {}) };
    } finally {
      await main.detach().catch(() => undefined);
    }
  }
}

async function idsIn(client: CDPSession): Promise<string[]> {
  const { frameTree } = (await client.send('Page.getFrameTree')) as { frameTree: FrameTree };
  return treeIds(frameTree);
}

function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), LOOKUP_MS);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}
