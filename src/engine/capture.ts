// Puts the recording script in every page of a session and brings back what it
// sees. One instance per recording: it goes with the browser it was installed
// in, so a second recording never relies on what the first one left behind.
//
// Over CDP rather than `exposeBinding`/`addInitScript`, which work in the
// page's own world: there, a page could call the binding and write itself into
// the person's flow.

import type { BrowserContext, CDPSession, Frame, Page } from 'playwright-core';
import { CAPTURE_BINDING, installRastroCapture, type CapturedEvent } from '../flow/capture-script.ts';
import { describeElement } from '../perception/describe-element.ts';

const WORLD = 'rastro-record';
const SOURCE = `(${installRastroCapture.toString()})(${describeElement.toString()})`;

interface Attached {
  client: CDPSession;
  contexts: Set<number>;
}

export class GestureCapture {
  private readonly context: BrowserContext;
  private readonly onEvent: (event: CapturedEvent, page: Page) => void;
  private readonly attached = new Map<Page | Frame, Promise<Attached | undefined>>();
  private stopped = false;

  constructor(context: BrowserContext, onEvent: (event: CapturedEvent, page: Page) => void) {
    this.context = context;
    this.onEvent = onEvent;
  }

  async start(): Promise<void> {
    this.context.on('page', this.onPage);
    await Promise.all(this.context.pages().map((page) => this.watch(page)));
  }

  /** Sends the text still being typed, then removes everything. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.context.off('page', this.onPage);
    for (const page of this.context.pages()) page.off('framenavigated', this.onFrame);
    const all = await Promise.all(this.attached.values());
    await Promise.all(
      all.filter((a) => a !== undefined).map(async ({ client, contexts }) => {
        await Promise.all([...contexts].map((contextId) => client.send('Runtime.evaluate', { contextId, expression: 'globalThis.__rastroFlush?.(); globalThis.__rastroCleanup?.()' }).catch(() => undefined)));
        // Detaching also takes back the script and the binding.
        await client.detach().catch(() => undefined);
      }),
    );
  }

  private readonly onPage = (page: Page): void => {
    void this.watch(page);
  };

  /** Another site's frame is a target of its own, and only becomes one once it navigates there. */
  private readonly onFrame = (frame: Frame): void => {
    if (frame !== frame.page().mainFrame() && !this.stopped) void this.attach(frame, frame.page());
  };

  private async watch(page: Page): Promise<void> {
    page.on('framenavigated', this.onFrame);
    await this.attach(page, page);
    await Promise.all(page.frames().slice(1).map((frame) => this.attach(frame, page)));
  }

  private attach(target: Page | Frame, page: Page): Promise<Attached | undefined> {
    const attaching = this.connect(target, page).catch(() => undefined); // closed meanwhile, or a frame of the page's own process
    const previous = this.attached.get(target);
    // A frame that went to another site has a new target; its old session died with the old one.
    this.attached.set(target, attaching.then(async (now) => now ?? (await previous)));
    return attaching;
  }

  private async connect(target: Page | Frame, page: Page): Promise<Attached> {
    const client = await this.context.newCDPSession(target);
    const contexts = new Set<number>();
    client.on('Runtime.executionContextCreated', ({ context }) => {
      if (context.name === WORLD) contexts.add(context.id);
    });
    client.on('Runtime.executionContextDestroyed', ({ executionContextId }) => contexts.delete(executionContextId));
    client.on('Runtime.executionContextsCleared', () => contexts.clear());
    client.on('Runtime.bindingCalled', ({ name, payload }) => {
      if (name === CAPTURE_BINDING) this.onEvent(JSON.parse(payload) as CapturedEvent, page);
    });
    await client.send('Runtime.enable');
    await client.send('Runtime.addBinding', { name: CAPTURE_BINDING, executionContextName: WORLD });
    await client.send('Page.enable');
    await client.send('Page.addScriptToEvaluateOnNewDocument', { source: SOURCE, worldName: WORLD, runImmediately: true });
    return { client, contexts };
  }
}
