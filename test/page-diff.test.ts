import { describe, expect, test } from 'vitest';
import { formatTraffic, searchTraffic, type TrafficTexts } from '../src/engine/search.ts';
import { diffPages } from '../src/perception/page-diff.ts';
import type { AriaNode, RequestRecord } from '../src/core/types.ts';

const node = (role: string, rest: Partial<AriaNode> = {}): AriaNode => ({ role, ...rest }) as AriaNode;

describe('diffPages', () => {
  test('announcements come first, whatever their place on the page', () => {
    const diff = diffPages([node('main')], [
      node('main', { children: [node('paragraph', { text: 'Your basket' }), node('heading', { name: 'Payment' }), node('alert', { children: [node('paragraph', { text: 'Card declined' })] })] }),
    ]);
    expect(diff.says).toEqual(['Card declined', 'Payment', 'Your basket']);
    expect(diff.announced).toEqual(['Card declined']);
  });

  test('controls that come, go and change', () => {
    const diff = diffPages(
      [node('checkbox', { ref: 'e1', name: 'Terms' }), node('button', { ref: 'e2', name: 'Follow' }), node('textbox', { ref: 'e3', name: 'Qty', text: '1' }), node('button', { ref: 'e4', name: 'Delete' })],
      [node('checkbox', { ref: 'e1', name: 'Terms', checked: true }), node('button', { ref: 'e2', name: 'Following' }), node('textbox', { ref: 'e3', name: 'Qty', text: '2' }), node('button', { ref: 'e5', name: 'Undo' })],
    );
    expect(diff.appeared).toEqual([{ ref: 'e5', role: 'button', name: 'Undo' }]);
    expect(diff.removed).toBe(1);
    expect(diff.states.map((s) => [s.ref, s.state, s.text])).toEqual([['e1', 'checked', undefined], ['e2', 'now', 'Following'], ['e3', '=', '2']]);
  });

  test('the same page has no differences', () => {
    const page = [node('main', { children: [node('heading', { name: 'A' }), node('button', { ref: 'e1', name: 'B' })] })];
    expect(diffPages(page, page)).toEqual({ says: [], announced: [], gone: [], appeared: [], removed: 0, states: [] });
  });
});

describe('searchTraffic', () => {
  const texts: TrafficTexts = { url: (r) => r.url, sent: (r) => r.postData, answer: () => undefined };
  const req = (id: string, over: Partial<RequestRecord>): RequestRecord =>
    ({ id, method: 'GET', url: 'https://shop.test/a', actionId: null, bucket: 'background', ...over }) as RequestRecord;
  const all = [
    req('r1', { status: 200 }),
    req('r2', { status: 404, url: 'https://shop.test/b' }),
    req('r3', { failed: 'net::ERR_FAILED', method: 'POST', postData: 'note=Hello there' }),
    req('r4', { bodyMissing: 'the page closed' }),
  ];
  const ids = (filter: Parameters<typeof searchTraffic>[1]): string[] => searchTraffic(all, filter, texts).matches.map((m) => m.request.id);

  test('each filter, and all of them together', () => {
    expect(ids({ status: '4xx' })).toEqual(['r2']);
    expect(ids({ status: 'failed' })).toEqual(['r3']);
    expect(ids({ status: 'pending' })).toEqual(['r4']);
    expect(ids({ method: 'post' })).toEqual(['r3']);
    expect(ids({ url: 'SHOP*b' })).toEqual(['r2']);
    expect(ids({ find: 'hello', method: 'GET' })).toEqual([]);
  });

  test('says where the text was, and which answers could not be searched', () => {
    const found = searchTraffic(all, { find: 'hello' }, texts);
    expect(found.withoutBody).toBe(1);
    expect(formatTraffic(found, 10)).toMatch(/^r3 POST shop\.test\/a failed · background · sent «note=Hello there»/);
  });
});
