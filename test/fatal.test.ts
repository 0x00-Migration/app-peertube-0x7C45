import { expect, test } from 'bun:test';
import { shouldExitOnError } from '../src/backend/fatal';

test('exits when no server exists or it is not listening yet; keeps running once listening', () => {
  expect(shouldExitOnError(undefined)).toBe(true);
  expect(shouldExitOnError({ listening: false })).toBe(true);
  expect(shouldExitOnError({ listening: true })).toBe(false);
});
