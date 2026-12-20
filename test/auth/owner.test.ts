import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addKey } from '../../src/auth/keys.ts';
import { Owner } from '../../src/auth/owner.ts';

const first = addKey([], 'phone', { webSearch: true });
const second = addKey(first.records, 'laptop', { webSearch: false });
const records = second.records;

test('発行したキーなら、そのキーの名前と Web 検索の許可を持つ Owner になる', () => {
  const a = Owner.authenticate(first.key, records, new Date());
  assert.ok(a.ok);
  assert.equal(a.owner.keyName, 'phone');
  assert.equal(a.owner.webSearch, true);

  const b = Owner.authenticate(second.key, records, new Date());
  assert.ok(b.ok);
  assert.equal(b.owner.keyName, 'laptop');
  assert.equal(b.owner.webSearch, false);
});

test('一致しないキー、空のキー、送られていないキーは拒否する', () => {
  assert.deepEqual(Owner.authenticate(first.key + 'x', records, new Date()), { ok: false, reason: 'invalid' });
  assert.deepEqual(Owner.authenticate('lgw-example', records, new Date()), { ok: false, reason: 'invalid' });
  assert.deepEqual(Owner.authenticate('', records, new Date()), { ok: false, reason: 'missing' });
  assert.deepEqual(Owner.authenticate(undefined, records, new Date()), { ok: false, reason: 'missing' });
});

test('モデル提供元のキーやトークンらしい値は、それと分かる理由で拒否する', () => {
  for (const v of ['sk-ant-oat01-example', 'sk-ant-api03-example']) {
    assert.deepEqual(Owner.authenticate(v, records, new Date()), { ok: false, reason: 'provider_credential' });
  }
});

test('失効したキーは拒否する', () => {
  const remaining = records.filter((r) => r.name !== 'phone');
  assert.deepEqual(Owner.authenticate(first.key, remaining, new Date()), { ok: false, reason: 'invalid' });
});

test('期限を過ぎたキーは、期限切れと分かる理由で拒否する。期限の時刻ちょうどから使えない', () => {
  const created = new Date('2026-01-01T00:00:00Z');
  const expires = new Date('2026-02-01T00:00:00Z');
  const { records: rs, key } = addKey([], 'phone', { webSearch: false, now: created, expires });
  assert.ok(Owner.authenticate(key, rs, new Date('2026-01-31T23:59:59.999Z')).ok);
  const expected = { ok: false, reason: 'expired', keyName: 'phone', expires: '2026-02-01T00:00:00.000Z' };
  assert.deepEqual(Owner.authenticate(key, rs, expires), expected);
  // 違うキーには、期限切れのキーがあることを漏らさない
  assert.deepEqual(Owner.authenticate(key + 'x', rs, expires), { ok: false, reason: 'invalid' });
});
