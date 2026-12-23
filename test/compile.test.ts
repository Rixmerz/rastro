// What the compiler refuses, and what it never lets a page decide.

import { describe, expect, test } from 'vitest';
import { compileRecipe, NotLinkable, type CompileInput } from '../src/link/compile.ts';
import { recordsOf, type RecordedExchange } from './fixtures/recorded-runs.ts';

const SITE = 'https://app.test';
const page = (response: string): RecordedExchange => ({ method: 'GET', url: '/new', resourceType: 'document', status: 200, responseHeaders: { 'content-type': 'text/html' }, response });
const send = (body: string, contentType: string, more: Partial<RecordedExchange> = {}): RecordedExchange => ({ method: 'POST', url: '/save', headers: { 'content-type': contentType }, body, resourceType: 'fetch', status: 200, responseHeaders: { 'content-type': 'application/json' }, response: '{}', ...more });
const json = (value: unknown, more: Partial<RecordedExchange> = {}): RecordedExchange => send(JSON.stringify(value), 'application/json', more);

function compile(exchanges: RecordedExchange[], more: Partial<CompileInput> = {}): ReturnType<typeof compileRecipe> {
  const { requests, body } = recordsOf({ params: {}, exchanges }, SITE);
  const params = more.params ?? {};
  return compileRecipe({ flow: 'demo', flowHash: 'a'.repeat(64), requests, body, params, callerParams: Object.keys(params), secretParams: [], uploads: {}, cookies: [], containsSecret: () => false, expected: ['POST * 2xx'], ...more });
}

describe('a recipe is refused', () => {
  const cases: [string, () => unknown, RegExp][] = [
    ['when a param is nowhere in what was sent', () => compile([json({ section: 3 })], { params: { section: 'Tasks' } }), /param section \("Tasks"\) does not appear in any request/],
    ['when it would hold a fixed password', () => compile([json({ user: 'ana', password: 'hunter2Secret' })]), /password: a credential no earlier response gave.*declare it as a secret param/],
    ['when a secret is sent as base64', () => compile([json({ auth: Buffer.from('ana:hunter2-Secret').toString('base64') })], { params: { key: 'hunter2-Secret' }, callerParams: [], secretParams: ['key'] }), /secret|key/],
    ['when a write left by websocket', () => compile([json({ a: 1 })], { otherWrites: [{ method: 'WEBSOCKET', url: 'wss://app.test/live', how: 'websocket' }], expected: [] }), /WEBSOCKET|websocket/],
    ['when a write left as a beacon', () => compile([page('x')], { otherWrites: [{ method: 'POST', url: `${SITE}/beacon`, how: 'ping' }], expected: [] }), /beacon/],
  ];
  test.each(cases)('%s', (_name, link, reason) => {
    expect(link).toThrow(NotLinkable);
    expect(link).toThrow(reason);
  });
});

test('text of the page that looks like a template never becomes one', () => {
  const link = (): string => JSON.stringify(compile([json({ note: '{{password}}' })], { params: { password: 'hunter2-Secret' }, callerParams: [], secretParams: ['password'] }));
  let text: string;
  try {
    text = link();
  } catch (err) {
    expect(err).toBeInstanceOf(NotLinkable);
    return;
  }
  expect(text).not.toContain('{{password}}');
});

test('JSON sent as text/plain is filled in as JSON, quotes included', () => {
  const recipe = compile([send('{"title":"Hello there"}', 'text/plain')], { params: { title: 'Hello there' } });
  expect(recipe.requests[0]).toMatchObject({ json: { title: '{{title}}' }, headers: { 'content-type': 'text/plain' } });
});

test('a list is followed only when the flow asks for pages', () => {
  const list: RecordedExchange = { method: 'GET', url: '/api?page=1&from=1700000000', resourceType: 'fetch', status: 200, responseHeaders: { 'content-type': 'application/json' }, response: '{"rows":[1,2]}' };
  const capture = { as: 'rows', request: 'GET /api* 2xx', json: 'rows' };
  expect(compile([list], { captures: [capture] }).requests[0]!.paginate).toBeUndefined();
  expect(compile([list], { captures: [{ ...capture, pages: 5 }] }).requests[0]!.paginate).toEqual({ query: 'page', next: { step: 1 }, items: 'rows', maxPages: 5 });
});

test('a name the page chose cannot break a line of a warning', () => {
  const recipe = compile([json({ 'a\nprocess.exit()\u2028b': 'Zk3aB9xQ7wE5rT1yU8iO2pA' })]);
  expect(recipe.warnings?.length).toBeGreaterThan(0);
  // eslint-disable-next-line no-control-regex
  for (const w of recipe.warnings!) expect(w).not.toMatch(/[\u0000-\u001f\u2028\u2029]/);
});
