import { expect, test } from 'bun:test';
import { sharedUrl } from './shared-in';

test('the url parameter wins, then a link inside the text', () => {
  expect(sharedUrl('?url=https%3A%2F%2Fexample.com%2Fa&text=see+https://other.example')).toBe('https://example.com/a');
  expect(sharedUrl('?title=Hi&text=Look+at+https%3A%2F%2Fexample.com%2Fb%3Fx%3D1+now')).toBe('https://example.com/b?x=1');
});

test('a share with no link, or no share at all, is nothing', () => {
  expect(sharedUrl('?text=just+words')).toBeNull();
  expect(sharedUrl('?tracon_theme=dark')).toBeNull();
  expect(sharedUrl('')).toBeNull();
});
