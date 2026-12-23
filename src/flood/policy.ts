// What a flood refuses to touch, what it types into a form, and robots.txt.
// Pure, so every rule here is unit-tested without a browser.

/** Session-ending, destructive, money-moving or operational names, English and
 * Spanish. Verbs, not nouns: «Métodos de pago» or «Deleted files» are screens. */
const DENY = new RegExp(
  [
    // session
    String.raw`\b(?:log|sign)[ -]?(?:me |you )?(?:out|off)\b|\bexit\b|\bend session\b|\bdisconnect\b`,
    String.raw`(?:cerrar|finalizar|terminar|salir de)\b.{0,12}\bsesi[oó]n|\bsalir\b|\bdesconect|\bdesconexi[oó]n`,
    // destructive
    String.raw`\b(?:delete|remove|destroy|erase|purge|wipe|trash|discard|void|revoke|disable|deactivate|terminate|suspend|ban|kick|unlink|unsubscribe|archive|leave (?:team|group|org\w*)|empty (?:cart|trash|bin)|clear (?:all|cart)|close (?:my )?account|cancel (?:my |the )?(?:account|subscription|order|booking|plan|reservation))\b`,
    String.raw`\b(?:eliminar|elimina|borrar|borra|quitar|anular|anula|descartar|vaciar|desactivar|deshabilitar|revocar|suspender|expulsar|desvincular|archivar|bloquear|restablecer|d[ae]r(?:me|se|te|le)? de baja|desuscrib\w*|cancelar (?:(?:mi|la|el) )?(?:cuenta|suscripci[oó]n|pedido|reserva|cita|plan|compra))\b|^baja$`,
    // money
    String.raw`\b(?:pay|checkout|place order|submit order|confirm (?:order|purchase|payment)|order now|buy|purchase|transfer|send money|donate|refund|withdraw|book now|upgrade)\b`,
    String.raw`\b(?:pagar|comprar|finalizar compra|realizar (?:el )?pedido|confirmar (?:el |la )?(?:pedido|compra|pago)|transferir|suscribir(?:me|se)|contratar|donar|reembolsar)\b`,
    // operations
    String.raw`\b(?:approve|reject|publish|deploy|rollback|restart|reset|shut ?down|run now|send to all)\b|\b(?:aprobar|rechazar|publicar|desplegar|reiniciar|apagar|ejecutar ahora|enviar a tod[oa]s)\b`,
  ].join('|'),
  'i',
);

/** The same intent said by a URL, an icon class or a handler: whole words only
 * (`/users/5/delete`, `?action=remove`, `fa-trash`), so `/deleted-items` and
 * `delete-icon.svg` files are not caught by a path that merely mentions it. */
const DENY_TOKEN =
  /^(?:logout|logoff|signout|log_?out|salir|desconectar|cerrarsesion|delete|destroy|remove|erase|purge|trash|eliminar|borrar|quitar|anular|vaciar|baja|unsubscribe|desuscribir|deactivate|desactivar|revoke|revocar|cancel|cancelar|archive|archivar|approve|aprobar|reject|rechazar|publish|publicar|deploy|checkout|pay|pagar|buy|comprar|purchase|addtocart|refund|restart|reiniciar)$/i;

function tokens(text: string): string[] {
  return text.replace(/([a-z])([A-Z])/g, '$1-$2').split(/[^\p{L}\d]+/u).filter(Boolean);
}

/** Why a GET to `url` must not be sent by a flood, or undefined. */
export function denyUrl(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url, 'http://x.test');
  } catch {
    return undefined;
  }
  const words = [...tokens(decodeSafe(u.pathname)), ...[...u.searchParams].flatMap(([k, v]) => [...tokens(k), ...tokens(v)])];
  for (let i = 0; i < words.length; i++) {
    if (DENY_TOKEN.test(words[i]!)) return words[i];
    const pair = `${words[i]!} ${words[i + 1] ?? ''}`.toLowerCase();
    if (/^(?:log out|log off|sign out|cerrar sesion|cart add|add cart|add to)$/.test(pair) && (pair !== 'add to' || words[i + 2]?.toLowerCase() === 'cart')) return pair;
  }
  return undefined;
}

export interface ControlHint {
  title: string;
  href: string;
  /** Classes and ids of the control and the icons inside it. */
  classes: string;
  handler: string;
  formAction: string;
}

/** The last look before pressing: what the name does not say. */
export function denyHint(h: ControlHint): string | undefined {
  if (DENY.test(h.title)) return `title «${h.title.slice(0, 40)}»`;
  for (const url of [h.href, h.formAction]) {
    const word = url === '' ? undefined : denyUrl(url);
    if (word !== undefined) return `url says ${word}`;
  }
  // `banner.remove()` is how a page closes its own notice.
  const word = [...tokens(h.classes), ...tokens(h.handler.replace(/\.remove\(\)|(?:class|token)\w*\.(?:add|remove|toggle)\([^)]*\)/gi, ''))].find((t) => DENY_TOKEN.test(t));
  return word === undefined ? undefined : `markup says ${word}`;
}

function decodeSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

export interface DenyRules {
  /** Extra name patterns (case-insensitive substrings) never activated. */
  skip: string[];
  /** Name substrings activated even when DENY matches. */
  include: string[];
}

/** Returns why an element must not be activated, or undefined. */
export function denyReason(name: string, rules: DenyRules): string | undefined {
  const lower = name.toLowerCase();
  if (rules.include.some((s) => s !== '' && lower.includes(s.toLowerCase()))) return undefined;
  if (rules.skip.some((s) => s !== '' && lower.includes(s.toLowerCase()))) return 'skip';
  if (DENY.test(name)) return 'denylist';
  return undefined;
}

/** Second-level labels under which a registrable domain takes three labels. */
const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'gob', 'ac', 'mil', 'nom']);

/** `a.b.shop.com.ar` → `shop.com.ar`. A heuristic, not the public suffix
 * list: good enough to tell "this site" from "somewhere else". */
export function registrableDomain(host: string): string {
  const bare = host.replace(/:\d+$/, '').toLowerCase();
  if (/^[\d.]+$/.test(bare) || !bare.includes('.')) return bare;
  const labels = bare.split('.');
  const take = labels.length >= 3 && SECOND_LEVEL.has(labels[labels.length - 2]!) && labels[labels.length - 1]!.length === 2 ? 3 : 2;
  return labels.slice(-take).join('.');
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** True when `url` leaves the flood's site, or is not a web page at all. */
export function isExternal(url: string, seedHost: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false; // relative: same site
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
  return registrableDomain(parsed.hostname) !== registrableDomain(seedHost);
}

/** Neutral values by input type. Never a secret: password fields are left
 * empty by the worker. */
export function fillerFor(inputType: string | undefined, name: string): string {
  const type = (inputType ?? 'text').toLowerCase();
  if (type === 'email' || /e-?mail|correo/i.test(name)) return 'flood@example.test';
  if (type === 'number' || type === 'range') return '1';
  if (type === 'tel' || /phone|tel[eé]fono/i.test(name)) return '5550100';
  if (type === 'url') return 'https://example.test';
  if (type === 'date') return '2026-01-01';
  if (type === 'time') return '12:00';
  if (type === 'datetime-local') return '2026-01-01T12:00';
  if (type === 'month') return '2026-01';
  if (type === 'week') return '2026-W01';
  if (type === 'color') return '#336699';
  if (type === 'search' || /search|buscar/i.test(name)) return 'test';
  return 'flood';
}

/** Disallow/Allow rules for `User-agent: *`, longest match wins, as Google
 * and RFC 9309 read them. Returns a predicate over a URL path. */
export function parseRobots(text: string): (path: string) => boolean {
  const rules: { allow: boolean; pattern: string }[] = [];
  let applies = false;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const field = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    if (field === 'user-agent') {
      if (!lastWasAgent) applies = false;
      if (value === '*') applies = true;
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!applies) continue;
    if ((field === 'disallow' || field === 'allow') && value !== '') rules.push({ allow: field === 'allow', pattern: value });
  }
  const toRegex = (pattern: string): RegExp => {
    const anchored = pattern.endsWith('$');
    const body = (anchored ? pattern.slice(0, -1) : pattern)
      .split('*')
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*');
    return new RegExp(`^${body}${anchored ? '$' : ''}`);
  };
  const compiled = rules.map((r) => ({ ...r, re: toRegex(r.pattern), len: r.pattern.length }));
  return (path: string) => {
    let best: { allow: boolean; len: number } | undefined;
    for (const r of compiled) {
      if (!r.re.test(path)) continue;
      if (!best || r.len > best.len || (r.len === best.len && r.allow)) best = { allow: r.allow, len: r.len };
    }
    return best?.allow ?? true;
  };
}
