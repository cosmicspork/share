import { expect, test } from 'bun:test';
import { byKind, expiresArg, slugProblem, type DocAbout } from './docs';

const doc = (slug: string, kind: string): DocAbout => ({ slug, kind, title: slug, format: 'markdown', hash: 'h', version: 1, archived: false, created_at: '', created_by: '', updated_at: '', updated_by: '', is_public: false });

test('documents are grouped by kind in the order the kinds are listed, with the rest last', () => {
  const groups = byKind([doc('zzz', 'other'), doc('note-a', 'note'), doc('guide-a', 'guide'), doc('note-b', 'note')]);
  expect(groups.map((g) => [g.kind, g.label, g.docs.map((d) => d.slug)])).toEqual([
    ['guide', 'Guides', ['guide-a']],
    ['note', 'Notes', ['note-a', 'note-b']],
    ['other', 'Other', ['zzz']]
  ]);
});

test('an expiry is sent to publish as one word', () => {
  expect(expiresArg({ choice: 'never', custom: '' })).toBe('never');
  expect(expiresArg({ choice: '7d', custom: '' })).toBe('7d');
  expect(expiresArg({ choice: 'custom', custom: ' 36H ' })).toBe('36h');
  expect(expiresArg({ choice: 'custom', custom: '2099-01-02' })).toBe(new Date('2099-01-02T00:00').toISOString());
  expect(expiresArg({ choice: 'custom', custom: 'soon' })).toBeNull();
});

test('a new slug is checked before it is sent', () => {
  expect(slugProblem('note-a', [])).toBeNull();
  expect(slugProblem('', [])).toBe('');
  expect(slugProblem('Note A', [])).toContain('lowercase');
  expect(slugProblem('note-a', ['note-a'])).toContain('already');
});
