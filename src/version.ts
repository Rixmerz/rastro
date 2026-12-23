// package.json is the only place the version is written; it sits next to both
// `src/` (a clone) and `dist/` (the package).
import { readFileSync } from 'node:fs';

export const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
