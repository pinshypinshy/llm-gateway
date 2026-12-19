import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addKey } from '../../src/auth/keys.ts';
import { Owner } from '../../src/auth/owner.ts';

const first = addKey([], 'phone', { webSearch: true });
const second = addKey(first.records, 'laptop', { webSearch: false });
const records = second.records;

test('発行したキーなら、そのキーの名前と Web 検索の許可を持つ Owner になる', () => {
  const a = Owner.authenticate(first.key, records);
  assert.ok(a.ok);
  assert.equal(a.owner.keyName, 'phone');
  assert.equal(a.owner.webSearch, true);

  const b = Owner.authenticate(second.key, records);
  assert.ok(b.ok);
  assert.equal(b.owner.keyName, 'laptop');
  assert.equal(b.owner.webSearch, false);
});

test('一致しないキー、空のキー、送られていないキーは拒否する', () => {
  assert.deepEqual(Owner.authenticate(first.key + 'x', records), { ok: false, reason: 'invalid' });
  assert.deepEqual(Owner.authenticate('lgw-example', records), { ok: false, reason: 'invalid' });
  assert.deepEqual(Owner.authenticate('', records), { ok: false, reason: 'missing' });
  assert.deepEqual(Owner.authenticate(undefined, records), { ok: false, reason: 'missing' });
});

test('モデル提供元のキーやトークンらしい値は、それと分かる理由で拒否する', () => {
  for (const v of ['sk-ant-oat01-example', 'sk-ant-api03-example']) {
    assert.deepEqual(Owner.authenticate(v, records), { ok: false, reason: 'provider_credential' });
  }
});

test('失効したキーは拒否する', () => {
  const remaining = records.filter((r) => r.name !== 'phone');
  assert.deepEqual(Owner.authenticate(first.key, remaining), { ok: false, reason: 'invalid' });
});
