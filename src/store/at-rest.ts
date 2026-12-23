// What stays on disk once a session is closed. While it is open the trace holds
// real values, because `flow link`, `replay` and `--reveal` need them; closing
// it takes out the passwords, cookies and tokens, and the bodies with them.

import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import { writePrivateFile } from '../core/files.ts';
import type { SessionPaths } from '../core/paths.ts';
import { RastroError, type RequestRecord, type RpcResult } from '../core/types.ts';
import { credentialsIn, maskBody, maskDeep, maskHeaders, maskText, maskUrlSecrets, SecretRegistry } from '../security/redact.ts';

/** `bodyMissing` of a request whose body went away with its session. */
const BODY_GONE = 'removed when the session was closed; rastro close --keep-raw keeps it';

export interface SealOptions {
  /** `mask` keeps them, with their credentials masked: a flood's map cites them. */
  bodies?: 'remove' | 'mask';
}

/** Refuses to send, or to learn from, a request that no longer is what was sent. */
export function assertRaw(rec: RequestRecord): void {
  if (rec.sealed) throw new RastroError(`${rec.id} is from before the session was closed, which took its credentials and bodies out`, 'do it again in this session, or close with --keep-raw next time');
}

function headerOf(headers: Record<string, string> | undefined, name: string): string | undefined {
  return Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
}

/** What a server or a page sent, null when it is not text. */
function readText(file: string): string | null {
  if (!existsSync(file)) return null;
  const buf = readFileSync(file);
  return buf.includes(0) ? null : buf.toString('utf8');
}

function seal(db: DatabaseSync, paths: SessionPaths, opts: SealOptions): void {
  const secrets = new SecretRegistry();
  const known = join(paths.root, 'secrets');
  if (existsSync(known)) for (const line of readFileSync(known, 'utf8').split('\n')) secrets.add(line);

  const rows = (table: string): { id: number | string; data: unknown }[] => db.prepare(`SELECT id, data FROM ${table}`).all() as never;
  const requests = rows('requests').map(({ id, data }) => ({ id, rec: JSON.parse(data as string) as RequestRecord }));
  // A cookie or a token is a secret in every place it turns up in, not only in
  // the header or the field that gave it away: collect them all, then mask.
  const types = new Map<string, string | undefined>();
  for (const { rec } of requests) {
    const texts = rec.postData === undefined ? [] : [rec.postData];
    if (rec.bodyHash !== undefined && !types.has(rec.bodyHash)) {
      types.set(rec.bodyHash, rec.mimeType);
      texts.push(readText(join(paths.bodies, rec.bodyHash)) ?? '');
    }
    for (const value of credentialsIn({ headers: [rec.requestHeaders, rec.responseHeaders ?? {}], texts, urls: [rec.url] })) secrets.add(value);
  }

  /** As JSON, without the known secrets. The whole text is looked at first: most rows hold none. */
  const clean = (value: unknown): string => {
    const json = JSON.stringify(value);
    return secrets.mask(json) === json ? json : JSON.stringify(maskDeep(value, (t) => secrets.mask(t), { numbers: false }));
  };
  const looks = <T>(value: T): T => maskDeep(value, (t) => maskText(maskBody(t, undefined, false)), { numbers: false });

  const update = db.prepare('UPDATE requests SET data = ? WHERE id = ?');
  for (const { id, rec } of requests) {
    const { requestHeaders, responseHeaders, postData, bodyHash, ...rest } = rec;
    const out: RequestRecord = { ...looks(rest), requestHeaders: looks(maskHeaders(requestHeaders, false)), sealed: true };
    if (responseHeaders) out.responseHeaders = looks(maskHeaders(responseHeaders, false));
    if (postData !== undefined) out.postData = maskBody(secrets.mask(postData), headerOf(requestHeaders, 'content-type'), false);
    if (bodyHash !== undefined) {
      if (opts.bodies === 'mask') out.bodyHash = bodyHash;
      else out.bodyMissing = BODY_GONE;
    }
    update.run(clean(out), id);
  }

  const updateEvent = db.prepare('UPDATE events SET data = ? WHERE id = ?');
  for (const { id, data } of rows('events')) updateEvent.run(clean(looks(JSON.parse(data as string))), id);
  const updateAction = db.prepare('UPDATE actions SET data = ? WHERE id = ?');
  for (const { id, data } of rows('actions')) updateAction.run(clean(looks(JSON.parse(data as string))), id);

  // One at a time: each is a whole page.
  const readSnapshot = db.prepare('SELECT data FROM snapshots WHERE id = ?');
  const updateSnapshot = db.prepare('UPDATE snapshots SET data = ? WHERE id = ?');
  for (const { id } of db.prepare('SELECT id FROM snapshots').all() as { id: number }[]) {
    const data = readSnapshot.get(id)!['data'];
    const json = typeof data === 'string' ? data : gunzipSync(data as Uint8Array).toString('utf8');
    const tidy = (text: string): string => maskUrlSecrets(secrets.mask(text));
    if (tidy(json) !== json) updateSnapshot.run(gzipSync(JSON.stringify(maskDeep(JSON.parse(json), tidy, { numbers: false })), { level: 1 }), id);
  }

  if (opts.bodies !== 'mask' || !existsSync(paths.bodies)) return;
  for (const hash of readdirSync(paths.bodies)) {
    const file = join(paths.bodies, hash);
    const body = readText(file);
    if (body === null) continue;
    const masked = secrets.mask(maskBody(body, types.get(hash), false));
    if (masked !== body) writePrivateFile(file, masked, { replace: true });
  }
}

/**
 * Takes the credentials out of a closed session's files. Nothing else may have
 * its trace open. The list of known secrets goes last: until everything else is
 * clean, it is what a second try would need.
 */
export function sealTrace(paths: SessionPaths, opts: SealOptions = {}): void {
  if (existsSync(paths.db)) {
    const db = new DatabaseSync(paths.db);
    try {
      // Freed pages are overwritten instead of just forgotten.
      db.exec('PRAGMA secure_delete = ON');
      db.exec('BEGIN IMMEDIATE');
      try {
        seal(db, paths, opts);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      db.exec('VACUUM');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }
  }
  if (opts.bodies !== 'mask' && existsSync(paths.bodies)) for (const f of readdirSync(paths.bodies)) rmSync(join(paths.bodies, f), { force: true });
  rmSync(join(paths.root, 'secrets'), { force: true });
}

/** Whether a stopped session still holds what `sealTrace` takes out. */
export function isRaw(paths: SessionPaths): boolean {
  if (existsSync(join(paths.root, 'secrets'))) return true;
  if (!existsSync(paths.db)) return false;
  const db = new DatabaseSync(paths.db, { readOnly: true });
  try {
    return db.prepare("SELECT 1 FROM requests WHERE json_extract(data, '$.sealed') IS NULL LIMIT 1").get() !== undefined;
  } finally {
    db.close();
  }
}

/** The last word of a session: what was done with the credentials its trace held. */
export function closeTrace(paths: SessionPaths, opts: SealOptions & { keepRaw?: boolean } = {}): RpcResult {
  const raw = isRaw(paths);
  if (!raw) return { text: 'closed', data: { closed: true } };
  if (opts.keepRaw) return { text: 'closed · its trace keeps passwords, cookies and tokens on this disk; rastro close again takes them out', data: { closed: true, raw: true } };
  try {
    sealTrace(paths, opts);
  } catch (err) {
    return { text: `closed · its trace still holds passwords, cookies and tokens: ${(err as Error).message}; rastro close tries again`, data: { closed: true, raw: true } };
  }
  return { text: `closed · passwords, cookies, tokens${opts.bodies === 'mask' ? '' : ' and bodies'} taken out of its trace`, data: { closed: true, raw: false } };
}
