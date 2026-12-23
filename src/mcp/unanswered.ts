// Which JSON-RPC requests of a stdio client still wait for their answer.

import { StringDecoder } from 'node:string_decoder';

export class Unanswered {
  private readonly ids = new Set<unknown>();
  private readonly decoder = new StringDecoder('utf8');
  private readonly onNone: () => void;
  private rest = '';

  /** `onNone` is called each time the last one is answered. */
  constructor(onNone: () => void) {
    this.onNone = onNone;
  }

  get size(): number {
    return this.ids.size;
  }

  read(chunk: Buffer): void {
    const lines = (this.rest + this.decoder.write(chunk)).split('\n');
    this.rest = lines.pop() ?? '';
    for (const line of lines) {
      let message: { id?: unknown; method?: unknown; params?: { requestId?: unknown } } | null;
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        continue; // the transport drops it too
      }
      if (typeof message?.method !== 'string') continue;
      if (message.id !== undefined) this.ids.add(message.id);
      // A cancelled request gets no answer.
      else if (message.method === 'notifications/cancelled') this.done(message.params?.requestId);
    }
  }

  sent(message: object): void {
    if (!('method' in message) && 'id' in message) this.done(message.id);
  }

  private done(id: unknown): void {
    if (this.ids.delete(id) && this.ids.size === 0) this.onNone();
  }
}
