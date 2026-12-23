// A local site that keeps every request it receives, byte for byte: what the
// server got is the truth most recipe tests check.

import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Received {
  method: string;
  /** Path and query as sent. */
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
  text: string;
}

export type Handler = (request: Received, res: ServerResponse) => void;

export interface RecordingServer {
  origin: string;
  log: Received[];
  /** Replaces the site and empties the log. */
  serve(handler: Handler): void;
  close(): Promise<void>;
}

export async function startRecordingServer(first: Handler = (_r, res) => res.end()): Promise<RecordingServer> {
  const log: Received[] = [];
  let handler = first;
  const server = createServer((request, res) => {
    const chunks: Buffer[] = [];
    request.on('data', (c: Buffer) => chunks.push(c));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const received = { method: request.method!, url: request.url!, headers: request.headers, body, text: body.toString('utf8') };
      log.push(received);
      handler(received, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    log,
    serve(next) {
      handler = next;
      log.length = 0;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export const html = (res: ServerResponse, body: string, status = 200, headers: Record<string, string | string[]> = {}): void => {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers }).end(body);
};
export const json = (res: ServerResponse, value: unknown, status = 200, headers: Record<string, string | string[]> = {}): void => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value));
};
export const redirect = (res: ServerResponse, location: string, status = 303, headers: Record<string, string | string[]> = {}): void => {
  res.writeHead(status, { location, ...headers }).end();
};
