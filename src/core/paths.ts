import { RastroError } from './types.ts';
import { createHash } from 'node:crypto';
import { mkdirSync, chmodSync, existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const SESSION_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function assertSessionName(name: string): string {
  if (!SESSION_NAME.test(name)) {
    throw new Error(`invalid session name "${name}": use letters, digits, _ or -`);
  }
  return name;
}

export function rastroHome(): string {
  return process.env.RASTRO_HOME ?? join(homedir(), '.local', 'share', 'rastro');
}

export function runtimeDir(): string {
  const base = process.env.XDG_RUNTIME_DIR;
  return base ? join(base, 'rastro') : join(rastroHome(), 'run');
}

/**
 * Where a flow named without a path lives: the repository's own `.rastro/flows`
 * when it exists, so flows land in git next to the code they drive, and the
 * user's config directory otherwise. Config and not `rastroHome()`, because
 * these are hand-authored source — `rastroHome()` holds what Rastro generated
 * and may delete.
 */
export function flowsDir(): string {
  const local = join(process.cwd(), '.rastro', 'flows');
  if (existsSync(local)) return local;
  return userFlowsDir();
}

/** Generated maps of `rastro flood`, one directory per flood name. Under
 * `rastroHome()`, not next to the flows: a map is output, rebuilt by running
 * the flood again, and it names the worker sessions whose traces it cites. */
export function floodsDir(): string {
  return join(rastroHome(), 'floods');
}

const FLOOD_NAME = /^[A-Za-z0-9_-]{1,40}$/;

export function floodDir(name: string): string {
  if (!FLOOD_NAME.test(name)) {
    throw new RastroError(`invalid flood name "${name}"`, 'use up to 40 letters, digits, _ or -');
  }
  return join(floodsDir(), name);
}

/** The user-level flows directory, whether or not a project one exists. */
export function userFlowsDir(): string {
  const base = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
  return join(base, 'rastro', 'flows');
}

/**
 * Where routines are looked for, in precedence order: `RASTRO_FLOWS`
 * (colon-separated) when set, otherwise the project's `.rastro/flows` when it
 * exists and then the user's. Unlike `flowsDir()` this reads both, because a
 * routine server started from a project should still see the user's routines.
 */
export function routineDirs(): string[] {
  const override = process.env.RASTRO_FLOWS;
  if (override !== undefined && override.trim() !== '') {
    return [...new Set(override.split(':').filter((d) => d.length > 0).map((d) => resolve(d)))];
  }
  const local = join(process.cwd(), '.rastro', 'flows');
  const dirs = existsSync(local) ? [local, userFlowsDir()] : [userFlowsDir()];
  return [...new Set(dirs)];
}

/** Machine-local routine bookkeeping (verification markers, last runs). Not
 * next to the flows: a marker committed to git would claim a run that happened
 * on someone else's machine. */
export function routinesStateDir(): string {
  return join(rastroHome(), 'routines');
}

/**
 * Resolves a `flow save`/`flow run` argument. Anything that looks like a path
 * (a separator, or a .yaml/.yml suffix) stays a path, so every existing
 * invocation keeps working; a bare name resolves under `flowsDir()`.
 */
export function resolveFlowRef(arg: string): string {
  if (arg.includes('/') || /\.ya?ml$/i.test(arg)) return resolve(arg);
  if (!FLOW_NAME.test(arg)) {
    throw new RastroError(`invalid flow name "${arg}"`, 'use letters, digits, dot, dash or underscore, or give a path');
  }
  return join(flowsDir(), `${arg}.yaml`);
}

export const FLOW_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Creates the directory (recursively) and restricts it to the owner. */
export function ensurePrivateDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

export interface SessionPaths {
  root: string;
  db: string;
  bodies: string;
  downloads: string;
  uploads: string;
  exports: string;
  out: string;
  profile: string;
  socket: string;
  pid: string;
  /** Cookie jar exported for HTTP replays of linked flows (mode 0600). */
  cookies: string;
  /** Which existing browser profile this session borrows, if any (see core/profiles.ts). */
  profileBinding: string;
  /** The user's saved tabs, copied aside while a borrowed profile is in use. */
  profileSessionsBackup: string;
}

export function sessionPaths(name: string): SessionPaths {
  assertSessionName(name);
  const root = join(rastroHome(), 'sessions', name);
  return {
    root,
    db: join(root, 'trace.db'),
    bodies: join(root, 'bodies'),
    downloads: join(root, 'downloads'),
    uploads: join(root, 'uploads'),
    exports: join(root, 'exports'),
    out: join(root, 'out'),
    profile: join(rastroHome(), 'profiles', name),
    socket: socketPath(name),
    pid: join(root, 'daemon.pid'),
    cookies: join(root, 'cookies.json'),
    profileBinding: join(root, 'profile.json'),
    profileSessionsBackup: join(root, 'profile-sessions-backup'),
  };
}

export function ensureSessionDirs(paths: SessionPaths): void {
  for (const dir of [paths.root, paths.bodies, paths.downloads, paths.uploads, paths.exports, paths.out, paths.profile]) {
    ensurePrivateDir(dir);
  }
  ensurePrivateDir(runtimeDir());
}

/** Where a session's daemon listens: a socket file, or on Windows, which has
 * none, a named pipe. Pipe names are global to the machine, so the runtime
 * directory (of one user, or one test) goes into the name. */
export function socketPath(name: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return join(runtimeDir(), `${name}.sock`);
  const scope = createHash('sha256').update(runtimeDir().toLowerCase()).digest('hex').slice(0, 16);
  return `\\\\.\\pipe\\rastro-${scope}-${name}`;
}

/** A pipe goes away with its process; a socket file has to be deleted. */
export function removeSocket(path: string): void {
  if (!path.startsWith('\\\\.\\pipe\\')) rmSync(path, { force: true });
}

// `sockaddr_un.sun_path` is 108 bytes on Linux and 104 on macOS, including the
// trailing NUL, so a longer path fails to bind/connect with a bare EINVAL that
// gives no clue where it came from. Check early and point at the fix.
export function maxSocketPathBytes(platform: NodeJS.Platform = process.platform): number {
  if (platform === 'win32') return 256;
  return platform === 'linux' ? 107 : 103;
}

export function assertSocketPathFits(socketPath: string, platform: NodeJS.Platform = process.platform): void {
  const bytes = Buffer.byteLength(socketPath, 'utf8');
  const max = maxSocketPathBytes(platform);
  if (bytes > max) {
    throw new RastroError(
      `session socket path is too long (${bytes} bytes, limit ${max}): ${socketPath}`,
      'set a shorter $XDG_RUNTIME_DIR or $RASTRO_HOME so the session socket path fits the platform Unix-socket limit',
    );
  }
}

/** A project's own settings for `rastro open` (config.ts). */
export const CONFIG_FILE = 'rastro.config.yaml';
