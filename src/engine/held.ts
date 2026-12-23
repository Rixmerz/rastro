// Writes stopped on their way out, waiting for a person to look at each one.
// The server has received nothing. A request a script made stays paused, as if
// the network were slow; a form post is cancelled, since a page with a paused
// navigation freezes, and sent as captured when approved.

import { RastroError } from '../core/types.ts';

export interface HeldWrite {
  /** `w1`, `w2`…, what `rastro approve` takes. */
  id: string;
  tabId: string;
  method: string;
  url: string;
  host: string;
  body?: string;
  contentType?: string;
  /** The recorder's id for the same request, to stop waiting for it. */
  networkId?: string;
}

/** Lets the request go or drops it, giving the answer's status when it already
 * has one. Rejects when the request died with its page. */
type Release = (send: boolean) => Promise<number | undefined>;

/** A page that retries in a loop must not pile up decisions for a person. */
const MAX_HELD = 50;

export class HeldWrites {
  private readonly held = new Map<string, { write: HeldWrite; release: Release }>();
  private seq = 0;

  get full(): boolean {
    return this.held.size >= MAX_HELD;
  }

  add(write: Omit<HeldWrite, 'id'>, release: Release): HeldWrite {
    const withId: HeldWrite = { id: `w${String(++this.seq)}`, ...write };
    this.held.set(withId.id, { write: withId, release });
    return withId;
  }

  list(): HeldWrite[] {
    return [...this.held.values()].map((h) => h.write);
  }

  get(id: string): HeldWrite {
    const entry = this.held.get(id);
    if (!entry) {
      const waiting = [...this.held.keys()];
      throw new RastroError(`no write ${id} waiting`, waiting.length > 0 ? `waiting: ${waiting.join(', ')}` : 'nothing is waiting for approval');
    }
    return entry.write;
  }

  /** Answers one write. `gone` when its page is no longer there, so nothing was sent. */
  async settle(id: string, send: boolean): Promise<{ gone: boolean; status?: number }> {
    this.get(id);
    const { release } = this.held.get(id)!;
    this.held.delete(id);
    try {
      const status = await release(send);
      return { gone: false, ...(status === undefined ? {} : { status }) };
    } catch {
      return { gone: true };
    }
  }

  /** The browser is gone, and every paused request with it. */
  clear(): void {
    this.held.clear();
  }
}
