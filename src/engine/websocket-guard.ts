// The write guard for WebSocket messages, which are not requests and so never
// reach the Fetch guard in session.ts. A socket to a host outside the allowlist
// still connects and receives (live pages keep working); what the page sends on
// it is dropped and reported as a blocked write.
//
// Pages and frames go through Playwright's WebSocket routing. Workers have no
// such thing, so `WebSocket.prototype.send` is replaced inside each one. The
// request for a worker's script is held until that is queued, so it is in
// place before the script runs. A worker made from a blob has no request to
// hold: what it sends in its first milliseconds can get out.

import type { BrowserContext, CDPSession, Page, WebSocketRoute } from 'playwright-core';

export interface WebSocketGuard {
  /** Asked for every message, so a list that changes applies to open sockets. */
  maySend(url: string): boolean;
  mayConnect(url: string): boolean;
  onBlocked(url: string, message: string | undefined): void;
  /** A message let out from a worker, where the recorder does not listen. */
  onWorkerSent(url: string, message: string): void;
}

/** What a page may use that no guard can judge, removed so sites fall back to
 * something that can. A function, because it runs in the page. */
function removeWebTransport(): void {
  delete (globalThis as { WebTransport?: unknown }).WebTransport;
}

export async function guardWebSockets(context: BrowserContext | Page, guard: WebSocketGuard): Promise<void> {
  if (!guard.maySend('wss://any.invalid/')) await context.addInitScript(removeWebTransport);
  await context.routeWebSocket(/^/, (page: WebSocketRoute) => {
    const url = page.url();
    if (!guard.mayConnect(url)) {
      guard.onBlocked(url, undefined);
      void page.close({ code: 1008, reason: 'blocked by rastro' });
      return;
    }
    // Setting a handler on the page side stops Playwright from forwarding that
    // direction on its own; the server's messages keep flowing untouched.
    const server = page.connectToServer();
    page.onMessage((message) => {
      if (guard.maySend(url)) server.send(message);
      else guard.onBlocked(url, typeof message === 'string' ? message : `<${String(message.length)} bytes>`);
    });
  });
}

const BINDING = '__rastroAsk';

/**
 * Runs inside a worker. Every message waits, in order, for an answer from this
 * process. The value is the function that gives the answer: handed back over
 * the debugger and never put where the worker's own code could call it.
 */
const WRAPPER = `(() => {
  const ask = self.${BINDING};
  delete self.${BINDING};
  if (typeof WebSocket === 'undefined' || typeof ask !== 'function') return () => {};
  const proto = WebSocket.prototype, send = proto.send;
  const call = Function.prototype.call.bind(Function.prototype.call);
  const urlOf = Object.getOwnPropertyDescriptor(proto, 'url').get;
  const stateOf = Object.getOwnPropertyDescriptor(proto, 'readyState').get;
  const stringify = JSON.stringify, waiting = new Map(), get = Map.prototype.get, set = Map.prototype.set, drop = Map.prototype.delete;
  let n = 0;
  proto.send = function (data) {
    if (call(stateOf, this) === 0) return call(send, this, data);
    const id = ++n;
    call(set, waiting, id, () => call(send, this, data));
    ask(stringify({ id, url: call(urlOf, this), text: typeof data === 'string' ? data.slice(0, 1000) : '<binary>' }));
  };
  return (id, ok) => { const go = call(get, waiting, id); call(drop, waiting, id); if (ok && go) go(); };
})()`;

interface WorkerMessage {
  id?: number;
  method?: string;
  params?: { name?: string; payload?: string };
  result?: { result?: { objectId?: string } };
}

/** Talks to one worker through `client`, attached to it unflattened. Resolves
 * once everything is queued, which is before the worker's script runs. */
async function wrapWorker(client: CDPSession, sessionId: string, guard: WebSocketGuard): Promise<void> {
  let seq = 0;
  let wrapId = -1;
  let answer: string | undefined;
  const early: string[] = [];
  const send = async (method: string, params: Record<string, unknown> = {}): Promise<void> => {
    await client.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id: ++seq, method, params }) });
  };
  const wrap = async (): Promise<void> => {
    answer = undefined;
    await send('Runtime.addBinding', { name: BINDING });
    wrapId = seq + 1;
    await send('Runtime.evaluate', { expression: guard.maySend('wss://any.invalid/') ? WRAPPER : `delete self.WebTransport; ${WRAPPER}` });
  };
  const decide = (payload: string): void => {
    const { id, url, text } = JSON.parse(payload) as { id: number; url: string; text: string };
    const ok = guard.maySend(url);
    if (ok) guard.onWorkerSent(url, text);
    else guard.onBlocked(url, text);
    void send('Runtime.callFunctionOn', { objectId: answer, functionDeclaration: 'function (id, ok) { this(id, ok); }', arguments: [{ value: id }, { value: ok }] }).catch(() => undefined);
  };
  client.on('Target.receivedMessageFromTarget', (event) => {
    if (event.sessionId !== sessionId) return;
    const message = JSON.parse(event.message) as WorkerMessage;
    if (message.id === wrapId) {
      answer = message.result?.result?.objectId;
      for (const payload of early.splice(0)) decide(payload);
    } else if (message.method === 'Runtime.bindingCalled' && message.params?.name === BINDING) {
      if (answer === undefined) early.push(message.params.payload ?? '');
      else decide(message.params.payload ?? '');
    } else if (message.method === 'Inspector.targetReloadedAfterCrash') {
      void wrap().catch(() => undefined); // a service worker started again
    }
  });
  try {
    await send('Runtime.enable');
    await wrap();
  } finally {
    await send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
  }
}

/** Workers made from a blob in the page (or other-site frame) `client` is attached to. */
export async function guardBlobWorkers(client: CDPSession, guard: WebSocketGuard): Promise<void> {
  client.on('Target.attachedToTarget', (event) => {
    void (async () => {
      if (/^https?:/.test(event.targetInfo.url)) {
        await client.send('Target.sendMessageToTarget', { sessionId: event.sessionId, message: '{"id":1,"method":"Runtime.runIfWaitingForDebugger"}' });
        await client.send('Target.detachFromTarget', { sessionId: event.sessionId });
      } else await wrapWorker(client, event.sessionId, guard);
    })().catch(() => undefined); // the worker is gone
  });
  await client.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: false, filter: [{ type: 'worker' }] });
}

/** Every worker with a script of its own, dedicated, shared or service. */
export class WorkerGuard {
  private readonly browser: CDPSession;
  private readonly guard: WebSocketGuard;
  private readonly seen = new Map<string, Promise<void>>();

  constructor(browser: CDPSession, guard: WebSocketGuard) {
    this.browser = browser;
    this.guard = guard;
  }

  /** Before the script of the worker `targetId` is let through. */
  attach(targetId: string): Promise<void> {
    const attaching = this.seen.get(targetId) ?? this.wrap(targetId);
    this.seen.set(targetId, attaching);
    return attaching;
  }

  private async wrap(targetId: string): Promise<void> {
    try {
      const { sessionId } = await this.browser.send('Target.attachToTarget', { targetId, flatten: false });
      await wrapWorker(this.browser, sessionId, this.guard);
    } catch {
      this.seen.delete(targetId); // not a worker after all, or gone already
    }
  }

  /** A service worker the browser starts from its own copy asks for no script:
   * the best there is for it is to attach as soon as it shows up. `ours`: in
   * the person's browser, only those of sites the session is on. */
  async watch(ours: (url: string) => boolean): Promise<void> {
    this.browser.on('Target.targetCreated', (event) => {
      if (event.targetInfo.type === 'service_worker' && ours(event.targetInfo.url)) void this.attach(event.targetInfo.targetId);
    });
    await this.browser.send('Target.setDiscoverTargets', { discover: true, filter: [{ type: 'service_worker' }] });
  }
}
