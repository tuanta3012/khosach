import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeExponentialBackoffMs,
  isTransientFirestoreTransportError,
} from './firebaseDb';

test('classifies WebChannelConnection RPC and transport errors as transient', () => {
  assert.equal(
    isTransientFirestoreTransportError(
      new Error("WebChannelConnection RPC 'Write' stream 0x1a transport errored"),
    ),
    true,
  );
  assert.equal(
    isTransientFirestoreTransportError(
      new Error("WebChannelConnection RPC 'Listen' stream 0x2b transport errored"),
    ),
    true,
  );
  assert.equal(
    isTransientFirestoreTransportError({ code: 'unavailable', message: 'Service unavailable' }),
    true,
  );
  assert.equal(
    isTransientFirestoreTransportError({ code: 'deadline-exceeded', message: 'Deadline exceeded' }),
    true,
  );
  assert.equal(
    isTransientFirestoreTransportError({ code: 'permission-denied', message: 'Missing or insufficient permissions' }),
    false,
  );
  assert.equal(
    isTransientFirestoreTransportError({ code: 'invalid-argument', message: 'Bad field value' }),
    false,
  );
});

test('computes bounded exponential backoff delays deterministically when jitter is zero', () => {
  assert.equal(computeExponentialBackoffMs(0, { baseMs: 2000, maxMs: 60000, jitterRatio: 0 }), 2000);
  assert.equal(computeExponentialBackoffMs(1, { baseMs: 2000, maxMs: 60000, jitterRatio: 0 }), 4000);
  assert.equal(computeExponentialBackoffMs(2, { baseMs: 2000, maxMs: 60000, jitterRatio: 0 }), 8000);
  assert.equal(computeExponentialBackoffMs(10, { baseMs: 2000, maxMs: 60000, jitterRatio: 0 }), 60000);
});
