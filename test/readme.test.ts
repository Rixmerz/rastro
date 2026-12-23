// The first thing a reader sees in the README is a console session. This runs
// it, command by command, against a small shop, and compares every line. Only
// the port changes. The server's log says whether the lines are true.

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { html, json, redirect, startRecordingServer, type RecordingServer } from './helpers/recording-server.ts';

const BIN = new URL('../bin/rastro.js', import.meta.url).pathname;
const README = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const PASSWORD = 'correct horse 9';

const LOGIN = `<!doctype html><title>Log in</title><main><form method="post" action="/login">
<label>Email <input name="email" type="email"></label>
<label>Password <input name="password" type="password"></label>
<button>Log in</button></form></main>`;
const PANEL = `<!doctype html><title>Your order</title><main><h1>Your order</h1>
<label>Card <input name="card"></label><button id="pay">Pay</button><p role="alert"></p></main>
<script>document.getElementById('pay').onclick = async () => {
  const answer = await fetch('/pay', { method: 'POST', body: 'order=17' });
  if (!answer.ok) document.querySelector('[role=alert]').textContent = 'Error: the card was declined';
};</script>`;

let home: string;
let shop: RecordingServer;
let env: NodeJS.ProcessEnv;

function rastro(args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, cwd: home });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', () => resolve(out.trimEnd()));
    child.stdin.end(input);
  });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'rastro-readme-'));
  env = { ...process.env, RASTRO_HOME: join(home, 'data'), XDG_RUNTIME_DIR: home, XDG_CONFIG_HOME: join(home, 'config') };
  shop = await startRecordingServer((request, res) => {
    if (request.method === 'POST' && request.url === '/login') return redirect(res, '/panel', 303, { 'set-cookie': 'sid=1; Path=/; HttpOnly' });
    if (request.method === 'POST' && request.url === '/pay') return json(res, { error: 'declined' }, 402);
    if (request.url === '/login') return html(res, LOGIN);
    if (request.url === '/panel') return html(res, PANEL);
    return html(res, '', 404);
  });
});

afterAll(async () => {
  await rastro(['close']);
  await shop.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('the session at the top of the README', async () => {
  const session = /```console\n([\s\S]*?)```/.exec(README)![1]!.trimEnd();
  const host = new URL(shop.origin).host.replace('127.0.0.1', 'localhost');
  await rastro(['secret', 'set', 'shop.password', '--host', host, '--stdin'], PASSWORD);

  const printed: string[] = [];
  for (const line of session.split('\n').filter((l) => l.startsWith('$ '))) {
    printed.push(line);
    const out = await rastro(line.replaceAll('localhost:3000', host).split(' ').slice(2));
    if (out !== '') printed.push(out.replaceAll(host, 'localhost:3000'));
  }
  expect(printed.join('\n')).toBe(session);

  const writes = shop.log.filter((r) => r.method === 'POST');
  expect(writes.map((r) => r.url)).toEqual(['/login', '/pay']);
  expect(new URLSearchParams(writes[0]!.text).get('password')).toBe(PASSWORD);
  expect(printed.join('\n')).not.toContain(PASSWORD);
}, 90_000);
