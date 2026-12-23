// One battery for the three engines that replay a recipe: Rastro's own, the
// TypeScript client and the Python client `flow emit` writes. The emitted
// files are really run. Beyond passing each case, the three must have sent the
// same bytes and told the same story.

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { clientFileName, emitClient } from '../src/link/emit.ts';
import { CookieJar } from '../src/link/jar.ts';
import { parseRecipe, stringifyRecipe, type Recipe } from '../src/link/recipe.ts';
import { runRecipe } from '../src/link/run.ts';
import { REPLAY_CASES, type Outcome, type Places, type ReplayCase } from './fixtures/replay-cases.ts';
import { startRecordingServer, type Received, type RecordingServer } from './helpers/recording-server.ts';

type Engine = (recipe: Recipe, params: Record<string, string>, cookie: string | undefined) => Promise<Outcome>;

let dir: string;
let site: RecordingServer;
let other: RecordingServer;
let at: Places;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'rastro-battery-'));
  site = await startRecordingServer();
  other = await startRecordingServer();
  const gone = await startRecordingServer();
  await gone.close();
  const file = join(dir, 'odd "name".txt');
  writeFileSync(file, 'file content\n');
  at = { site: site.origin, other: other.origin, closed: gone.origin, file };
});

afterAll(async () => {
  await site.close();
  await other.close();
  rmSync(dir, { recursive: true, force: true });
});

const builtIn: Engine = async (recipe, params, cookie) => {
  const jar = new CookieJar();
  if (cookie) jar.store(recipe.requests[0]!.url, [`${cookie}; Path=/`]);
  const { ok, reason, outputs, writes, notes } = await runRecipe(recipe, { params, jar, assertUploadAllowed: () => undefined });
  return { ok, ...(reason === undefined ? {} : { reason }), outputs: outputs ?? {}, notes, writes: writes.map(({ method, path, status }) => ({ method, path, ...(status === undefined ? {} : { status }) })) };
};

const client = (lang: 'ts' | 'py'): Engine => async (recipe, params, cookie) => {
  const file = join(dir, clientFileName(recipe.flow, lang));
  writeFileSync(file, emitClient(recipe, lang, { source: 'x.link.yaml', verified: true }));
  const args = [file, ...Object.entries(params).flatMap(([name, value]) => [`--${name}`, value]), ...(cookie ? ['--cookie', cookie] : [])];
  const { code, stdout, stderr } = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const [program, given] = lang === 'ts' ? [process.execPath, args] : ['python3', ['-I', ...args]];
    execFile(program, given, (err, out, errors) => resolve({ code: err ? Number(err.code) : 0, stdout: out, stderr: errors }));
  });
  const paths = (writes: { method: string; url: string; status?: number }[]): Outcome['writes'] => writes.map(({ url, method, ...rest }) => ({ method, path: new URL(url).pathname, ...rest }));
  if (code === 0) {
    const result = JSON.parse(stdout) as { outputs: Record<string, unknown>; notes: string[]; writes: { method: string; url: string }[] };
    return { ok: true, outputs: result.outputs, notes: result.notes, writes: paths(result.writes) };
  }
  const reason = /^error: ([^]*?)\n(?:writes already sent|$)/m.exec(stderr)?.[1];
  if (code !== 1 || reason === undefined) throw new Error(`the ${lang} client broke: ${stderr}`);
  const sent = /^writes already sent: (\[.*\]) \(/m.exec(stderr)?.[1];
  return { ok: false, reason, outputs: {}, notes: [], writes: paths(sent ? (JSON.parse(sent) as { method: string; url: string }[]) : []) };
};

const ENGINES: Record<string, Engine> = { rastro: builtIn, typescript: client('ts'), python: client('py') };

/** A request as one line, with what is new on every run named. */
function line(r: Received): string {
  const boundary = /boundary=(\S+)/.exec(r.headers['content-type'] ?? '')?.[1];
  const body = (boundary ? r.text.replaceAll(boundary, 'B') : r.text).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<uuid>');
  return `${r.method} ${r.url}${body ? ` ${body}` : ''}`;
}

/** Headers that carry meaning; the rest name the HTTP library. */
const spoken = (r: Received): Record<string, unknown> =>
  Object.fromEntries(Object.entries(r.headers).filter(([name]) => /^(x-|authorization$|content-type$)/.test(name)).map(([name, value]) => [name, String(value).replace(/boundary=\S+/, 'boundary=B')]));

async function play(c: ReplayCase, engine: Engine): Promise<{ lines: string[]; headers: unknown[]; outcome: Outcome; complaint: string | undefined }> {
  site.serve(c.site(at));
  other.serve((_r, res) => void res.end('other'));
  const params = c.params?.(at) ?? {};
  // Through the file format, as a real one.
  const recipe = parseRecipe(stringifyRecipe({ flow: 'battery', flowHash: 'a'.repeat(64), params: Object.keys(params), ...c.recipe(at) }));
  const outcome = await engine(recipe, params, c.cookie);
  return { lines: site.log.map(line), headers: site.log.map(spoken), outcome, complaint: c.check?.(site.log, other.log, at) ?? undefined };
}

describe('the same recipe in the three engines', () => {
  test.each(REPLAY_CASES.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const played: Record<string, Awaited<ReturnType<typeof play>>> = {};
    for (const [name, engine] of Object.entries(ENGINES)) {
      const p = await play(c, engine);
      if (c.received) expect(p.lines, name).toEqual(c.received);
      expect(p.outcome, name).toMatchObject(c.outcome);
      if (c.outcome.writes) expect(p.outcome.writes, name).toEqual(c.outcome.writes);
      if (c.reason) expect(p.outcome.reason, name).toContain(c.reason);
      expect(p.complaint, name).toBeUndefined();
      played[name] = p;
    }
    if (c.networkError) for (const p of Object.values(played)) delete p.outcome.reason;
    expect(played['typescript']).toEqual(played['rastro']);
    expect(played['python']).toEqual(played['rastro']);
  });
});
