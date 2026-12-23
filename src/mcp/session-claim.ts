// Which browser session a client gets when it names none. Two agents that both
// said nothing used to share `default`: one navigated and the other's page
// changed under it.
//
// The first client keeps `default`, so the logins made there are still there
// tomorrow; one that arrives while it is taken gets `default-2`, and so on.
// Names are reused, not random, so each keeps its profile and none piles up on
// disk. Sharing is still one argument away: `session: "default"`.

import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDir, sessionPaths } from '../core/paths.ts';
import { commandLineOf, pidAlive } from '../core/process.ts';
import { RastroError } from '../core/types.ts';

const BASE = 'default';
const MAX_CLAIMS = 64;

/** Claims held by connections of this process (one HTTP server has many). */
const live = new Set<string>();

function claimFile(session: string): string {
  return join(sessionPaths(session).root, 'mcp.claim');
}

function holderAlive(file: string): boolean {
  let pid: number;
  let nonce: string;
  try {
    const [first = '', second = ''] = readFileSync(file, 'utf8').trim().split(' ');
    pid = Number(first);
    nonce = second;
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return live.has(nonce);
  if (!pidAlive(pid)) return false;
  const command = commandLineOf(pid);
  return command === undefined || /\bmcp\b/.test(command);
}

export class SessionClaim {
  private readonly nonce = randomBytes(8).toString('hex');
  private claimed: string | undefined;
  private announced = false;

  /** The session of this client, taken on first use: a client that only runs
   * routines or reads flood maps never occupies one. */
  name(): string {
    if (this.claimed !== undefined) return this.claimed;
    live.add(this.nonce);
    for (let n = 1; n <= MAX_CLAIMS; n++) {
      const session = n === 1 ? BASE : `${BASE}-${String(n)}`;
      if (this.take(session)) {
        this.claimed = session;
        return session;
      }
    }
    throw new RastroError('every default session is taken by another MCP client', 'pass session: "<name>"');
  }

  private take(session: string): boolean {
    const file = claimFile(session);
    ensurePrivateDir(sessionPaths(session).root);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(file, `${String(process.pid)} ${this.nonce}\n`, { flag: 'wx', mode: 0o600 });
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        if (holderAlive(file)) return false;
        rmSync(file, { force: true });
      }
    }
    return false;
  }

  /** What the first answer says about it; undefined afterwards. */
  announce(): string | undefined {
    if (this.announced || this.claimed === undefined) return undefined;
    this.announced = true;
    return this.claimed === BASE
      ? `session: ${BASE}`
      : `session: ${this.claimed} (another client is using "${BASE}"; pass session: "${BASE}" to share its browser)`;
  }

  release(): void {
    live.delete(this.nonce);
    if (this.claimed === undefined) return;
    try {
      if (readFileSync(claimFile(this.claimed), 'utf8').includes(this.nonce)) rmSync(claimFile(this.claimed), { force: true });
    } catch {
      // Already gone, or the session's directory is.
    }
    this.claimed = undefined;
  }
}
