// The allowlist rules: what an entry covers, what is refused, and when one list
// is inside another. Pure: nothing here opens a browser.

import { describe, expect, test } from 'vitest';
import { beyond, hostAllowed, isWriteMethod, parseRules, requestAllowed } from '../src/security/rules.ts';

const allows = (entry: string, url: string, method = 'POST'): boolean => requestAllowed(method, url, [entry]);

describe('isWriteMethod', () => {
  test('everything but GET, HEAD and OPTIONS', () => {
    expect(['GET', 'head', 'OPTIONS'].some(isWriteMethod)).toBe(false);
    expect(['POST', 'put', 'DELETE', 'PATCH', 'PURGE', 'A|touch x&'].every(isWriteMethod)).toBe(true);
  });
});

describe('what an entry covers', () => {
  test('a host: itself and its subdomains, on any port', () => {
    expect(allows('shop.test', 'https://shop.test/x')).toBe(true);
    expect(allows('shop.test', 'https://api.shop.test:8443/x')).toBe(true);
    expect(allows('shop.test', 'https://notshop.test/x')).toBe(false);
    expect(allows('shop.test', 'https://shop.test.evil.example/x')).toBe(false);
  });

  test('host:port and a pasted address: that port only', () => {
    for (const entry of ['localhost:3000', 'http://localhost:3000', 'http://localhost:3000/app?x=1']) {
      expect(allows(entry, 'http://localhost:3000/api')).toBe(true);
      expect(allows(entry, 'http://localhost:9999/api')).toBe(false);
    }
    expect(allows('shop.test:443', 'https://shop.test/x')).toBe(true);
    expect(allows('https://shop.test/checkout', 'https://shop.test/pay')).toBe(true);
  });

  test('*.host: only its subdomains', () => {
    expect(allows('*.shop.test', 'https://api.shop.test/x')).toBe(true);
    expect(allows('*.shop.test', 'https://shop.test/x')).toBe(false);
  });

  test('METHOD host/path: that method and path, on that exact host', () => {
    const rule = 'POST shop.test/cart/**';
    expect(allows(rule, 'https://shop.test/cart/add')).toBe(true);
    expect(allows(rule, 'https://shop.test/cart')).toBe(true);
    expect(allows(rule, 'https://shop.test/cart/add?next=/account')).toBe(true);
    expect(allows(rule, 'https://shop.test/cartel')).toBe(false);
    expect(allows(rule, 'https://shop.test/account')).toBe(false);
    expect(allows(rule, 'https://shop.test/cart/add', 'DELETE')).toBe(false);
    expect(allows(rule, 'https://api.shop.test/cart/add')).toBe(false);
  });

  test('a path rule does not vouch for an encoded way out of it', () => {
    expect(allows('POST shop.test/cart/**', 'https://shop.test/cart/%2e%2e%2faccount')).toBe(false);
    expect(allows('POST shop.test/cart/**', 'https://shop.test/cart/..%2faccount')).toBe(false);
    expect(allows('POST shop.test/cart/**', 'https://shop.test/cart/../account')).toBe(false);
  });

  test('* in a path is one segment', () => {
    expect(allows('shop.test/users/*/note', 'https://shop.test/users/7/note')).toBe(true);
    expect(allows('shop.test/users/*/note', 'https://shop.test/users/7/8/note')).toBe(false);
  });

  test('a one-word name, an address and an IPv6 address cover only themselves', () => {
    expect(allows('intranet', 'http://intranet/x')).toBe(true);
    expect(allows('intranet', 'http://evil.intranet/x')).toBe(false);
    expect(allows('127.0.0.1', 'http://127.0.0.1:8080/x')).toBe(true);
    expect(allows('[::1]:8080', 'http://[::1]:8080/x')).toBe(true);
    expect(allows('[::1]:8080', 'http://[::1]:8081/x')).toBe(false);
  });

  test('names compare as browsers write them', () => {
    expect(allows('Example.COM.', 'https://example.com/x')).toBe(true);
    expect(allows('example.com', 'https://example.com./x')).toBe(true);
    expect(allows('münchen.example', 'https://xn--mnchen-3ya.example/x')).toBe(true);
  });

  test('* is everywhere, but only for real addresses', () => {
    expect(allows('*', 'https://anything.example/x')).toBe(true);
    expect(allows('*', 'not a url')).toBe(false);
  });
});

describe('hostAllowed', () => {
  test('a rule that needs the method or the path does not vouch for the host', () => {
    expect(hostAllowed('shop.test', ['POST shop.test/cart/**'])).toBe(false);
    expect(hostAllowed('shop.test', ['shop.test'])).toBe(true);
  });
});

describe('entries that are refused', () => {
  test.each(['', '   ', ':3000', 'ftp://shop.test', 'a b c', 'shop.test extra', 'file:///home/me', '**'])('%j', (entry) => {
    expect(() => parseRules([entry], '--allow-write')).toThrow(/cannot use/);
  });

  test('a suffix many sites share, and what to write instead', () => {
    for (const suffix of ['io', 'com', 'github.io', 'co.uk', '*.vercel.app']) {
      expect(() => parseRules([suffix], '--allow-write')).toThrow(/shared by unrelated sites; name the one you mean/);
    }
    expect(() => parseRules(['me.github.io'], '--allow-write')).not.toThrow();
  });

  test('a rule that slipped in unchecked matches nothing', () => {
    expect(requestAllowed('POST', 'https://evil.example/x', ['', 'example', 'com', ':3000'])).toBe(false);
  });
});

describe('beyond: what goes past a ceiling', () => {
  test('no ceiling, nothing does', () => {
    expect(beyond(['*'], undefined)).toEqual([]);
  });

  test('an empty ceiling allows nothing', () => {
    expect(beyond(['shop.test'], [])).toEqual(['shop.test']);
  });

  test.each([
    ['shop.test', 'shop.test', true],
    ['api.shop.test', 'shop.test', true],
    ['shop.test:8443', 'shop.test', true],
    ['POST shop.test/cart/**', 'shop.test', true],
    ['POST shop.test/cart/items', 'POST shop.test/cart/**', true],
    ['shop.test', '*', true],
    ['*', 'shop.test', false],
    ['shop.test', 'api.shop.test', false],
    ['shop.test', '*.shop.test', false],
    ['*.shop.test', '*.shop.test', true],
    ['shop.test', 'shop.test:8443', false],
    ['shop.test', 'POST shop.test/cart/**', false],
    ['DELETE shop.test/cart/**', 'POST shop.test/cart/**', false],
    ['POST shop.test/**', 'POST shop.test/cart/**', false],
  ])('%s inside %s: %s', (asked, ceiling, inside) => {
    expect(beyond([asked], [ceiling])).toEqual(inside ? [] : [asked]);
  });
});
