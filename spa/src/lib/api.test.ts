import { expect, test } from 'bun:test';
import { explain, ShareError } from './api';

const denied = () => new ShareError(403, 'access_denied', 'Forbidden');

test('access_denied means the Access session ended', () => {
  expect(explain(denied())).toBe('Signed out of Cloudflare Access. Reload the page to sign in again.');
});

test('other errors keep their own message', () => {
  expect(explain(new Error('boom'))).toBe('boom');
});
