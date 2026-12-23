// The write guard sees requests; it does not see WebSocket messages, nor what
// a page asks a worker to do. In a flood worker this script, installed before
// any of the page's own, holds the socket messages that name a dangerous
// action and, while the network is cut for a dry press, every way out that is
// not a request. The rest of Rastro never installs it.

import type { Page } from 'playwright-core';

const NAME = '__rastroFlood';

export interface HeldMessage {
  url: string;
  body: string;
}

interface Wire {
  cut: boolean;
  held: HeldMessage[];
}

/** Runs in the page: it may use nothing from this module. */
function pageScript({ name, danger }: { name: string; danger: string }): void {
  const w = window as unknown as Record<string, unknown> & Window;
  if (w[name] !== undefined) return;
  const pattern = new RegExp(danger, 'i');
  const wire: Wire = { cut: false, held: [] };
  Object.defineProperty(w, name, { value: wire });
  /** A frame made during a dry press is under its parent's cut. */
  const cut = (): boolean => {
    if (wire.cut) return true;
    try {
      const up = w.parent as unknown as Record<string, Wire | undefined>;
      return (up as unknown) !== w && up[name]?.cut === true;
    } catch {
      return false; // another origin's
    }
  };
  const hold = (url: string, data: unknown): void => {
    if (wire.held.length < 50) wire.held.push({ url, body: typeof data === 'string' ? data.slice(0, 4096) : '(binary)' });
  };

  if (typeof WebSocket === 'function') {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (this: WebSocket, data) {
      if (cut() || (typeof data === 'string' && pattern.test(data))) hold(this.url, data);
      else send.call(this, data);
    };
    window.WebSocket = new Proxy(WebSocket, {
      construct(target, args, newTarget) {
        if (cut()) {
          hold(new URL(String(args[0]), location.href).href.replace(/^http/, 'ws'), '');
          throw new DOMException('offline', 'SecurityError');
        }
        return Reflect.construct(target, args, newTarget) as WebSocket;
      },
    });
  }
  // Something else may own the socket: a worker, another tab, a peer.
  const mute = (proto: object | undefined, method: string, when: (self: object) => boolean = () => true): void => {
    const target = proto as Record<string, ((...a: unknown[]) => unknown) | undefined> | undefined;
    const original = target?.[method];
    if (!target || !original) return;
    target[method] = function (this: object, ...args: unknown[]) {
      return cut() && when(this) ? undefined : original.apply(this, args);
    };
  };
  mute(globalThis.Worker?.prototype, 'postMessage');
  mute(globalThis.ServiceWorker?.prototype, 'postMessage');
  mute(globalThis.BroadcastChannel?.prototype, 'postMessage');
  mute(globalThis.RTCDataChannel?.prototype, 'send');
  // Only a shared worker's port: frameworks schedule their own rendering
  // through ordinary MessageChannels.
  if (typeof SharedWorker === 'function') {
    const ports = new WeakSet<object>();
    window.SharedWorker = new Proxy(SharedWorker, {
      construct(target, args, newTarget) {
        const made = Reflect.construct(target, args, newTarget) as SharedWorker;
        ports.add(made.port);
        return made;
      },
    });
    mute(globalThis.MessagePort?.prototype, 'postMessage', (self) => ports.has(self));
  }
}

export function wireScript(danger: string): [typeof pageScript, { name: string; danger: string }] {
  return [pageScript, { name: NAME, danger }];
}

/** Cuts (or reconnects) every frame; false when the page is not wired, and so
 * must not be pressed dry. */
export async function setCut(page: Page, cut: boolean): Promise<boolean> {
  const done = await Promise.all(
    page.frames().map((frame) =>
      frame
        .evaluate(({ name, value }) => {
          const wire = (window as unknown as Record<string, Wire | undefined>)[name];
          if (!wire) return false;
          wire.cut = value;
          return true;
        }, { name: NAME, value: cut })
        .catch(() => false),
    ),
  );
  return done[0] === true;
}

/** What was held since the last call. */
export async function takeHeld(page: Page): Promise<HeldMessage[]> {
  const lists = await Promise.all(
    page.frames().map((frame) => frame.evaluate((name) => (window as unknown as Record<string, Wire | undefined>)[name]?.held.splice(0) ?? [], NAME).catch(() => [] as HeldMessage[])),
  );
  return lists.flat();
}
