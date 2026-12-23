// Keeps a copy of response bodies as they arrive. Chromium only offers a body
// for the asking once the page has read it to the end, so an error answered
// with `no-store` that the page checks by status alone would otherwise be lost,
// and with it the explanation the server gave.

import type { CDPSession } from 'playwright-core';

/** Silence after which what has arrived is stored; doubled every time, so an
 * endless stream is not written over and over. */
const IDLE_MS = 250;
const MAX_IDLE_MS = 8000;

interface Stream {
  head: Buffer;
  chunks: Buffer[];
  size: number;
  expected: number | undefined;
  idleMs: number;
  timer?: ReturnType<typeof setTimeout>;
}

export class BodyStreams {
  private readonly streams = new Map<string, Stream>();
  private readonly maxBytes: number;
  private readonly onBody: (cdpId: string, body: Buffer, complete: boolean) => void;

  constructor(maxBytes: number, onBody: (cdpId: string, body: Buffer, complete: boolean) => void) {
    this.maxBytes = maxBytes;
    this.onBody = onBody;
  }

  /** `expected` is the decoded length when the headers tell it. */
  async start(cdpId: string, client: CDPSession, expected: number | undefined): Promise<void> {
    const stream: Stream = { head: Buffer.alloc(0), chunks: [], size: 0, expected, idleMs: IDLE_MS };
    this.streams.set(cdpId, stream);
    try {
      const { bufferedData } = (await client.send('Network.streamResourceContent', { requestId: cdpId })) as { bufferedData: string };
      if (this.streams.get(cdpId) !== stream) return;
      stream.head = Buffer.from(bufferedData, 'base64');
      stream.size += stream.head.length;
      this.arrived(cdpId, stream);
    } catch {
      // Already finished: the ordinary way to get the body works then.
      this.drop(cdpId);
    }
  }

  data(cdpId: string, base64: string | undefined): void {
    const stream = this.streams.get(cdpId);
    if (!stream || !base64) return;
    const chunk = Buffer.from(base64, 'base64');
    stream.chunks.push(chunk);
    stream.size += chunk.length;
    this.arrived(cdpId, stream);
  }

  /** The body collected so far, ending the collection. */
  take(cdpId: string): Buffer | undefined {
    const stream = this.streams.get(cdpId);
    this.drop(cdpId);
    return stream && stream.size > 0 ? Buffer.concat([stream.head, ...stream.chunks]) : undefined;
  }

  /** Stores now what the timers would store later: somebody is about to read. */
  flush(): void {
    for (const [cdpId, s] of this.streams) if (s.size > 0) this.onBody(cdpId, Buffer.concat([s.head, ...s.chunks]), false);
  }

  drop(cdpId: string): void {
    clearTimeout(this.streams.get(cdpId)?.timer);
    this.streams.delete(cdpId);
  }

  close(): void {
    for (const cdpId of [...this.streams.keys()]) this.drop(cdpId);
  }

  private arrived(cdpId: string, stream: Stream): void {
    if (stream.size > this.maxBytes) {
      this.drop(cdpId);
      return;
    }
    clearTimeout(stream.timer);
    const store = (complete: boolean): void => this.onBody(cdpId, Buffer.concat([stream.head, ...stream.chunks]), complete);
    if (stream.expected !== undefined && stream.size >= stream.expected) {
      store(true);
      return;
    }
    if (stream.size === 0) return;
    stream.timer = setTimeout(() => {
      stream.idleMs = Math.min(stream.idleMs * 2, MAX_IDLE_MS);
      store(false);
    }, stream.idleMs);
  }
}
