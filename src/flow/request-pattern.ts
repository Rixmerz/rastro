// Request patterns: "METHOD /path STATUS" where STATUS is a 3-digit code or
// a status class ("2xx"). Path may contain "*" as a glob wildcard. Imports
// nothing: `flow emit` copies this file into the clients it writes.

export interface RequestPattern {
  method: string;
  path: string;
  status: { exact?: number; klass?: 1 | 2 | 3 | 4 | 5 };
}

export function parseRequestPattern(pattern: string): RequestPattern {
  const parts = pattern.trim().split(/\s+/);
  if (parts.length !== 3) throw new Error(`invalid request pattern: ${pattern}`);
  const [method, path, statusToken] = parts as [string, string, string];

  const klassMatch = /^([1-5])xx$/.exec(statusToken);
  if (klassMatch) {
    return { method: method.toUpperCase(), path, status: { klass: Number(klassMatch[1]) as 1 | 2 | 3 | 4 | 5 } };
  }
  if (/^\d{3}$/.test(statusToken)) {
    return { method: method.toUpperCase(), path, status: { exact: Number(statusToken) } };
  }
  throw new Error(`invalid request pattern status: ${pattern}`);
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

export function pathnameOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

export function matchesRequestPattern(
  pattern: string,
  request: { method: string; url: string; status?: number },
): boolean {
  const parsed = parseRequestPattern(pattern);
  if (parsed.method !== request.method.toUpperCase()) return false;

  // A pattern with a query is matched against path and query: many APIs put
  // the operation there (`service.svc?action=GetItem`).
  let pathname = pathnameOf(request.url);
  if (parsed.path.includes('?')) {
    try {
      const u = new URL(request.url);
      pathname = u.pathname + u.search;
    } catch {
      // keep the bare path
    }
  }
  const pathMatches = parsed.path.includes('*') ? globToRegExp(parsed.path).test(pathname) : pathname === parsed.path;
  if (!pathMatches) return false;

  if (request.status === undefined) return false;
  if (parsed.status.exact !== undefined) return request.status === parsed.status.exact;
  return Math.floor(request.status / 100) === parsed.status.klass;
}
