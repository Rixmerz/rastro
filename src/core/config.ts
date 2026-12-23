// `rastro.config.yaml` next to a project: the settings its pages are tested
// with, so nobody retypes `--locale es-CL --timezone America/Santiago`.
//
// The file comes with a repository, that is, from whoever wrote it. It may
// change how a page looks, never what Rastro may do or where traffic goes:
// write permission, uploads, proxy, HTTP logins, page permissions, headers and
// profiles are for the command line of the person who runs it.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { describeIssues } from './params.ts';
import { RastroError } from './types.ts';

export const CONFIG_FILE = 'rastro.config.yaml';

const shape = {
  locale: z.string().optional(),
  timezone: z.string().optional(),
  geolocation: z.string().optional(),
  colorScheme: z.enum(['light', 'dark', 'no-preference']).optional(),
  userAgent: z.string().optional(),
  viewport: z.string().optional(),
  mobile: z.boolean().optional(),
};
const ConfigSchema = z.strictObject(shape);

/** What `open` starts a browser with when nobody says otherwise. */
export interface OpenDefaults {
  settings: Record<string, string>;
  viewport?: string;
  mobile?: boolean;
  /** Where they came from, to say so. */
  source: string;
}

const NOT_FROM_A_FILE = ['proxy', 'httpAuth', 'headers', 'permissions', 'allowWrite', 'allowUpload', 'profile', 'attach'];

export function loadOpenDefaults(cwd: string): OpenDefaults | undefined {
  const file = join(cwd, CONFIG_FILE);
  if (!existsSync(file)) return undefined;
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(file, 'utf8')) ?? {};
  } catch (err) {
    throw new RastroError(`${CONFIG_FILE} is not valid YAML: ${err instanceof Error ? err.message.split('\n')[0]! : ''}`, file, 'usage');
  }
  if (raw !== null && typeof raw === 'object') {
    const refused = Object.keys(raw).find((k) => NOT_FROM_A_FILE.includes(k));
    if (refused !== undefined) {
      throw new RastroError(`${CONFIG_FILE} cannot set ${refused}`, `a file that comes with a project may not decide that: pass it to rastro open (${file})`, 'usage');
    }
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new RastroError(`${CONFIG_FILE}: ${describeIssues(parsed.error, raw, Object.keys(shape))}`, `it takes: ${Object.keys(shape).join(', ')}`, 'usage');
  }
  const { viewport, mobile, ...settings } = parsed.data;
  return {
    settings: Object.fromEntries(Object.entries(settings).filter((e): e is [string, string] => e[1] !== undefined)),
    ...(viewport !== undefined ? { viewport } : {}),
    ...(mobile !== undefined ? { mobile } : {}),
    source: CONFIG_FILE,
  };
}
