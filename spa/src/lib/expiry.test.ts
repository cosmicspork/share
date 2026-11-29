import { expect, test } from 'bun:test';
import { fromItem, payload, resolveCustom, typed } from './expiry';

const NOW = new Date('2026-11-29T12:00:00').getTime();

test('a duration resolves from now and is sent as a duration', () => {
  const r = resolveCustom(' 36h ', NOW);
  expect(r).toEqual({ at: new Date(NOW + 36 * 3600_000), duration: '36h' });
  expect(payload({ choice: 'custom', custom: '2W' }, false, NOW)).toEqual({ expires_in: '2w' });
});

test('a date is the start of that day here, a date and time is local', () => {
  expect(resolveCustom('2026-12-11', NOW)).toEqual({ at: new Date('2026-12-11T00:00'), duration: null });
  expect(resolveCustom('2026-12-11 9:05', NOW)).toEqual({ at: new Date('2026-12-11T09:05'), duration: null });
  expect(payload({ choice: 'custom', custom: '2026-12-11 09:00' }, true, NOW)).toEqual({
    expires_at: new Date('2026-12-11T09:00').toISOString()
  });
});

test('nonsense, a compound duration and the past are refused', () => {
  for (const bad of ['', 'soon', '1h30m', '3 fortnights', '0d', '2026-11-28', '2026-11-29 11:59']) {
    expect('error' in resolveCustom(bad, NOW), bad).toBe(true);
  }
  expect(() => payload({ choice: 'custom', custom: 'soon' }, false, NOW)).toThrow();
});

test('never is silence when creating and an explicit null when changing', () => {
  expect(payload({ choice: 'never', custom: '' }, false, NOW)).toEqual({});
  expect(payload({ choice: 'never', custom: '' }, true, NOW)).toEqual({ expires_at: null });
  expect(payload({ choice: '7d', custom: '' }, true, NOW)).toEqual({ expires_in: '7d' });
});

test("an item's expiry opens as a custom moment that reads back the same", () => {
  expect(fromItem(null)).toEqual({ choice: 'never', custom: '' });
  const at = new Date('2026-12-11T09:00');
  const shown = fromItem(at.toISOString());
  expect(shown).toEqual({ choice: 'custom', custom: typed(at) });
  expect(resolveCustom(shown.custom, NOW)).toEqual({ at, duration: null });
});
