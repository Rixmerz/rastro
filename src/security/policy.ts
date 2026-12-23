// The limits a person sets outside the conversation. Everything else in Rastro
// is asked for by whoever drives it, usually a model reading pages that may
// want something from it; this file is the part that model cannot argue with.
//
// A policy only takes away: naming a host here never allows it, it says how
// far `--allow-write` may go. Several layers apply together (the machine's, the
// person's, the one a client was started with) and the strictest wins.

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { expandHome } from '../core/files.ts';
import { RastroError } from '../core/types.ts';
import { beyond, parseRules, parseSecretHosts } from './rules.ts';

export interface Policy {
  /** The most `--allow-write` may name. Absent: no ceiling. */
  allowWrite?: string[];
  /** The only places pages may talk to at all, reads included. Absent: anywhere. */
  allowHosts?: string[];
  /** The most `--allow-file` may name. */
  allowFiles?: string[];
  /** The most `--allow-upload` may name. */
  allowUpload?: string[];
  /** Browser profiles a session may borrow (`brave`, `chrome:Work`). `[]`: none. */
  profiles?: string[];
  eval: boolean;
  /** Printing stored credentials: every `--reveal`, and `secret get`. */
  reveal: boolean;
  replay: boolean;
  /** `trusted`: a routine runs only after a person approved its exact content. */
  routines: 'any' | 'trusted';
  /** Hold each write outside the allowlist until a person approves that one. */
  approveWrites: boolean;
  /** The only sites each stored secret may be typed into, by secret name. */
  secrets?: Record<string, string[]>;
  /** Where the limits came from, to tell the person what to edit. */
  sources: string[];
}

const PolicySchema = z.strictObject({
  allowWrite: z.array(z.string()).optional(),
  allowHosts: z.array(z.string()).optional(),
  allowFiles: z.array(z.string()).optional(),
  allowUpload: z.array(z.string()).optional(),
  profiles: z.array(z.string()).optional(),
  eval: z.boolean().optional(),
  reveal: z.boolean().optional(),
  replay: z.boolean().optional(),
  routines: z.enum(['any', 'trusted']).optional(),
  approveWrites: z.boolean().optional(),
  secrets: z.record(z.string(), z.array(z.string())).optional(),
});

export const NO_POLICY: Policy = { eval: true, reveal: true, replay: true, routines: 'any', approveWrites: false, sources: [] };

const MACHINE_POLICY = '/etc/rastro/policy.yaml';

/** The person's own policy file, whether or not it exists. */
export function userPolicyFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'rastro', 'policy.yaml');
}

/** Reads one layer. A policy that cannot be read is an error, never no policy. */
export function parsePolicy(text: string, source: string): Policy {
  const bad = (why: string): never => {
    throw new RastroError(`unusable policy ${source}: ${why}`, 'fix the file; nothing runs without knowing its limits');
  };
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    return bad((err as Error).message.split('\n')[0]!);
  }
  const parsed = PolicySchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return bad(`${issue.path.join('.') || 'file'}: ${issue.message}`);
  }
  const p = parsed.data;
  const dirs = (list: string[], key: string): string[] =>
    list.map((dir) => {
      const full = expandHome(dir);
      return isAbsolute(full) ? resolve(full) : bad(`${key}: "${dir}" must be an absolute path or start with ~/`);
    });
  try {
    parseRules(p.allowWrite ?? [], 'allowWrite');
    parseRules(p.allowHosts ?? [], 'allowHosts');
    for (const [name, hosts] of Object.entries(p.secrets ?? {})) parseSecretHosts(hosts, `secrets.${name}`);
  } catch (err) {
    return bad((err as Error).message);
  }
  return {
    ...(p.allowWrite ? { allowWrite: p.allowWrite } : {}),
    ...(p.allowHosts ? { allowHosts: p.allowHosts } : {}),
    ...(p.allowFiles ? { allowFiles: dirs(p.allowFiles, 'allowFiles') } : {}),
    ...(p.allowUpload ? { allowUpload: dirs(p.allowUpload, 'allowUpload') } : {}),
    ...(p.profiles ? { profiles: p.profiles } : {}),
    eval: p.eval ?? true,
    reveal: p.reveal ?? true,
    replay: p.replay ?? true,
    routines: p.routines ?? 'any',
    approveWrites: p.approveWrites ?? false,
    ...(p.secrets ? { secrets: p.secrets } : {}),
    sources: [source],
  };
}

/** What both lists allow: the entries of each that the other covers. */
function common(a: string[] | undefined, b: string[] | undefined, outside: (asked: string[], limit: string[]) => string[]): string[] | undefined {
  if (a === undefined || b === undefined) return a ?? b;
  const inside = (asked: string[], limit: string[]): string[] => {
    const out = new Set(outside(asked, limit));
    return asked.filter((entry) => !out.has(entry));
  };
  return [...new Set([...inside(a, b), ...inside(b, a)])];
}

/** Both layers at once: a list keeps what the two allow, a switch stays on only if both leave it on. */
export function mergePolicies(a: Policy, b: Policy): Policy {
  const merged: Policy = {
    eval: a.eval && b.eval,
    reveal: a.reveal && b.reveal,
    replay: a.replay && b.replay,
    routines: a.routines === 'trusted' || b.routines === 'trusted' ? 'trusted' : 'any',
    approveWrites: a.approveWrites || b.approveWrites,
    sources: [...a.sources, ...b.sources],
  };
  const lists = {
    allowWrite: common(a.allowWrite, b.allowWrite, beyond),
    allowHosts: common(a.allowHosts, b.allowHosts, beyond),
    allowFiles: common(a.allowFiles, b.allowFiles, dirsBeyond),
    allowUpload: common(a.allowUpload, b.allowUpload, dirsBeyond),
    profiles: common(a.profiles, b.profiles, (asked, limit) => asked.filter((ref) => !profileListed(ref, limit))),
  };
  for (const [key, value] of Object.entries(lists) as [keyof typeof lists, string[] | undefined][]) if (value !== undefined) merged[key] = value;
  const names = new Set([...Object.keys(a.secrets ?? {}), ...Object.keys(b.secrets ?? {})]);
  const hostsIn = (p: Policy, name: string): string[] | undefined => (p.secrets !== undefined && Object.hasOwn(p.secrets, name) ? p.secrets[name] : undefined);
  if (names.size > 0) merged.secrets = Object.fromEntries([...names].map((name) => [name, common(hostsIn(a, name), hostsIn(b, name), beyond)!]));
  return merged;
}

/**
 * The policy in force: the machine's, the person's and the one `RASTRO_POLICY`
 * names. The variable adds a layer instead of replacing the others, or setting
 * it would be a way out of them.
 */
export function loadPolicy(env: NodeJS.ProcessEnv = process.env, machineFile = MACHINE_POLICY): Policy {
  let policy = NO_POLICY;
  for (const file of [machineFile, userPolicyFile(env)]) {
    if (existsSync(file)) policy = mergePolicies(policy, readPolicy(file));
  }
  const extra = env.RASTRO_POLICY;
  if (extra) policy = mergePolicies(policy, readPolicy(resolve(extra)));
  return policy;
}

function readPolicy(file: string): Policy {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new RastroError(`unusable policy ${file}: ${(err as NodeJS.ErrnoException).code ?? 'unreadable'}`, 'fix the file; nothing runs without knowing its limits');
  }
  return parsePolicy(text, file);
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** The directories of `asked` that are not inside one of `limit`, links resolved. */
export function dirsBeyond(asked: readonly string[], limit: readonly string[] | undefined): string[] {
  if (limit === undefined) return [];
  const roots = limit.map(real);
  return asked.filter((dir) => {
    const path = real(dir);
    return !roots.some((root) => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`));
  });
}

function profileListed(ref: string, list: readonly string[]): boolean {
  const wanted = ref.trim().toLowerCase();
  return list.some((entry) => {
    const allowed = entry.trim().toLowerCase();
    return allowed === '*' || allowed === wanted || (!allowed.includes(':') && wanted.startsWith(`${allowed}:`));
  });
}

/** Tells whoever hit a limit that the way past it is a person, and where. */
export function policyError(policy: Policy, what: string): RastroError {
  const where = policy.sources.length > 0 ? policy.sources.join(', ') : 'the policy';
  return new RastroError(`${what}: not allowed by the policy`, `the limit is the person's to change, in ${where}; do not work around it`);
}

export interface Asked {
  allowWrite?: string[];
  allowHosts?: string[];
  allowFiles?: string[];
  allowUpload?: string[];
}

const ASKED_AS: Record<keyof Asked, string> = { allowWrite: 'writes to', allowHosts: 'pages talking to', allowFiles: 'opening files in', allowUpload: 'uploading from' };

/** Checks what was asked for against the ceiling: a malformed entry or one past it is an error. */
export function assertWithin(policy: Policy, asked: Asked): void {
  parseRules(asked.allowWrite ?? [], '--allow-write');
  parseRules(asked.allowHosts ?? [], '--allow-hosts');
  const past: Record<keyof Asked, string[]> = {
    allowWrite: beyond(asked.allowWrite ?? [], policy.allowWrite),
    allowHosts: beyond(asked.allowHosts ?? [], policy.allowHosts),
    allowFiles: dirsBeyond(asked.allowFiles ?? [], policy.allowFiles),
    allowUpload: dirsBeyond(asked.allowUpload ?? [], policy.allowUpload),
  };
  for (const [key, list] of Object.entries(past) as [keyof Asked, string[]][]) {
    if (list.length > 0) throw policyError(policy, `${ASKED_AS[key]} ${list.join(', ')}`);
  }
}

/** The part of a list Rastro adds on its own (the host a flow opens) that fits under the ceiling. */
export function clipWrites(policy: Policy, hosts: string[]): string[] {
  const out = new Set(beyond(hosts, policy.allowWrite));
  return hosts.filter((h) => !out.has(h));
}

/** `ref` is `browser:directory`, as resolved, so a display name cannot dodge the list. */
export function assertProfileAllowed(policy: Policy, ref: string): void {
  if (policy.profiles !== undefined && !profileListed(ref, policy.profiles)) throw policyError(policy, `borrowing the profile ${ref}`);
}

/** Why this call may not run at all, whatever the session's own settings. */
export function assertMethodAllowed(policy: Policy, method: string, params: Record<string, unknown>): void {
  if (method === 'eval' && !policy.eval) throw policyError(policy, 'eval');
  if (method === 'replay' && !policy.replay) throw policyError(policy, 'replay');
  // A saved session is every cookie in clear.
  if (method === 'stateExport' && !policy.reveal) throw policyError(policy, 'session export');
  if (params['reveal'] === true && !policy.reveal) throw policyError(policy, '--reveal');
}
