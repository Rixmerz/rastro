// `--copy`: a private copy of a browser profile, so a session can start with
// the person's logins while their own browser stays open on the original.
//
// The original is only ever read. The copy holds live logins, so it exists for
// as long as the session's browser does: `removeProfileCopy` on close, and
// `sweepProfileCopies` for the ones a crash left behind.

import { constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { rastroHome, sessionPaths, type SessionPaths } from './paths.ts';
import { inspectLock, type ProfileBinding } from './profiles.ts';
import { commandLineOf, pidAlive } from './process.ts';
import { RastroError } from './types.ts';

/** What stays behind: what the browser rebuilds, what belongs to the running
 * one (locks, open tabs), the history, and what would act by itself in two
 * places at once: extensions, service workers (a queued background sync is a
 * write), and the registration push messages arrive at. */
const LEFT_OUT = new RegExp(
  `^(?:${[
    'Singleton.*', 'lockfile', 'LOCK', 'LOG(?:\\.old)?', '.*\\.tmp', 'DevToolsActivePort',
    'Sessions', 'Session Storage', '(?:Current|Last) (?:Session|Tabs)',
    '.*Cache', 'blob_storage', 'Crash.*', 'BrowserMetrics.*', 'Safe Browsing.*', 'optimization_guide.*',
    'History.*', 'Archived History.*', 'Favicons.*', 'Top Sites.*', 'Visited Links', 'Shortcuts.*', 'Network Action Predictor.*', 'DownloadMetadata',
    '(?:.* )?Extensions?(?: .*)?', 'Service Worker', 'GCM Store', 'Reporting and NEL.*', 'Sync Data',
  ].join('|')})$`,
  'i',
);

/** The databases a login lives in, checked after copying them from under a
 * running browser. */
const LOGIN_DATABASES = ['Cookies', join('Network', 'Cookies'), 'Login Data', 'Web Data'];
const COPY_TRIES = 4;

interface Marker {
  dir: string;
  pid: number;
  command?: string;
  cookies?: number;
  unsettled?: number;
}

export interface CopyNotes {
  /** Cookies in the copy that outlive a browser; a start drops the others. */
  cookies: number;
  /** Sites' stores that would not hold still, so may be incomplete. */
  unsettled: number;
}

const markerOf = (paths: SessionPaths): string => join(paths.root, 'profile-copy.json');
const nameOf = (paths: SessionPaths): string => `rastro-copy-${basename(paths.root)}`;

/** A Snap or Flatpak browser cannot read Rastro's directory, only its own. */
function placeFor(binding: ProfileBinding, paths: SessionPaths): string {
  return join(binding.confined === undefined ? paths.root : dirname(binding.userDataDir), nameOf(paths));
}

const missing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT';

async function copyOne(from: string, to: string): Promise<void> {
  try {
    await copyFile(from, to, constants.COPYFILE_FICLONE);
    await chmod(to, 0o600);
  } catch (err) {
    if (!missing(err)) throw err; // the browser deleted it meanwhile
  }
}

/** Links are left alone: nothing of a profile's own is one, and following one
 * would copy whatever it points at. */
async function copyTree(from: string, to: string): Promise<number> {
  const entries = await readdir(from, { withFileTypes: true }).catch((err: unknown) => {
    if (missing(err)) return [];
    throw err;
  });
  await mkdir(to, { recursive: true, mode: 0o700 });
  // A LevelDB, where sites keep their storage: its files only make sense together.
  const store = entries.some((e) => e.name === 'CURRENT');
  let unsettled = store ? await copyStore(from, to) : 0;
  for (const e of entries) {
    if (LEFT_OUT.test(e.name) || (store && e.isFile())) continue;
    if (e.isDirectory()) unsettled += await copyTree(join(from, e.name), join(to, e.name));
    else if (e.isFile()) await copyOne(join(from, e.name), join(to, e.name));
  }
  return unsettled;
}

async function copyStore(from: string, to: string): Promise<number> {
  const files = async (): Promise<string[]> => (await readdir(from, { withFileTypes: true }).catch(() => [])).filter((e) => e.isFile() && !LEFT_OUT.test(e.name)).map((e) => e.name).sort();
  let names: string[] = [];
  for (let i = 0; i < COPY_TRIES; i++) {
    for (const name of names) rmSync(join(to, name), { force: true });
    names = await files();
    const before = await stamp(from, names);
    for (const name of names) await copyOne(join(from, name), join(to, name));
    if ((await stamp(from, await files())) === before) return 0;
  }
  return 1;
}

/** Changes whenever one of those files does. */
async function stamp(dir: string, names: string[]): Promise<string> {
  return (await Promise.all(names.map((n) => stat(join(dir, n)).then((st) => `${n}:${String(st.size)}:${String(st.mtimeMs)}`, () => `${n}:-`)))).join(' ');
}

function databaseIsWhole(file: string): boolean {
  try {
    const db = new DatabaseSync(file);
    try {
      return Object.values(db.prepare('PRAGMA quick_check(1)').get() ?? {})[0] === 'ok';
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/** The running browser may write a database while it is being read, and holds a
 * lock that rules out asking SQLite for a backup. So: copy, see that nothing
 * moved meanwhile and that the copy is sound, or do it again. */
async function copyDatabase(from: string, to: string): Promise<void> {
  if (!existsSync(from)) return;
  for (let i = 0; i < COPY_TRIES; i++) {
    const names = ['', '-journal', '-wal'].map((suffix) => basename(from) + suffix);
    const before = await stamp(dirname(from), names);
    for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(to + suffix, { force: true });
    for (const suffix of ['', '-journal', '-wal']) await copyOne(from + suffix, to + suffix);
    if ((await stamp(dirname(from), names)) === before && databaseIsWhole(to)) return;
    await new Promise((resolve) => setTimeout(resolve, 100 * (i + 1)));
  }
  throw new RastroError(`${basename(from)} kept changing while it was copied`, 'try again in a moment');
}

/** Copies the profile of `binding` for this session and returns the binding
 * that points at the copy. */
export async function createProfileCopy(binding: ProfileBinding, paths: SessionPaths): Promise<ProfileBinding> {
  const dir = placeFor(binding, paths);
  // Written first: a crash in the middle of copying has to be found as well.
  removeProfileCopy(paths);
  const command = commandLineOf(process.pid);
  const marker: Marker = { dir, pid: process.pid, ...(command !== undefined ? { command } : {}) };
  writeFileSync(markerOf(paths), JSON.stringify(marker), { mode: 0o600 });
  try {
    const profile = join(binding.userDataDir, binding.profileDirectory);
    mkdirSync(dir, { mode: 0o700 });
    await copyOne(join(binding.userDataDir, 'Local State'), join(dir, 'Local State'));
    const unsettled = await copyTree(profile, join(dir, binding.profileDirectory));
    for (const db of LOGIN_DATABASES) await copyDatabase(join(profile, db), join(dir, binding.profileDirectory, db));
    dropStartupPages(join(dir, binding.profileDirectory, 'Preferences'));
    const copy = { ...binding, userDataDir: dir };
    writeFileSync(markerOf(paths), JSON.stringify({ ...marker, cookies: countLastingCookies(copy), unsettled } satisfies Marker), { mode: 0o600 });
    return copy;
  } catch (err) {
    removeProfileCopy(paths);
    if (err instanceof RastroError) throw err;
    throw new RastroError(`could not copy the ${binding.label} profile: ${(err as NodeJS.ErrnoException).code ?? String(err)}`, 'is there room on the disk, and may you read that profile?');
  }
}

/** The pages this person's browser opens at start would load, and could write,
 * before the write guard is in place. */
function dropStartupPages(preferences: string): void {
  if (!existsSync(preferences)) return;
  const prefs = JSON.parse(readFileSync(preferences, 'utf8')) as { session?: { restore_on_startup?: number; startup_urls?: string[] } };
  if (prefs.session === undefined) return;
  const OPENS_PAGES = new Set([4, 6]);
  if (OPENS_PAGES.has(prefs.session.restore_on_startup ?? 0)) delete prefs.session.restore_on_startup;
  delete prefs.session.startup_urls;
  writeFileSync(preferences, JSON.stringify(prefs), { mode: 0o600 });
}

function readMarker(paths: SessionPaths): Marker | undefined {
  try {
    const marker = JSON.parse(readFileSync(markerOf(paths), 'utf8')) as Marker;
    // About to be deleted with all it holds, so it has to be one of ours.
    return typeof marker.dir === 'string' && basename(marker.dir) === nameOf(paths) ? marker : undefined;
  } catch {
    return undefined;
  }
}

/** The session's copy, when it has one. */
export function currentProfileCopy(binding: ProfileBinding, paths: SessionPaths): ProfileBinding | undefined {
  const dir = readMarker(paths)?.dir;
  return dir !== undefined && existsSync(dir) ? { ...binding, userDataDir: dir } : undefined;
}

export function copyNotes(paths: SessionPaths): CopyNotes | undefined {
  const marker = readMarker(paths);
  return marker?.cookies === undefined ? undefined : { cookies: marker.cookies, unsettled: marker.unsettled ?? 0 };
}

export function removeProfileCopy(paths: SessionPaths): void {
  const marker = readMarker(paths);
  for (const dir of new Set([join(paths.root, nameOf(paths)), ...(marker ? [marker.dir] : [])])) {
    // The browser's last helpers may still be writing as they exit.
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  rmSync(markerOf(paths), { force: true });
}

/** Deletes the copies whose session is gone, and says which. */
export function sweepProfileCopies(dryRun = false): string[] {
  const root = join(rastroHome(), 'sessions');
  if (!existsSync(root)) return [];
  const swept: string[] = [];
  for (const session of readdirSync(root)) {
    let paths: SessionPaths;
    try {
      paths = sessionPaths(session);
    } catch {
      continue; // not a session directory
    }
    const marker = readMarker(paths);
    if (marker === undefined) continue;
    // After a reboot the pid may be anybody's.
    if (pidAlive(marker.pid) && commandLineOf(marker.pid) === marker.command) continue;
    // Its browser outlives a killed session by a moment, still writing.
    if (inspectLock(marker.dir).state === 'held') continue;
    try {
      if (!dryRun) removeProfileCopy(paths);
    } catch {
      continue; // the marker stays, so the next one tries again
    }
    swept.push(session);
  }
  return swept;
}

function countLastingCookies(copy: ProfileBinding): number {
  for (const file of [join('Network', 'Cookies'), 'Cookies']) {
    const path = join(copy.userDataDir, copy.profileDirectory, file);
    if (!existsSync(path)) continue;
    const db = new DatabaseSync(path);
    try {
      // Chromium counts microseconds since 1601.
      const now = (BigInt(Date.now()) + 11_644_473_600_000n) * 1000n;
      return Number(db.prepare('SELECT count(*) AS n FROM cookies WHERE is_persistent = 1 AND expires_utc > ?').get(now)?.n ?? 0);
    } catch {
      return 0;
    } finally {
      db.close();
    }
  }
  return 0;
}
