import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { parseParams } from '../src/core/params.ts';
import { closest } from '../src/core/suggest.ts';
import { errorKind, RastroError } from '../src/core/types.ts';
import { boundJson, cutAt, INLINE_CHARS, jsonLimit, previewOf } from '../src/format/bound.ts';

describe('a limit in characters', () => {
  test('one enormous line is cut like many short ones', () => {
    expect(previewOf('x'.repeat(100_000)).length).toBeLessThan(INLINE_CHARS);
    expect(previewOf(Array.from({ length: 500 }, () => 'y').join('\n')).split('\n')).toHaveLength(20);
  });

  test('never leaves half a character', () => {
    expect(cutAt('ab😀', 3)).toBe('ab');
    expect(cutAt('ab😀', 4)).toBe('ab😀');
  });

  test('JSON keeps its shape while cutting its strings is enough', () => {
    const { data, chars } = boundJson({ url: 'u'.repeat(50_000), n: 1 }, 40_000);
    expect(data).toMatchObject({ n: 1 });
    expect((data as { url: string }).url).toMatch(/… \[49800 more characters\]$/);
    expect(chars).toBeGreaterThan(50_000);
    expect(boundJson(Array.from({ length: 50_000 }, () => 1), 40_000).data).toBeNull();
    expect(boundJson({ a: 1 }, 40_000)).toEqual({ data: { a: 1 } });
  });

  test('can be lifted', () => {
    expect(jsonLimit({ RASTRO_JSON_MAX: '0' })).toBe(Number.POSITIVE_INFINITY);
    expect(jsonLimit({ RASTRO_JSON_MAX: '500' })).toBe(500);
    expect(jsonLimit({ RASTRO_JSON_MAX: 'lots' })).toBe(jsonLimit({}));
  });
});

describe('errors', () => {
  const schema = z.object({ ref: z.string(), limit: z.number().optional(), kind: z.enum(['a', 'b']).optional() });
  const said = (params: unknown): string => {
    try {
      parseParams(schema, params);
      return '';
    } catch (err) {
      expect(errorKind(err)).toBe('usage');
      return `${(err as RastroError).message} | ${(err as RastroError).hint ?? ''}`;
    }
  };

  test('a bad argument is one sentence and the list of the ones it takes', () => {
    expect(said({})).toBe('missing "ref" | it takes: ref, limit, kind');
    expect(said({ ref: 'e1', limit: 'hunter2' })).toBe('"limit" must be a number, got a string | it takes: ref, limit, kind');
    expect(said({ ref: 'e1', kind: 'c' })).toContain('"kind" must be one of a, b, got "c"');
  });

  test('each has a kind to decide by', () => {
    expect(errorKind(new RastroError('ref e9 not found', undefined))).toBe('stale_ref');
    expect(errorKind(new Error('locator.click: Timeout 5000ms exceeded.'))).toBe('timeout');
    expect(errorKind(new Error('boom'))).toBe('runtime');
  });
});

test('a slip is guessed, a stranger is not', () => {
  const known = ['view', 'read', 'click', 'cookies', 'screenshot'];
  expect(closest('veiw', known)).toBe('view');
  expect(closest('cookeis', known)).toBe('cookies');
  expect(closest('banana', known)).toBeUndefined();
});
