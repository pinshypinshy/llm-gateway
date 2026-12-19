import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FailureLimiter } from '../../src/auth/failure-limiter.ts';

test('直近の時間内に上限まで失敗した接続元だけを止め、時間が過ぎたら戻す', () => {
  let now = 0;
  const limiter = new FailureLimiter({ maxFailures: 3, windowMs: 1000, now: () => now });
  for (let i = 0; i < 2; i++) limiter.recordFailure('a');
  assert.equal(limiter.isBlocked('a'), false);
  limiter.recordFailure('a');
  assert.equal(limiter.isBlocked('a'), true);
  assert.equal(limiter.isBlocked('b'), false);

  now = 1001;
  assert.equal(limiter.isBlocked('a'), false);
});

test('覚える接続元の数に上限があり、古いものから忘れる', () => {
  const limiter = new FailureLimiter({ maxFailures: 1, windowMs: 1000, maxClients: 2, now: () => 0 });
  limiter.recordFailure('a');
  limiter.recordFailure('b');
  limiter.recordFailure('c');
  assert.equal(limiter.isBlocked('a'), false);
  assert.equal(limiter.isBlocked('b'), true);
  assert.equal(limiter.isBlocked('c'), true);
});
