// The same vault on macOS: entries in the login keychain through `security`,
// Apple's own command. Each is a generic password of service "rastro" whose
// account is the entry's name.

import { spawnSync } from 'node:child_process';
import { RastroError } from '../core/types.ts';

const SERVICE = 'rastro';
/** `security` exits with this when the item is not there. */
const NOT_FOUND = 44;

export interface Vault {
  set(name: string, value: string): void;
  get(name: string): string | null;
  list(): string[];
  remove(name: string): boolean;
}

/** `password: "text"`, or `password: 0x68C3AD  "h\303\255"` when it has
 * anything but printable ASCII. `-w` prints either without saying which. */
export function parsePassword(stderr: string): string | undefined {
  const line = stderr.split('\n').find((l) => l.startsWith('password:'));
  if (line === undefined) return undefined;
  const hex = /^password: 0x([0-9A-Fa-f]*)/.exec(line);
  if (hex) return Buffer.from(hex[1]!, 'hex').toString('utf8');
  return /^password: "(.*)"$/.exec(line)?.[1] ?? '';
}

/** Names of our entries in `security dump-keychain`, which never prints a
 * password unless asked to. */
export function parseDump(dump: string): string[] {
  const names = new Set<string>();
  for (const item of dump.split(/^keychain: /m)) {
    if (!/^\s*"svce"<blob>="rastro"$/m.test(item)) continue;
    const account = /^\s*"acct"<blob>="(.+)"$/m.exec(item)?.[1];
    if (account !== undefined) names.add(account);
  }
  return [...names].sort();
}

export class Keychain implements Vault {
  private readonly tool: string;

  constructor(tool = '/usr/bin/security') {
    this.tool = tool;
  }

  private run(args: string[], input?: string): { code: number; stdout: string; stderr: string } {
    const res = spawnSync(this.tool, args, { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (res.error) throw new RastroError(`${this.tool} failed: ${res.error.message}`);
    return { code: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
  }

  private refuse(what: string, stderr: string): never {
    throw new RastroError(what, stderr.trim().split('\n').at(-1) || 'is the login keychain unlocked? (security unlock-keychain)');
  }

  set(name: string, value: string): void {
    // As hex and through stdin (`-i` reads commands from it): on the command
    // line every process of the machine could read it. The entry's name was
    // already limited to characters that need no quoting.
    const hex = Buffer.from(value, 'utf8').toString('hex');
    const { code, stderr } = this.run(['-i'], `add-generic-password -U -s ${SERVICE} -a ${name} -l "rastro: ${name}" -X ${hex}\n`);
    // `security -i` exits 0 even when the command inside failed.
    if (code !== 0 || this.get(name) !== value) this.refuse(`could not store «${name}»`, stderr);
  }

  get(name: string): string | null {
    const { code, stderr } = this.run(['find-generic-password', '-s', SERVICE, '-a', name, '-g']);
    if (code === NOT_FOUND) return null;
    if (code !== 0) this.refuse('the keychain is not reachable', stderr);
    return parsePassword(stderr) ?? null;
  }

  list(): string[] {
    const { code, stdout, stderr } = this.run(['dump-keychain']);
    if (code !== 0) this.refuse('the keychain is not reachable', stderr);
    return parseDump(stdout);
  }

  remove(name: string): boolean {
    return this.run(['delete-generic-password', '-s', SERVICE, '-a', name]).code === 0;
  }
}

/** The keychain when this machine has one. `RASTRO_SECRET_TOOL` still wins:
 * someone on macOS may run libsecret on purpose. */
export function keychainVault(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Vault | undefined {
  if (env.RASTRO_SECURITY_TOOL !== undefined) return new Keychain(env.RASTRO_SECURITY_TOOL);
  return platform === 'darwin' && env.RASTRO_SECRET_TOOL === undefined ? new Keychain() : undefined;
}
