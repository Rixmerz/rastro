// Session trace storage: schema, inserts, queries. See design.md decision 3.
//
// Every table stores the full record as a JSON blob in a `data` column;
// filterable fields are duplicated into plain columns and indexed for the
// queries below. `JSON.stringify` drops keys whose value is `undefined`, so
// an absent optional field round-trips as absent, never as `null`.
//
// Attribution changes after a row is written, so for events and requests the
// `action_id` and `bucket` columns are the truth and are laid over the blob on
// every read: reclassifying a row is one UPDATE, not a parse and a rewrite.

import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  ActionRecord,
  EventBucket,
  EventType,
  NewTraceEvent,
  RequestRecord,
  SessionRecord,
  SnapshotRecord,
  TraceEvent,
} from '../core/types.ts';

export interface EventQuery {
  actionId?: number;
  since?: number;
  until?: number;
  types?: EventType[];
  buckets?: EventBucket[];
  tabId?: string;
  limit?: number;
  offset?: number;
}

export interface RequestQuery {
  actionId?: number;
  since?: number;
  until?: number;
  buckets?: EventBucket[];
  tabId?: string;
  limit?: number;
}

interface ActionQuery {
  from?: number;
  to?: number;
  limit?: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS session (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  t INTEGER NOT NULL,
  type TEXT NOT NULL,
  action_id INTEGER,
  bucket TEXT,
  tab_id TEXT NOT NULL,
  request_id TEXT,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_t ON events(t);
CREATE INDEX IF NOT EXISTS idx_events_action ON events(action_id);
CREATE INDEX IF NOT EXISTS idx_events_bucket ON events(bucket);
CREATE INDEX IF NOT EXISTS idx_events_tab ON events(tab_id);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);

CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  cdp_id TEXT NOT NULL,
  t INTEGER NOT NULL,
  tab_id TEXT NOT NULL,
  action_id INTEGER,
  bucket TEXT,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_requests_cdp ON requests(cdp_id);
CREATE INDEX IF NOT EXISTS idx_requests_t ON requests(t);
CREATE INDEX IF NOT EXISTS idx_requests_action ON requests(action_id);
CREATE INDEX IF NOT EXISTS idx_requests_bucket ON requests(bucket);
CREATE INDEX IF NOT EXISTS idx_requests_tab ON requests(tab_id);

CREATE TABLE IF NOT EXISTS actions (
  id INTEGER PRIMARY KEY,
  data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  data TEXT NOT NULL
);
`;

interface WhereClause {
  sql: string;
  params: (number | string)[];
}

/** Shared WHERE builder for `events` (has `types`) and `requests` (does not). */
function buildWhere(opts: {
  actionId?: number;
  since?: number;
  until?: number;
  buckets?: EventBucket[];
  tabId?: string;
  types?: EventType[];
}): WhereClause {
  const clauses: string[] = [];
  const params: (number | string)[] = [];
  if (opts.actionId !== undefined) {
    clauses.push('action_id = ?');
    params.push(opts.actionId);
  }
  if (opts.since !== undefined) {
    clauses.push('t >= ?');
    params.push(opts.since);
  }
  if (opts.until !== undefined) {
    clauses.push('t <= ?');
    params.push(opts.until);
  }
  if (opts.tabId !== undefined) {
    clauses.push('tab_id = ?');
    params.push(opts.tabId);
  }
  if (opts.buckets && opts.buckets.length > 0) {
    clauses.push(`bucket IN (${opts.buckets.map(() => '?').join(', ')})`);
    params.push(...opts.buckets);
  }
  if (opts.types && opts.types.length > 0) {
    clauses.push(`type IN (${opts.types.map(() => '?').join(', ')})`);
    params.push(...opts.types);
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

function parseData<T>(row: Record<string, unknown> | undefined): T | null {
  return row ? (JSON.parse(row.data as string) as T) : null;
}

/** Writes are grouped into one transaction that stays open this long: a page
 * load is hundreds of them, and committing each one is what used to block the
 * daemon. A killed daemon loses at most this much of the trace. */
const COMMIT_MS = 50;

type Row = Record<string, unknown>;

function parseAttributed<T extends { actionId: number | null; bucket: EventBucket | null }>(row: Row): T {
  const rec = JSON.parse(row['data'] as string) as T;
  rec.actionId = row['action_id'] as number | null;
  rec.bucket = row['bucket'] as EventBucket | null;
  return rec;
}

function parseEvent(row: Row): TraceEvent {
  return { ...parseAttributed<TraceEvent>(row), id: Number(row['id']) };
}

export class TraceStore {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private commitTimer: ReturnType<typeof setTimeout> | undefined;
  /** The last snapshot stored, by content: an action's "before" is nearly
   * always the previous one's "after". */
  private lastSnapshot: { key: string; id: number } | undefined;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  static open(dbPath: string): TraceStore {
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL');
    // Safe with WAL: only a power cut can lose the last commits, never the file.
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec(SCHEMA);
    chmodSync(dbPath, 0o600);
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${dbPath}${suffix}`;
      if (existsSync(sidecar)) chmodSync(sidecar, 0o600);
    }
    return new TraceStore(db);
  }

  close(): void {
    this.flush();
    this.db.close();
  }

  /** Commits what is pending, for whoever reads the file from outside. */
  flush(): void {
    if (this.commitTimer === undefined) return;
    clearTimeout(this.commitTimer);
    this.commitTimer = undefined;
    this.db.exec('COMMIT');
  }

  private sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) {
      statement = this.db.prepare(text);
      this.statements.set(text, statement);
    }
    return statement;
  }

  /** Same, for a statement that writes: opens the group commit if there is none. */
  private write(text: string): StatementSync {
    if (this.commitTimer === undefined) {
      this.db.exec('BEGIN');
      this.commitTimer = setTimeout(() => this.flush(), COMMIT_MS);
    }
    return this.sql(text);
  }

  setSession(rec: SessionRecord): void {
    this.write('INSERT INTO session (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data',
      )
      .run(JSON.stringify(rec));
  }

  getSession(): SessionRecord | null {
    const row = this.sql('SELECT data FROM session WHERE id = 1').get();
    return parseData<SessionRecord>(row);
  }

  addEvent(e: NewTraceEvent): number {
    const { lastInsertRowid } = this.write(
      'INSERT INTO events (t, type, action_id, bucket, tab_id, request_id, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(e.t, e.type, e.actionId, e.bucket, e.tabId, e.requestId, JSON.stringify(e));
    return Number(lastInsertRowid);
  }

  setEventAttribution(ids: number[], actionId: number | null, bucket: EventBucket): void {
    const statement = this.write('UPDATE events SET action_id = ?, bucket = ? WHERE id = ?');
    for (const id of ids) statement.run(actionId, bucket, id);
  }

  /** Gives the given event types the verdict their request already has: a
   * response that lands after its action's window closed. */
  inheritAttribution(types: EventType[]): void {
    this.write(
      `UPDATE events SET action_id = r.action_id, bucket = r.bucket FROM requests AS r
       WHERE events.request_id = r.id AND events.bucket IS NULL AND r.bucket IS NOT NULL
         AND events.type IN (${types.map(() => '?').join(', ')})`,
    ).run(...types);
  }

  events(q: EventQuery = {}): TraceEvent[] {
    const { sql: where, params } = buildWhere(q);
    const args: (number | string)[] = [...params];
    let sql = `SELECT id, action_id, bucket, data FROM events ${where} ORDER BY t ASC, id ASC`;
    if (q.limit !== undefined) {
      sql += ' LIMIT ?';
      args.push(q.limit);
      if (q.offset !== undefined) {
        sql += ' OFFSET ?';
        args.push(q.offset);
      }
    } else if (q.offset !== undefined) {
      sql += ' LIMIT -1 OFFSET ?';
      args.push(q.offset);
    }
    return this.sql(sql)
      .all(...args)
      .map((row) => parseEvent(row));
  }

  countEvents(q: EventQuery = {}): number {
    const { sql: where, params } = buildWhere(q);
    const row = this.sql(`SELECT COUNT(*) as c FROM events ${where}`).get(...params);
    return Number(row?.c ?? 0);
  }

  nextRequestId(): string {
    return `r${this.nextSeq('request_seq')}`;
  }

  upsertRequest(r: RequestRecord): void {
    this.write(`INSERT INTO requests (id, cdp_id, t, tab_id, action_id, bucket, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           cdp_id = excluded.cdp_id, t = excluded.t, tab_id = excluded.tab_id,
           action_id = excluded.action_id, bucket = excluded.bucket, data = excluded.data`,
      )
      .run(r.id, r.cdpId, r.t, r.tabId, r.actionId, r.bucket, JSON.stringify(r));
  }

  getRequest(id: string): RequestRecord | null {
    const row = this.sql('SELECT action_id, bucket, data FROM requests WHERE id = ?').get(id);
    return row ? parseAttributed<RequestRecord>(row) : null;
  }

  /** Redirects reuse the CDP request id; the most recently inserted record wins. */
  getRequestByCdpId(cdpId: string): RequestRecord | null {
    const row = this.sql('SELECT action_id, bucket, data FROM requests WHERE cdp_id = ? ORDER BY t DESC, rowid DESC LIMIT 1')
      .get(cdpId);
    return row ? parseAttributed<RequestRecord>(row) : null;
  }

  requests(q: RequestQuery = {}): RequestRecord[] {
    const { sql: where, params } = buildWhere(q);
    const args: (number | string)[] = [...params];
    let sql = `SELECT action_id, bucket, data FROM requests ${where} ORDER BY t ASC, rowid ASC`;
    if (q.limit !== undefined) {
      sql += ' LIMIT ?';
      args.push(q.limit);
    }
    return this.sql(sql)
      .all(...args)
      .map((row) => parseAttributed<RequestRecord>(row));
  }

  setRequestAttribution(id: string, actionId: number | null, bucket: EventBucket): void {
    this.write('UPDATE requests SET action_id = ?, bucket = ? WHERE id = ?').run(actionId, bucket, id);
  }

  nextActionId(): number {
    return this.nextSeq('action_seq');
  }

  addAction(a: ActionRecord): void {
    this.write('INSERT INTO actions (id, data) VALUES (?, ?)').run(a.id, JSON.stringify(a));
  }

  updateAction(id: number, patch: Partial<Omit<ActionRecord, 'id'>>): void {
    const row = this.sql('SELECT data FROM actions WHERE id = ?').get(id);
    const existing = parseData<ActionRecord>(row);
    if (!existing) {
      throw new Error(`no action with id ${id}`);
    }
    const merged: ActionRecord = { ...existing, ...patch, id };
    this.write('UPDATE actions SET data = ? WHERE id = ?').run(JSON.stringify(merged), id);
  }

  getAction(id: number): ActionRecord | null {
    const row = this.sql('SELECT data FROM actions WHERE id = ?').get(id);
    return parseData<ActionRecord>(row);
  }

  /**
   * `from`/`to` bound the action id range (actions.id is the sort key used
   * everywhere else in this store). With `limit` and neither bound, returns
   * the last `limit` actions, still ascending.
   */
  actions(q: ActionQuery = {}): ActionRecord[] {
    if (q.limit !== undefined && q.from === undefined && q.to === undefined) {
      const rows = this.sql('SELECT data FROM actions ORDER BY id DESC LIMIT ?')
        .all(q.limit);
      return rows.reverse().map((row) => JSON.parse(row.data as string) as ActionRecord);
    }
    const clauses: string[] = [];
    const params: number[] = [];
    if (q.from !== undefined) {
      clauses.push('id >= ?');
      params.push(q.from);
    }
    if (q.to !== undefined) {
      clauses.push('id <= ?');
      params.push(q.to);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    let sql = `SELECT data FROM actions ${where} ORDER BY id ASC`;
    const args = [...params];
    if (q.limit !== undefined) {
      sql += ' LIMIT ?';
      args.push(q.limit);
    }
    return this.sql(sql)
      .all(...args)
      .map((row) => JSON.parse(row.data as string) as ActionRecord);
  }

  lastAction(): ActionRecord | null {
    const row = this.sql('SELECT data FROM actions ORDER BY id DESC LIMIT 1').get();
    return parseData<ActionRecord>(row);
  }

  /** Compressed, and not stored twice in a row: the same page seen again
   * returns the id it already has. */
  addSnapshot(s: Omit<SnapshotRecord, 'id'>): number {
    const content = JSON.stringify([s.tabId, s.url, s.title, s.tree]);
    const key = createHash('sha1').update(content).digest('base64');
    if (this.lastSnapshot?.key === key) return this.lastSnapshot.id;
    const { lastInsertRowid } = this.write('INSERT INTO snapshots (data) VALUES (?)').run(gzipSync(JSON.stringify(s), { level: 1 }));
    const id = Number(lastInsertRowid);
    this.lastSnapshot = { key, id };
    return id;
  }

  getSnapshot(id: number): SnapshotRecord | null {
    const data = this.sql('SELECT data FROM snapshots WHERE id = ?').get(id)?.['data'];
    if (data === undefined) return null;
    // Traces written before snapshots were compressed hold plain text.
    const text = typeof data === 'string' ? data : gunzipSync(data as Uint8Array).toString('utf8');
    return { ...(JSON.parse(text) as SnapshotRecord), id };
  }

  /** Bytes the trace really uses; pages freed by a prune are reused, not returned to the disk. */
  usedBytes(): number {
    const pragma = (name: string): number => Number(Object.values(this.sql(`PRAGMA ${name}`).get() ?? {})[0] ?? 0);
    return (pragma('page_count') - pragma('freelist_count')) * pragma('page_size');
  }

  /** The first action whose details are still stored, when older ones were pruned. */
  prunedBefore(): number | undefined {
    const row = this.sql('SELECT value FROM meta WHERE key = ?').get('pruned_before');
    return row ? Number(row['value']) : undefined;
  }

  /** Drops the traffic, events and snapshots older than an action. The
   * actions themselves stay: they are small, and they are the history. */
  pruneBefore(action: ActionRecord): void {
    this.write('DELETE FROM events WHERE t < ?').run(action.t0);
    this.write('DELETE FROM requests WHERE t < ?').run(action.t0);
    if (action.snapshotBefore !== undefined) this.write('DELETE FROM snapshots WHERE id < ?').run(action.snapshotBefore);
    this.write('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('pruned_before', action.id);
    this.flush();
  }

  /** Hashes of every response body the trace still refers to. */
  bodyHashes(): Set<string> {
    const rows = this.sql("SELECT DISTINCT json_extract(data, '$.bodyHash') AS hash FROM requests").all();
    return new Set(rows.map((r) => r['hash']).filter((h): h is string => typeof h === 'string'));
  }

  /** Gives the space freed by a prune back to the disk. Rewrites the file. */
  vacuum(): void {
    this.flush();
    this.db.exec('VACUUM');
  }

  private nextSeq(key: string): number {
    const row = this.sql('SELECT value FROM meta WHERE key = ?').get(key);
    const current = row ? Number(row.value) : 0;
    const next = current + 1;
    this.write('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, next);
    return next;
  }
}
