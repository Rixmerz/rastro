// The TypeScript runtime of an emitted client: the very modules Rastro runs,
// joined into one text. Joining is safe because every module is imported by
// its plain names, and a test checks that no two declare the same one.

import { readFileSync } from 'node:fs';

/** In dependency order. */
const MODULES = [
  '../core/private-file', '../flow/json-path', '../flow/request-pattern',
  'runtime/types', 'runtime/text', 'runtime/template', 'runtime/checks', 'runtime/forms', 'runtime/extract', 'runtime/pages', 'runtime/lock', 'jar', 'runtime/replay', 'runtime/client',
];

export interface Bundle {
  /** `import` lines of Node's own modules. */
  imports: string;
  code: string;
  /** Names the code declares: the client's own function must not be one of them. */
  names: Set<string>;
}

function readModule(path: string): string {
  // Next to this file: `.ts` from the repo, `.js` from the published package.
  const extension = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  return readFileSync(new URL(`./${path}${extension}`, import.meta.url), 'utf8');
}

let cached: Bundle | undefined;

export function runtimeBundle(): Bundle {
  return (cached ??= assemble(readModule));
}

/** `read` returns a module's text: TypeScript from the repo, what tsc made of it from the package. */
export function assemble(read: (path: string) => string): Bundle {
  const node = new Map<string, Set<string>>();
  const parts = MODULES.map((path) => {
    const text = read(path).replace(/^import\s+(type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["'];\n/gm, (_all, type: string | undefined, names: string, from: string) => {
      if (type) return '';
      if (!from.startsWith('node:')) {
        // A module left out would only fail in the client, on the line that needs it.
        const name = from.replace(/^.*\//, '').replace(/\.[jt]s$/, '');
        if (!MODULES.some((m) => m.endsWith(`/${name}`) || m === name)) throw new Error(`${path} imports ${from}, which is not in the client's bundle`);
        return '';
      }
      const known = node.get(from) ?? new Set<string>();
      for (const name of names.split(',')) if (name.trim()) known.add(name.trim());
      node.set(from, known);
      return '';
    });
    return text.replace(/^export (?=(async function|function|const|class|interface|type) )/gm, '').replace(/^\/\/# sourceMappingURL=.*$/m, '').trim();
  });
  const code = parts.join('\n\n');
  const names = [...code.matchAll(/^(?:async )?(?:function|const|let|class|interface|type) ([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]!);
  const imported = [...node.values()].flatMap((n) => [...n]);
  return {
    imports: [...node].sort(([a], [b]) => a.localeCompare(b)).map(([from, set]) => `import { ${[...set].sort().join(', ')} } from '${from}';`).join('\n'),
    code,
    names: new Set([...names, ...imported]),
  };
}
