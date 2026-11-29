import { expect, test } from 'bun:test';
import { MAX_BUNDLE_BYTES, MAX_BUNDLE_FILES, MAX_FILE_BYTES } from '../../../src/shared/limits';
import { fileProblem, fromInput, plan, slugFrom } from './bundle';

const f = (path: string, size = 10) => ({ path, size, file: null });
const failed = (p: ReturnType<typeof plan>) => p.checks.filter((c) => !c.ok).map((c) => c.id);

test('a folder with an index passes and lists its files in order', () => {
  const p = plan('report', [f('css/app.css'), f('index.html'), f('a.js')]);
  expect(p.ok).toBe(true);
  expect(p.files.map((x) => x.path)).toEqual(['a.js', 'css/app.css', 'index.html']);
  expect(p.total).toBe(30);
});

test('dotfiles are skipped at any depth and do not count', () => {
  const p = plan('report', [f('index.html'), f('.DS_Store'), f('img/.thumbs/a.png'), f('.git/config')]);
  expect(p.files.map((x) => x.path)).toEqual(['index.html']);
  expect(p.skipped.map((s) => s.path)).toEqual(['.DS_Store', 'img/.thumbs/a.png', '.git/config']);
  expect(p.ok).toBe(true);
});

test('one html file alone becomes index.html; anything else alone has no index', () => {
  expect(plan('Notes.HTML', [f('Notes.HTML')]).files.map((x) => x.path)).toEqual(['index.html']);
  const p = plan('notes.txt', [f('notes.txt')]);
  expect(p.ok).toBe(false);
  expect(failed(p)).toEqual(['index']);
});

test('an index below the root is not an index', () => {
  expect(failed(plan('site', [f('pages/index.html'), f('app.js')]))).toEqual(['index']);
});

test("the commit's limits are checked before anything is sent", () => {
  const many = Array.from({ length: MAX_BUNDLE_FILES + 1 }, (_, i) => f(i === 0 ? 'index.html' : `f${i}.txt`, 1));
  expect(failed(plan('many', many))).toEqual(['count']);
  expect(failed(plan('big', [f('index.html'), f('video.mp4', MAX_FILE_BYTES + 1)]))).toEqual(['largest']);
  const heavy = [f('index.html'), f('a.bin', MAX_FILE_BYTES), f('b.bin', MAX_BUNDLE_BYTES - MAX_FILE_BYTES)];
  expect(failed(plan('heavy', heavy))).toEqual(['total']);
  expect(plan('edge', [f('index.html', MAX_FILE_BYTES)]).ok).toBe(true);
});

test('a name the server would refuse fails the paths check and marks the file', () => {
  const bad = f('a\\b.txt');
  expect(failed(plan('site', [f('index.html'), bad]))).toEqual(['paths']);
  expect(fileProblem(bad)).toBe('name cannot be published');
  expect(fileProblem(f('index.html'))).toBeNull();
});

test('nothing at all is not a bundle', () => {
  expect(plan('empty', [f('.hidden')]).ok).toBe(false);
});

test('a folder input has its own name stripped from every path', () => {
  const file = (rel: string, name: string) => ({ name, size: 3, webkitRelativePath: rel }) as unknown as File;
  const p = fromInput([file('My Site/index.html', 'index.html'), file('My Site/css/a.css', 'a.css')]);
  expect(p.name).toBe('My Site');
  expect(p.files.map((x) => x.path)).toEqual(['css/a.css', 'index.html']);
  const single = fromInput([file('', 'Q3 Report.html')]);
  expect(single.files.map((x) => x.path)).toEqual(['index.html']);
  expect(slugFrom(single.name)).toBe('q3-report');
});
