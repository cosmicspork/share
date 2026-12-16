import { expect, test } from 'bun:test';
import { explain, ShareError } from './api';

const denied = () => new ShareError(403, 'access_denied', 'Forbidden');

test('access_denied standalone means the Access session ended', () => {
  expect(explain(denied(), false)).toBe('Signed out of Cloudflare Access. Reload the page to sign in again.');
});

test("access_denied inside Tracon means the channel's credential was refused", () => {
  expect(explain(denied(), true)).toBe("This channel's share credential was refused. Replace it in Tracon, then reload.");
});

test('other errors keep their own message', () => {
  expect(explain(new Error('boom'), true)).toBe('boom');
});
