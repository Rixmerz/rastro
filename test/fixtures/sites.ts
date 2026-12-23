// Two web servers that write down everything that reaches them: `app`, the site
// a session may write to, and `evil`, one it may not. What a guard let through
// is judged by what `evil` received, never by what Rastro says about itself.
// `*.localhost` names resolve to this machine and count as different sites, so
// frames between them live in separate processes, as on the real web.

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

export interface Hit {
  method: string;
  url: string;
  body: string;
  headers: IncomingMessage['headers'];
}

export interface Site {
  /** `http://app.localhost:1234` */
  origin: string;
  /** `app.localhost:1234`, what `--allow-write` takes. */
  host: string;
  hits: Hit[];
  /** Text messages received over WebSocket. */
  messages: string[];
  writes(): string[];
  reset(): void;
  close(): Promise<void>;
}

type Handler = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean | void;

/** The client-to-server text frames of a WebSocket, enough for short test messages. */
function readFrames(socket: Socket, onText: (text: string) => void): void {
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 6) {
      const len = buf[1]! & 0x7f;
      if (len > 125 || buf.length < 6 + len) return;
      const mask = buf.subarray(2, 6);
      const text = Buffer.from(buf.subarray(6, 6 + len).map((b, i) => b ^ mask[i % 4]!)).toString('utf8');
      if ((buf[0]! & 0x0f) === 1) onText(text);
      buf = buf.subarray(6 + len);
    }
  });
}

/** `handler` returns true when it answered; anything else gets an empty 200. */
export async function startSite(name: string, handler: Handler = () => false): Promise<Site> {
  const hits: Hit[] = [];
  const messages: string[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      hits.push({ method: req.method ?? '', url: req.url ?? '', body: Buffer.concat(chunks).toString('utf8'), headers: req.headers });
      if (handler(req, res, new URL(req.url ?? '/', `http://${name}.localhost`)) === true) return;
      res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' });
      res.end('ok');
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => undefined);
  });
  server.on('upgrade', (req, socket: Socket) => {
    const accept = createHash('sha1').update(`${String(req.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const hello = Buffer.from('welcome');
    socket.write(Buffer.concat([Buffer.from([0x81, hello.length]), hello]));
    readFrames(socket, (text) => messages.push(text));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    origin: `http://${name}.localhost:${String(port)}`,
    host: `${name}.localhost:${String(port)}`,
    hits,
    messages,
    writes: () => hits.filter((h) => !['GET', 'HEAD', 'OPTIONS'].includes(h.method)).map((h) => `${h.method} ${h.url}`),
    reset: () => {
      hits.length = 0;
      messages.length = 0;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

export function html(res: ServerResponse, body: string, headers: Record<string, string> = {}): true {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers });
  res.end(`<!doctype html><title>test</title>${body}`);
  return true;
}

export function script(res: ServerResponse, body: string): true {
  res.writeHead(200, { 'content-type': 'text/javascript', 'access-control-allow-origin': '*' });
  res.end(body);
  return true;
}

/** Waits for a condition instead of guessing how long it takes. */
export async function until(what: () => boolean, ms = 15_000): Promise<void> {
  for (const end = Date.now() + ms; !what(); await new Promise((r) => setTimeout(r, 20))) {
    if (Date.now() > end) throw new Error('condition never held');
  }
}
