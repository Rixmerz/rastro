// CAPTCHA / 2FA / bot-block detection, run after an action settles. A miss
// sends the agent into a wall; a false alarm stops it on a page that works, so
// each rule asks for something a person would see, not for a word in a name.

import type { Page } from 'playwright-core';

export interface BlockedHints {
  /** Headers of the main document's response, lowercase names. */
  headers?: Record<string, string> | undefined;
}

interface PageSigns {
  /** A challenge widget is in sight and the page has little else to do. */
  captcha: boolean;
  /** A field for a one-time code is in sight. */
  code: boolean;
  /** Text of a page with next to nothing to press; '' on a normal page. */
  wallText: string;
}

/** Runs in the page: no reference to anything outside it. */
function signsInPage(): PageSigns {
  const visible = (el: Element): boolean => {
    const box = el.getBoundingClientRect();
    return box.width > 1 && box.height > 1 && el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  };

  const provider = /recaptcha|hcaptcha|turnstile|challenges\.cloudflare|captcha-delivery|arkoselabs|funcaptcha|geetest/i;
  // reCAPTCHA v3 and invisible widgets score in the background: nobody is
  // asked anything, so nothing is blocked.
  const asks = (el: Element): boolean => {
    if (el.closest('.grecaptcha-badge') !== null || el.getAttribute('data-size') === 'invisible') return false;
    if (/[?&]size=invisible/.test(el.getAttribute('src') ?? '')) return false;
    return visible(el);
  };
  const widgets = Array.from(document.querySelectorAll('iframe, .g-recaptcha, .h-captcha, .cf-turnstile')).filter(
    (el) => (el.tagName !== 'IFRAME' || provider.test(el.getAttribute('src') ?? '') || provider.test(el.getAttribute('title') ?? '')) && asks(el),
  );
  const controls = Array.from(document.querySelectorAll('a[href],button,input,select,textarea,[role="button"],[role="link"]')).filter(visible);
  // A widget inside one form of a page that works is that form's business; a
  // wall is a page with little else on it.
  const others = controls.filter((el) => !widgets.some((w) => w.closest('form') !== null && w.closest('form') === el.closest('form')));

  // Whole words only: `hotpink`, `slotPicker` and `spotPrice` are not codes.
  const words = /(?:^|[^a-z])(?:otp|2fa|totp|mfa)(?:[^a-z]|$)|(?:two.?factor|one.?time).?(?:code|password)|(?:[a-z])(?:Otp|OTP|Totp|TOTP)(?:[A-Z_-]|$)/;
  const inputs = Array.from(document.querySelectorAll('input')).filter((el) => el.type !== 'hidden' && visible(el));
  const whole = /^(?:otp|totp|2fa|mfa|(?:sms|auth|verification)[-_]?code)$/i;
  const named = inputs.some(
    (el) => el.getAttribute('autocomplete') === 'one-time-code' || [el.name, el.id].some((n) => words.test(n) || whole.test(n)),
  );
  // Six little boxes, one digit each, side by side.
  const boxes = inputs.filter((el) => el.maxLength === 1 && /^(?:text|tel|number|password)$/.test(el.type));
  const row = boxes.length >= 4 && boxes.length <= 8 && Math.abs(boxes[0]!.getBoundingClientRect().top - boxes.at(-1)!.getBoundingClientRect().top) < 5;

  return {
    captcha: widgets.length > 0 && others.length <= 3,
    code: named || row,
    wallText: controls.length <= 3 ? `${document.title} ${document.body?.innerText ?? ''}`.slice(0, 5000) : '',
  };
}

/** What a wall says, in the languages it is most often met in. */
const WALL = new RegExp(
  [
    'are you a robot',
    "i(?:'|’| a)m not a robot",
    'verify (?:that )?you are (?:a )?human',
    'checking (?:if the site connection is secure|your browser before)',
    'unusual (?:traffic|activity) from your',
    'access denied[\\s\\S]{0,200}(?:reference #|errors\\.edgesuite|ray id)',
    'no (?:soy|eres) un robot',
    '(?:verifi(?:ca|que)|comprueba|compruebe|confirma|confirme|demuestra|demuestre) que (?:eres|es|no eres|no es) (?:un )?(?:humano|robot|persona)',
    'tr[áa]fico (?:inusual|sospechoso)',
    'n[ãa]o sou um rob[ôo]',
    'verifique (?:se|que) voc[êe] [ée] humano',
    'je ne suis pas un robot',
    'v[ée]rifi(?:ez|er) que vous [êe]tes (?:un )?humain',
    'ich bin kein roboter',
    'best[äa]tigen sie,? dass sie ein mensch sind',
  ].join('|'),
  'i',
);

export async function detectBlocked(page: Page, hints: BlockedHints = {}): Promise<string | undefined> {
  // Cloudflare says so itself, whatever the page looks like or its language.
  if (hints.headers?.['cf-mitigated']?.toLowerCase() === 'challenge') return 'captcha';
  const signs = await page.evaluate(signsInPage).catch(() => undefined);
  if (signs === undefined) return undefined;
  if (signs.captcha) return 'captcha';
  if (signs.code) return '2fa';
  if (WALL.test(signs.wallText)) return 'bot-block';
  return undefined;
}
