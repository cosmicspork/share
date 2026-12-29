import { expect, test } from 'bun:test';
import { ago } from './format';

test('how long ago, with a moment just past or a clock a little ahead read as just now', () => {
  const now = Date.parse('2026-12-30T12:00:00Z');
  expect(ago('2026-12-30T12:00:02Z', now)).toBe('just now');
  expect(ago('2026-12-30T11:59:58Z', now)).toBe('just now');
  expect(ago('2026-12-30T11:58:00Z', now)).toBe('2 minutes ago');
  expect(ago('2026-12-27T12:00:00Z', now)).toBe('3 days ago');
});
