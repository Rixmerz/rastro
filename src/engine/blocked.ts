// CAPTCHA / 2FA / bot-block detection, run after an action settles.

import type { Page } from 'playwright-core';

export async function detectBlocked(page: Page): Promise<string | undefined> {
  const hasCaptcha = await page
    .evaluate(() => {
      const re = /recaptcha|hcaptcha|turnstile|challenges\.cloudflare/i;
      // reCAPTCHA v3 and invisible widgets score in the background: nobody is
      // asked anything, so nothing is blocked.
      const asks = (el: Element): boolean => {
        if (el.closest('.grecaptcha-badge') !== null || el.getAttribute('data-size') === 'invisible') return false;
        if (/[?&]size=invisible/.test(el.getAttribute('src') ?? '')) return false;
        const style = getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden';
      };
      const found = Array.from(document.querySelectorAll('iframe, .g-recaptcha, .h-captcha, .cf-turnstile')).filter(
        (el) => (el.tagName !== 'IFRAME' || re.test(el.getAttribute('src') ?? '') || re.test(el.getAttribute('title') ?? '')) && asks(el),
      );
      if (found.length === 0) return false;
      // A widget inside one form of a page that works is that form's business;
      // a wall is a page with little else on it.
      const others = Array.from(document.querySelectorAll('a[href],button,input,select,textarea')).filter((el) => !found.some((f) => f.closest('form') !== null && f.closest('form') === el.closest('form')));
      return others.length <= 3;
    })
    .catch(() => false);
  if (hasCaptcha) return 'captcha';

  const has2fa = await page
    .evaluate(() => {
      const re = /(?:^|[^a-z])(?:otp|2fa|totp|mfa)(?:[^a-z]|$)|verification.?code|(?:Otp|OTP)(?:[A-Z]|$)/;
      const inputs = Array.from(document.querySelectorAll('input'));
      return inputs.some((el) => {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || el.hidden) return false;
        if (el.getAttribute('autocomplete') === 'one-time-code') return true;
        return re.test(el.name || '') || re.test(el.id || '');
      });
    })
    .catch(() => false);
  if (has2fa) return '2fa';

  const isBotBlock = await page
    .evaluate(() => {
      const re = /are you a robot|verify you are human|unusual traffic|access denied[\s\S]{0,200}(?:reference #|errors\.edgesuite|ray id)/i;
      const text = `${document.title} ${document.body?.innerText ?? ''}`;
      if (!re.test(text)) return false;
      const interactive = document.querySelectorAll(
        'a,button,input,select,textarea,[role="button"],[role="link"]',
      );
      return interactive.length <= 3;
    })
    .catch(() => false);
  if (isBotBlock) return 'bot-block';

  return undefined;
}
