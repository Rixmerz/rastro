// Where a stored secret may be typed. The keyring only knows names, so a page
// that talks an agent into `--param q=secret:bank.password` would be handed the
// bank's password. Each name is therefore tied to the sites it belongs to, by a
// person, in a file next to the policy; the policy can tie it too, and then
// both have to agree.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ensurePrivateDir } from '../core/paths.ts';
import { writePrivateFile } from '../core/files.ts';
import { RastroError } from '../core/types.ts';
import { sanitize } from '../format/text.ts';
import { policyError, userPolicyFile, type Policy } from './policy.ts';
import { parseSecretHosts, requestAllowed } from './rules.ts';
import { assertVaultName } from './vault.ts';

/** A stored secret about to be used, and who asked for it. */
export interface VaultUse {
  entry: string;
  /** The flow names it itself (`from:`), instead of the caller passing `secret:…`. */
  declared: boolean;
}

export function secretHostsFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(userPolicyFile(env)), 'secret-hosts.json');
}

function readBindings(): Record<string, string[]> {
  const file = secretHostsFile();
  if (!existsSync(file)) return {};
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
    // No prototype: a secret called `constructor` has no hosts of its own.
    const out = Object.create(null) as Record<string, string[]>;
    for (const [name, hosts] of Object.entries(raw)) {
      if (!Array.isArray(hosts) || !hosts.every((h) => typeof h === 'string')) throw new Error(`${name}: not a list of hosts`);
      out[name] = hosts;
    }
    return out;
  } catch (err) {
    // Reading it as empty would turn every tied secret into a loose one.
    throw new RastroError(`unusable ${file}: ${(err as Error).message}`, 'fix the file, or remove it and tie the secrets again');
  }
}

/** The sites a person tied `entry` to, undefined when nobody did. */
export function boundHosts(entry: string): string[] | undefined {
  const bindings = readBindings();
  return Object.hasOwn(bindings, entry) ? bindings[entry] : undefined;
}

/** Refuses what cannot be a list of sites. */
export function assertSites(hosts: string[]): void {
  if (hosts.length === 0) throw new RastroError('--host needs at least one site', 'like --host shop.test');
  parseSecretHosts(hosts, '--host');
}

/**
 * Ties `entry` to `hosts`, in place of whatever it was tied to. There is no
 * way to untie one, and deleting the secret keeps the tie: it can only be too
 * strict for the next secret of that name.
 */
export function bindSecret(entry: string, hosts: string[]): void {
  assertVaultName(entry);
  assertSites(hosts);
  const file = secretHostsFile();
  ensurePrivateDir(dirname(file));
  writePrivateFile(file, `${JSON.stringify({ ...readBindings(), [entry]: hosts }, null, 2)}\n`, { replace: true });
}

/** The policy's own limits for one secret, if it has any. */
function policyHosts(policy: Policy, entry: string): string[] | undefined {
  return policy.secrets !== undefined && Object.hasOwn(policy.secrets, entry) ? policy.secrets[entry] : undefined;
}

/** The host of an address a person can read; page text otherwise. */
function placeName(url: string | undefined): string {
  return url !== undefined && URL.canParse(url) ? sanitize(new URL(url).host, 80) || 'a page without a site' : 'a page without a site';
}

/**
 * Throws unless the secret may be given to `url`, the page or request that is
 * about to receive it. A secret nobody tied to a site is only used where the
 * flow itself names it, and the answer is then a line telling to tie it.
 */
export function assertSecretFor(use: VaultUse, url: string | undefined, policy: Policy): string | undefined {
  const { entry } = use;
  const allowed = (hosts: string[]): boolean => url !== undefined && requestAllowed('GET', url, hosts);
  const limit = policyHosts(policy, entry);
  if (limit !== undefined && !allowed(limit)) throw policyError(policy, `giving the secret ${entry} to ${placeName(url)}`);
  const hosts = boundHosts(entry);
  if (hosts !== undefined) {
    if (allowed(hosts)) return undefined;
    throw new RastroError(`the secret ${entry} is for ${hosts.join(', ') || 'no site'}, not for ${placeName(url)}: not typed`, 'do not work around it: only the person changes where a secret may go (rastro secret bind)');
  }
  if (limit !== undefined) return undefined;
  const bind = `rastro secret bind ${entry} --host ${url !== undefined && URL.canParse(url) && new URL(url).host !== '' ? new URL(url).host : '<site>'}`;
  if (!use.declared) throw new RastroError(`the secret ${entry} is not tied to any site: not typed`, `the person can tie it: ${bind}`);
  return `the secret ${entry} is not tied to a site, so any flow can send it anywhere; tie it: ${bind}`;
}

/** The one way a stored secret gets an address: none. It would end in histories, logs and Referer headers. */
export function secretInAddress(entry: string): RastroError {
  return new RastroError(`the secret ${entry} would go in an address: refused`, 'addresses end up in histories and logs; put the secret in a field');
}
