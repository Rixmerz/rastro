// How far an MCP client may go, set on the command line that starts the server
// (`rastro mcp --allow-write shop.test`), where the model cannot reach. It is
// one more policy layer, next to the machine's and the person's files, plus two
// refusals that hold with no flag at all: opening writes to every site, and
// borrowing a browser profile nobody bound to the session.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expandHome } from '../core/files.ts';
import { loadBinding, OWN_PROFILE, resolveProfileRef, sameProfile } from '../core/profiles.ts';
import { FLOW_NAME, resolveFlowRef, sessionPaths } from '../core/paths.ts';
import { parseProxy } from '../core/proxy.ts';
import { RastroError } from '../core/types.ts';
import { assertProfileAllowed, assertWithin, loadPolicy, mergePolicies, NO_POLICY, policyError, type Policy } from '../security/policy.ts';
import { parseSecretRef } from '../security/vault.ts';
import { resolveAttach } from '../engine/attach.ts';
import { navigationHosts, parseFlow } from '../flow/format.ts';
import { sanitize } from '../format/text.ts';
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
  copy?: boolean;
  attach?: string;
  settings?: { proxy?: string; httpAuth?: string };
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
  const { proxy, httpAuth } = asked.settings ?? {};
  // Every host the pages talk to is reached through it, so it counts as one.
  if (proxy && proxy.toLowerCase() !== 'none') assertWithin(policy, { allowHosts: [new URL(parseProxy(proxy).server).hostname] });
  // The site that would receive it is of the model's choosing.
  if (httpAuth !== undefined && parseSecretRef(httpAuth.slice(httpAuth.indexOf(':') + 1)) !== null) {
    throw new RastroError('using a stored secret to log in needs a person', `have the person run: rastro -s ${session} open <url> --http-auth ${sanitize(httpAuth, 80)}`);
  }
  if (asked.attach !== undefined) {
    const { ref } = resolveAttach(asked.attach);
    if (policy.profiles === undefined) {
      throw new RastroError("working in the person's open browser needs a person", `have the person start the server with: rastro mcp --allow-profile ${ref.includes(' ') ? "'*'" : ref}`);
    }
    assertProfileAllowed(policy, ref);
  }
  if (asked.profile === undefined || asked.profile.trim().toLowerCase() === OWN_PROFILE) return;
  const wanted = resolveProfileRef(asked.profile);
  const bound = loadBinding(sessionPaths(session));
  if (sameProfile(bound, wanted) && (!bound?.copy || asked.copy)) return;
  if (sameProfile(bound, wanted) && policy.profiles === undefined) throw new RastroError('the person bound a copy of that profile, not the profile', 'open it with copy');
  if (policy.profiles === undefined) {
    throw new RastroError(`borrowing the profile ${asked.profile} needs a person`, `have the person run: rastro profile use ${asked.profile} -s ${session}, or start the server with: rastro mcp --allow-profile ${asked.profile}`);
  }
  assertProfileAllowed(policy, `${wanted.browser}:${wanted.profileDirectory}`);
}

export interface FlowRequest {
  op: 'save' | 'run';
  name: string;
  params?: Record<string, string>;
}

/** What `rastro_flow` may run: the person's saved flows, on sites within the
 * limits, with no secret the caller names. A flow that has to use one is a
 * routine, which declares it. */
export function assertFlowAllowed(limits: McpLimits, asked: FlowRequest): void {
  if (!FLOW_NAME.test(asked.name)) throw new RastroError('rastro_flow takes a plain flow name, not a path', undefined, 'usage');
  if (asked.op === 'save') return;
  const policy = limitsInForce(limits);
  if (policy.routines === 'trusted') throw policyError(policy, 'running a flow that is not a trusted routine');
  const secret = Object.entries(asked.params ?? {}).find(([, value]) => parseSecretRef(value) !== null);
  if (secret !== undefined) throw new RastroError(`param ${sanitize(secret[0], 40)}: a stored secret can only be used by a routine that declares it`, 'have the person run the flow, or make it a routine');
  const flow = parseFlow(readFileSync(resolveFlowRef(asked.name), 'utf8'));
  // With no browser open, running it opens one that may write to its site.
  assertWithin(policy, { allowWrite: navigationHosts(flow.steps, asked.params ?? {}) });
}
