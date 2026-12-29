import { expect, test } from 'bun:test';
import { collect, importAll, tally, type Outcome } from './doc-import';

const picked = (paths: Record<string, string>) => Object.entries(paths).map(([path, file]) => ({ path, file }));

test('a folder is read as Tracon exports it, and what is left out is said', () => {
  const { docs, skipped } = collect(
    picked({ 'note-a.md': '# A', 'plan-b.html': '<p>b', 'README.txt': '', 'bad name.md': '', 'img/x.png': '', 'img/y.png': '', 'archive/note-old.md': 'old', 'archive/note-a.md': 'older', 'archive/deep/z.md': '', '.DS_Store': '' })
  );
  expect(docs.map((d) => [d.slug, d.format, d.archived, d.file])).toEqual([
    ['note-a', 'markdown', false, '# A'],
    ['note-old', 'markdown', true, 'old'],
    ['plan-b', 'html', false, '<p>b']
  ]);
  const said = skipped.join('\n');
  for (const s of ['README.txt: not a .md or .html file', 'bad name.md: not a usable slug', 'archive/note-a.md: note-a is already taken from note-a.md', 'img/: a folder', 'archive/deep/: a folder']) expect(said).toContain(s);
  expect(said).not.toContain('.DS_Store');
  expect(skipped.filter((s) => s.startsWith('img/'))).toHaveLength(1);
});

test('each document is sent on its own, and one that fails does not stop the rest', async () => {
  const { docs } = collect(picked({ 'note-a.md': '# A', 'note-b.md': '# B', 'archive/note-c.md': '# C' }));
  const sent: unknown[] = [];
  const seen: number[] = [];
  const outcomes = await importAll(
    docs,
    { replace: true, dryRun: true },
    async (file) => file,
    async (args) => {
      sent.push(args);
      if (args.slug === 'note-b') throw new Error('too large');
      return { slug: args.slug, result: args.slug === 'note-a' ? 'changed_here' : 'added' };
    },
    (done) => seen.push(done)
  );
  expect(sent[0]).toEqual({ slug: 'note-a', body: '# A', format: 'markdown', archived: false, replace: true, dry_run: true });
  expect(outcomes.map((o) => [o.slug, o.result, o.note])).toEqual([
    ['note-a', 'changed_here', 'changed here since, so left alone'],
    ['note-b', 'failed', 'too large'],
    ['note-c', 'added', '']
  ]);
  expect(seen).toEqual([1, 2, 3]);
});

test('a refusal of the caller stops the run, since every one would be refused', async () => {
  const { docs } = collect(picked({ 'note-a.md': '', 'note-b.md': '' }));
  let calls = 0;
  const refused = Object.assign(new Error('signed out'), { status: 401 });
  await expect(importAll(docs, { replace: false, dryRun: false }, async (f) => f, async () => { calls++; throw refused; })).rejects.toThrow('signed out');
  expect(calls).toBe(1);
});

test('the outcomes are counted in words', () => {
  const o = (result: Outcome['result']): Outcome => ({ slug: 'x', result, note: '' });
  expect(tally([o('added'), o('added'), o('unchanged'), o('changed_here'), o('failed')])).toBe('2 added, 1 unchanged, 1 left alone, 1 failed');
  expect(tally([])).toBe('nothing');
});
