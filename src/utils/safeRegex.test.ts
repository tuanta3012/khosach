import assert from 'node:assert/strict';
import test from 'node:test';
import { createSafeRegex } from './safeRegex';

test('safe regex accepts the curation patterns used by the app', () => {
  const regex = createSafeRegex('\\s*\\([^)]*[A-Za-z]{3,}[^)]*\\)$');

  assert.ok(regex);
  assert.equal(regex.test('Title (English title)'), true);
});

test('safe regex rejects nested and ambiguous quantified groups', () => {
  assert.equal(createSafeRegex('(a+)+$'), null);
  assert.equal(createSafeRegex('(a|aa)+$'), null);
});

test('safe regex rejects oversized patterns and malformed expressions', () => {
  assert.equal(createSafeRegex('a'.repeat(257)), null);
  assert.equal(createSafeRegex('('), null);
});

test('safe regex caches stateless regexes and keeps stateful global regexes isolated', () => {
  const statelessA = createSafeRegex('abc', 'i');
  const statelessB = createSafeRegex('abc', 'i');
  assert.ok(statelessA);
  assert.equal(statelessA, statelessB);

  const globalA = createSafeRegex('abc', 'gi');
  const globalB = createSafeRegex('abc', 'gi');
  assert.ok(globalA && globalB);
  assert.notEqual(globalA, globalB);
  assert.equal(globalA.test('abc abc'), true);
  assert.equal(globalB.lastIndex, 0);
});
