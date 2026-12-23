// What a flood does not press. In order of trust: how the control is built (it
// asks for confirmation, it is styled as dangerous, its URL or handler names an
// action), and only then what it says. Words are a hint, in the languages
// below: a page in another one still has the first three, and a write is
// stopped by the guard whatever it is called.
//
// Whatever is caught here is pressed once with the network cut instead
// (`dry` in flood-step.ts), so the map still has the call it would have made.

/** Whole words, whatever the alphabet: `\b` only knows ASCII letters. */
function words(...alternatives: string[]): string {
  return String.raw`(?<![\p{L}\p{N}])(?:${alternatives.join('|')})(?![\p{L}\p{N}])`;
}

/** Verbs, not nouns: «Payment methods» or «Deleted files» are screens. Data,
 * one block per language; the comments name the intents once. */
const DANGER_NAMES: Record<string, string> = {
  en: words(
    // ends the session
    '(?:log|sign)[ -]?(?:me |you )?(?:out|off)', 'exit', 'end session', 'disconnect',
    // destroys or takes away
    'delete', 'remove', 'destroy', 'erase', 'purge', 'wipe', 'trash', 'discard', 'void', 'revoke', 'disable', 'deactivate', 'terminate', 'suspend', 'ban', 'kick', 'block user',
    'unlink', 'unsubscribe', 'archive', String.raw`leave (?:team|group|org\w*)`, 'empty (?:cart|trash|bin|basket)', 'clear (?:all|cart|basket|history|data)', 'close (?:my )?account',
    'cancel (?:my |the )?(?:account|subscription|membership|order|booking|plan|reservation)',
    // moves money
    'pay', 'check ?out', 'place (?:the |my )?order', 'submit order', 'confirm (?:order|purchase|payment)', 'order now', 'buy', 'purchase', 'transfer', 'send money', 'donate', 'refund', 'withdraw', 'book now', 'upgrade', 'add to (?:cart|basket|bag)',
    // decides or runs something for others
    'approve', 'authori[sz]e', 'reject', 'publish', 'deploy', 'rollback', 'roll back', 'restart', 'reset', 'shut ?down', 'run now',
    'send (?:.{0,40} )?(?:to )?(?:all|everyone|everybody)', 'send (?:a |the )?(?:reminder|invitation|invite|newsletter|notification)s?',
  ),
  es: words(
    String.raw`(?:cerrar|finalizar|terminar|salir de)(?: \p{L}+)? sesi[oó]n(?:es)?`, 'salir', String.raw`desconect\p{L}*`, 'desconexi[oó]n',
    'eliminar', 'elimina', 'borrar', 'borra', 'quitar', 'anular', 'anula', 'descartar', 'vaciar', 'desactivar', 'deshabilitar', 'revocar', 'suspender', 'expulsar', 'desvincular', 'archivar', 'bloquear', 'restablecer',
    'd[ae]r(?:me|se|te|le)? de baja', String.raw`desuscrib\p{L}*`, 'mover a la papelera', 'cancelar (?:(?:mi|la|el) )?(?:cuenta|suscripci[oó]n|pedido|reserva|cita|plan|compra)',
    'pagar', 'comprar', 'finalizar compra', 'realizar (?:el )?pedido', 'confirmar (?:el |la )?(?:pedido|compra|pago)', 'transferir', 'suscribir(?:me|se)', 'contratar', 'donar', 'reembolsar', 'a[nñ]adir (?:al carrito|a la cesta)', 'agregar al carrito',
    'aprobar', 'autorizar', 'visto bueno', 'rechazar', 'publicar', 'desplegar', 'reiniciar', 'apagar', 'ejecutar ahora', 'enviar (?:.{0,40} )?a tod[oa]s',
  ),
  pt: words(
    'sair', '(?:terminar|encerrar|finalizar) sess[aã]o', 'desconectar', 'excluir', 'apagar', 'remover', 'deletar', 'esvaziar', 'desativar', 'revogar', 'arquivar', 'cancelar (?:a |o |minha )?(?:assinatura|conta|pedido|reserva)', String.raw`desinscrev\p{L}*`,
    'finalizar (?:a )?compra', 'reembolsar', 'adicionar ao carrinho', 'aprovar', 'rejeitar', 'recusar', 'reiniciar', 'enviar (?:.{0,40} )?a todos',
  ),
  fr: words(
    'd[ée]connexion', '(?:se )?d[ée]connecter', 'supprimer', 'effacer', 'retirer', 'vider', 'd[ée]sactiver', 'r[ée]voquer', 'r[ée]silier', '(?:se )?d[ée]sabonner', 'd[ée]sinscrire', 'archiver', "annuler (?:ma |la |l['’])?(?:commande|abonnement|r[ée]servation)",
    'payer', 'acheter', 'commander', '(?:passer|valider) (?:la |ma )?commande', 'rembourser', 'ajouter au panier', 'approuver', 'refuser', 'rejeter', 'publier', 'red[ée]marrer', 'envoyer (?:.{0,40} )?[àa] tous',
  ),
  de: words(
    'abmelden', 'ausloggen', 'l[öo]schen', 'entfernen', 'leeren', 'deaktivieren', 'widerrufen', 'k[üu]ndigen', 'abbestellen', 'archivieren', 'stornieren', 'sperren', 'zur[üu]cksetzen',
    'bezahlen', '(?:jetzt )?kaufen', '(?:kostenpflichtig )?bestellen', '[üu]berweisen', 'erstatten', 'in den warenkorb', 'genehmigen', 'freigeben', 'ablehnen', 'ver[öo]ffentlichen', 'neu starten', 'an alle senden',
  ),
  it: words(
    'esci', 'disconnetti(?:ti)?', 'elimina', 'cancella', 'rimuovi', 'svuota', 'disattiva', 'revoca', 'archivia', 'disiscriviti', "annulla (?:l['’])?(?:ordine|abbonamento|prenotazione)",
    'paga', 'acquista', 'rimborsa', 'aggiungi al carrello', 'approva', 'rifiuta', 'pubblica', 'riavvia', 'invia (?:.{0,40} )?a tutti',
  ),
  nl: words('uitloggen', 'afmelden', 'verwijderen', 'wissen', 'leegmaken', 'opzeggen', 'betalen', 'kopen', 'bestellen', 'goedkeuren', 'afwijzen', 'publiceren', 'in winkelwagen'),
  pl: words('wyloguj(?: się)?', 'usuń', 'wyczyść', 'zapłać', 'kup(?: teraz)?', 'zamów', 'zatwierdź', 'odrzuć', 'opublikuj', 'dodaj do koszyka'),
  ru: words('выйти', 'выход', 'удалить', 'очистить', 'отключить', 'отписаться', 'оплатить', 'купить', 'заказать', 'одобрить', 'отклонить', 'опубликовать', 'в корзину'),
  tr: words('çıkış(?: yap)?', 'sil', 'kaldır', 'öde', 'satın al', 'sepete ekle', 'onayla', 'reddet', 'yayınla'),
  // No spaces between words, so no word boundaries either.
  zh: '退出登[录錄]|登出|注[销銷]|[删刪]除|移除|清空|支付|付款|[购購][买買]|下[单單]|加入[购購]物[车車]|批准|拒[绝絕]|[发發]布|停用',
  ja: 'ログアウト|サインアウト|削除|解約|退会|支払|購入|注文する|カートに入れる|承認|却下|公開する',
  ko: '로그아웃|삭제|탈퇴|해지|결제|구매|주문하기|장바구니에 담기|승인|거부|게시하기',
};
/** Too short or too common to look for inside a sentence. */
const DANGER_WHOLE_NAMES = String.raw`^\s*(?:baja|compra(?: ora| subito)?)\s*$`;

const DANGER_NAME = new RegExp([...Object.values(DANGER_NAMES), DANGER_WHOLE_NAMES].join('|'), 'iu');

/** What the accessible name says, or undefined. */
export function dangerInName(name: string): string | undefined {
  return DANGER_NAME.exec(name.normalize('NFC'))?.[0];
}

/** The same intents as a path segment, an icon class or a handler spells them. */
const DANGER_TOKENS =
  'logout|logoff|signout|signoff|salir|desconectar|cerrarsesion|deconnexion|abmelden|uitloggen|wyloguj|sair|' +
  'delete|destroy|remove|erase|purge|unsubscribe|deactivate|revoke|cancel|eliminar|borrar|quitar|anular|vaciar|desuscribir|desactivar|revocar|cancelar|archivar|excluir|apagar|supprimer|loeschen|entfernen|elimina|verwijderen|usun|' +
  'approve|reject|aprobar|rechazar|aprovar|approuver|genehmigen|approva|publicar|restart|reiniciar|' +
  'checkout|pay|pagar|buy|comprar|purchase|addtocart|refund';
const DANGER_TOKEN = new RegExp(`^(?:${DANGER_TOKENS})$`, 'i');
const DANGER_PAIR = /^(?:log out|log off|sign out|sign off|cerrar sesion|cart add|add cart)$/;
/** Nouns as often as verbs: `/blog/archive` and `/docs/publish` are pages,
 * `/posts/7/archive` is an action on post 7. */
const DANGER_ON_AN_OBJECT = /^(?:archive|trash|publish|deploy|baja)$/i;
/** `delete-icon.svg` is a picture and `/docs/delete.html` a page about it. */
const INERT_FILE = /\.(?:svg|png|jpe?g|gif|webp|avif|ico|css|m?js|woff2?|ttf|map|html?|md|pdf|txt)$/i;

function tokens(text: string): string[] {
  return text.replace(/([a-z])([A-Z])/g, '$1-$2').split(/[^\p{L}\d]+/u).filter(Boolean);
}

function dangerousToken(list: string[]): string | undefined {
  for (let i = 0; i < list.length; i++) {
    if (DANGER_TOKEN.test(list[i]!)) return list[i];
    const pair = `${list[i]!} ${list[i + 1] ?? ''}`.toLowerCase();
    if (DANGER_PAIR.test(pair)) return pair;
    if (pair === 'add to' && list[i + 2]?.toLowerCase() === 'cart') return 'add to cart';
  }
  return undefined;
}

function decodeSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The word by which a GET to `url` says it changes something, or undefined. */
export function dangerInUrl(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url, 'http://relative.test');
  } catch {
    return undefined;
  }
  const segments = INERT_FILE.test(u.pathname) ? [] : decodeSafe(u.pathname).split('/').filter(Boolean);
  const params = [...u.searchParams];
  for (const part of [...segments, ...params.map(([k, v]) => `${k} ${v}`)]) {
    const found = dangerousToken(tokens(part));
    if (found !== undefined) return found;
  }
  // `/cart/add/7`: the verb and its object in two segments.
  const split = segments.findIndex((seg, i) => DANGER_PAIR.test(`${seg} ${segments[i + 1] ?? ''}`.toLowerCase()));
  if (split >= 0) return `${segments[split]!}/${segments[split + 1]!}`;
  const acts = (word: string): boolean => DANGER_ON_AN_OBJECT.test(word);
  const at = segments.findIndex(acts);
  if (at > 0 && /\d/.test(segments[at - 1]!)) return segments[at];
  const param = params.find(([, v]) => acts(v));
  if (param && params.some(([, v]) => /\d/.test(v))) return param[1];
  return undefined;
}

/** What a control's markup says, read just before pressing it. */
export interface ControlHint {
  title: string;
  /** URLs it leads to: href, formaction, the form's action, `data-url`… */
  urls: string[];
  /** Classes and ids of the control and of the icons inside it. */
  classes: string;
  handler: string;
  /** It carries a confirmation (`data-confirm`, `hx-confirm`, `confirm(…)`). */
  confirms: boolean;
  /** `data-method`, `data-turbo-method`: the verb a script will send. */
  method: string;
}

/** Why a control must not be pressed with the network on, or undefined. */
export function dangerInMarkup(h: ControlHint): string | undefined {
  if (h.confirms) return 'it asks for confirmation';
  if (/^(?:delete|put|patch|post)$/i.test(h.method)) return `it sends ${h.method.toUpperCase()}`;
  if (/(?:^|[\s_-])(?:danger|destructive)(?:[\s_-]|$)/i.test(h.classes)) return 'it is styled as dangerous';
  for (const url of h.urls) {
    const word = dangerInUrl(url);
    if (word !== undefined) return `its url says ${word}`;
  }
  const titled = dangerInName(h.title);
  if (titled !== undefined) return `its title says ${titled}`;
  // `banner.remove()` and `el.classList.remove('open')` are how a page closes
  // its own notice; `cart.delete(5)` is not.
  const handler = h.handler.replace(/\.remove\(\s*\)|(?:class|token)\w*\.(?:add|remove|toggle)\([^)]*\)/gi, '');
  const word = dangerousToken(tokens(h.classes)) ?? dangerousToken(tokens(handler));
  return word === undefined ? undefined : `its markup says ${word}`;
}

/** Source of a RegExp that finds a dangerous token in a socket message
 * (`{"op":"delete"}`, `archive:5`), for the page script in flood-wire.ts. */
export const DANGER_IN_MESSAGE = String.raw`(?:^|[^a-zA-Z])(?:${DANGER_TOKENS}|archive|trash|publish|deploy)(?:[^a-z]|$)`;
