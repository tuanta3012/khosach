import test from 'node:test';
import assert from 'node:assert/strict';
import { isJwtTokenExpiredOrStale } from './googleAuthService';

function createJwt(payload: Record<string, unknown>): string {
  const encode = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(payload)}.signature`;
}

test('isJwtTokenExpiredOrStale detects expired or >55-minute-old Google ID tokens', () => {
  const nowSec = 1_767_000_000;

  assert.equal(isJwtTokenExpiredOrStale(null, nowSec), false);
  assert.equal(isJwtTokenExpiredOrStale('not-a-jwt', nowSec), false);

  // Freshly issued token with exp 1 hour ahead -> valid
  const freshToken = createJwt({ iat: nowSec - 120, exp: nowSec + 3480 });
  assert.equal(isJwtTokenExpiredOrStale(freshToken, nowSec), false);

  // Expired exp -> stale
  const expiredToken = createJwt({ iat: nowSec - 4000, exp: nowSec - 10 });
  assert.equal(isJwtTokenExpiredOrStale(expiredToken, nowSec), true);

  // Expiring within 60s -> stale
  const expiringSoonToken = createJwt({ iat: nowSec - 1000, exp: nowSec + 30 });
  assert.equal(isJwtTokenExpiredOrStale(expiringSoonToken, nowSec), true);

  // Issued >55m ago even if exp skewed -> stale for Firebase signInWithCredential
  const oldIatToken = createJwt({ iat: nowSec - 3500, exp: nowSec + 300 });
  assert.equal(isJwtTokenExpiredOrStale(oldIatToken, nowSec), true);
});
