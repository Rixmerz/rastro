// How far an MCP client may go, set on the command line that starts the server
// (`rastro mcp --allow-write shop.test`), where the model cannot reach. It is
// one more policy layer, next to the machine's and the person's files, plus two
// refusals that hold with no flag at all: opening writes to every site, and
// borrowing a browser profile nobody bound to the session.

import { resolve } from 'node:path';
import { expandHome } from '../core/files.ts';
import { loadBinding, OWN_PROFILE, resolveProfileRef, sameProfile } from '../core/profiles.ts';
import { sessionPaths } from '../core/paths.ts';
import { RastroError } from '../core/types.ts';
import { assertProfileAllowed, assertWithin, loadPolicy, mergePolicies, NO_POLICY, type Policy } from '../security/policy.ts';
import { parseRules } from '../security/rules.ts';

/** The flags of `rastro mcp`, as given. */
export interface McpLimits {
  allowWrite?: string[];
  allowHosts?: string[];
  allowUpload?: string[];
  allowFiles?: string[];
  profiles?: string[];
}

function layer(limits: McpLimits): Policy {
  const dirs = (list: string[]): string[] => list.map((d) => resolve(expandHome(d)));
  return {
    ...NO_POLICY,
    ...(limits.allowWrite ? { allowWrite: limits.allowWrite } : {}),
    ...(limits.allowHosts ? { allowHosts: limits.allowHosts } : {}),
    ...(limits.allowUpload ? { allowUpload: dirs(limits.allowUpload) } : {}),
    ...(limits.allowFiles ? { allowFiles: dirs(limits.allowFiles) } : {}),
    ...(limits.profiles ? { profiles: limits.profiles } : {}),
    sources: ['the flags of rastro mcp'],
  };
}

/** Fails at start, not at the first call, when a flag makes no sense. */
export function checkLimits(limits: McpLimits): void {
  parseRules(limits.allowWrite ?? [], '--allow-write');
  parseRules(limits.allowHosts ?? [], '--allow-hosts');
  loadPolicy();
}

/** The files' policy and the flags together. Read per call: the person may edit it meanwhile. */
export function limitsInForce(limits: McpLimits): Policy {
  return mergePolicies(loadPolicy(), layer(limits));
}

export interface OpenRequest {
  allowWrite?: string[];
  allowUpload?: string[];
  allowFiles?: string[];
  allowHosts?: string[];
  profile?: string;
}

/** What `rastro_open` may ask for. */
export function assertOpenAllowed(limits: McpLimits, session: string, asked: OpenRequest): void {
  const policy = limitsInForce(limits);
  assertWithin(policy, asked);
  if (asked.allowWrite?.includes('*') && policy.allowWrite === undefined) {
    throw new RastroError('allowWrite * needs a person', "name the sites, or have the person start the server with: rastro mcp --allow-write '*'");
  }
  if (asked.allowFiles !== undefined && asked.allowFiles.length > 0 && policy.allowFiles === undefined) {
    throw new RastroError('opening local files needs a person', `have the person start the server with: rastro mcp --allow-file ${asked.allowFiles.join(',')}`);
  }
  if (asked.profile === undefined || asked.profile.trim().toLowerCase() === OWN_PROFILE) return;
  const wanted = resolveProfileRef(asked.profile);
  if (sameProfile(loadBinding(sessionPaths(session)), wanted)) return;
  if (policy.profiles === undefined) {
    throw new RastroError(`borrowing the profile ${asked.profile} needs a person`, `have the person run: rastro profile use ${asked.profile} -s ${session}, or start the server with: rastro mcp --allow-profile ${asked.profile}`);
  }
  assertProfileAllowed(policy, `${wanted.browser}:${wanted.profileDirectory}`);
}
