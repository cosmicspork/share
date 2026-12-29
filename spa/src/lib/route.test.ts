import { expect, test } from 'bun:test';
import { docLink, formatRoute, parseRoute } from './route';

test('the hash says which part of the page is open', () => {
  expect(parseRoute('')).toEqual({ view: 'items' });
  expect(parseRoute('#docs')).toEqual({ view: 'docs', space: null, slug: null });
  expect(parseRoute('#docs/personal')).toEqual({ view: 'docs', space: 'personal', slug: null });
  expect(parseRoute('#docs/personal/note-a.b')).toEqual({ view: 'docs', space: 'personal', slug: 'note-a.b' });
  expect(parseRoute('#something-else')).toEqual({ view: 'items' });
});

test('a route is written back as the hash it was read from', () => {
  for (const hash of ['', '#docs', '#docs/work', '#docs/work/plan-q1']) expect(formatRoute(parseRoute(hash))).toBe(hash);
});

test('a link between documents opens in the page, and nothing else does', () => {
  expect(docLink('/docs/personal/guide-x')).toEqual({ space: 'personal', slug: 'guide-x' });
  expect(docLink('/docs/personal/guide-x#deploys')).toEqual({ space: 'personal', slug: 'guide-x' });
  expect(docLink('https://example.com/docs/personal/guide-x')).toBeNull();
  expect(docLink('/docs/personal/guide-x/')).toBeNull();
  expect(docLink('/docs/personal')).toBeNull();
  expect(docLink('/docs/personal/Not A Slug')).toBeNull();
});
