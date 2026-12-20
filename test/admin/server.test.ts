// 管理の窓口（設計書9章「管理画面からの操作」）。一時フォルダのソケットで動かす。
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { createAdminHandler, listenAdmin } from '../../src/admin/server.ts';
import { hashKey, readKeyFile } from '../../src/auth/keys.ts';
import { UsageLedger } from '../../src/usage/ledger.ts';
import { TEST_WEEKLY_RESET } from '../helpers/app.ts';

let dir: string;
let socket: string;
let keysPath: string;
let server: Server;
let ledger: UsageLedger;

beforeEach(async () => {
  // macOS のソケットのパスは 104 バイトまでなので、短い名前にする
  dir = await mkdtemp(join(tmpdir(), 'lgw-'));
  socket = join(dir, 'state', 'admin.sock');
  keysPath = join(dir, 'keys.toml');
  ledger = new UsageLedger(TEST_WEEKLY_RESET);
  server = await listenAdmin(socket, createAdminHandler({ keysPath, usage: ledger }));
});
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown>; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: socket, method, path, headers: { 'content-type': 'application/json' } }, (res) => {
      let text = '';
      res.on('data', (c: Buffer) => (text += c.toString('utf8')));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) as Record<string, unknown>, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
  });
}
const codeOf = (r: { json: Record<string, unknown> }): unknown => (r.json['error'] as { code: string } | undefined)?.code;

test('ソケットは本人だけが読み書きでき、フォルダは本人だけが開ける', async () => {
  assert.equal((await stat(socket)).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, 'state'))).mode & 0o777, 0o700);
});

test('発行・一覧・上限の変更・失効ができ、キーそのものは発行の応答にだけ入る', async () => {
  const added = await call('POST', '/keys', { name: 'phone', webSearch: true });
  assert.equal(added.status, 201);
  assert.equal(added.headers['cache-control'], 'no-store');
  const secret = added.json['secret'] as string;
  assert.ok(secret.startsWith('lgw-'));
  const [record] = await readKeyFile(keysPath);
  assert.equal(record?.sha256, hashKey(secret));

  const listed = await call('GET', '/keys');
  assert.deepEqual(listed.json, {
    schemaVersion: 2,
    keys: [{ name: 'phone', created: record!.created, webSearch: true, limits: { fiveHourUsd: null, weeklyUsd: null }, expires: null }],
  });
  assert.ok(!JSON.stringify(listed.json).includes(secret));

  const limited = await call('PUT', '/keys/phone/limits', { fiveHourUsd: 2, weeklyUsd: 20 });
  assert.deepEqual((limited.json['key'] as { limits: unknown }).limits, { fiveHourUsd: 2, weeklyUsd: 20 });
  const cleared = await call('PUT', '/keys/phone/limits', { fiveHourUsd: null });
  assert.deepEqual((cleared.json['key'] as { limits: unknown }).limits, { fiveHourUsd: null, weeklyUsd: 20 });

  assert.deepEqual((await call('DELETE', '/keys/phone')).json, { schemaVersion: 2, revoked: 'phone' });
  assert.deepEqual(await readKeyFile(keysPath), []);
});

test('断るときは、理由の名前と状態コードを返す', async () => {
  await call('POST', '/keys', { name: 'phone' });
  assert.deepEqual([(await call('POST', '/keys', { name: 'phone' })).status, codeOf(await call('POST', '/keys', { name: 'phone' }))], [409, 'already_exists']);
  const bad = await call('POST', '/keys', { name: 'Bad Name' });
  assert.deepEqual([bad.status, codeOf(bad)], [400, 'invalid_name']);
  const negative = await call('PUT', '/keys/phone/limits', { weeklyUsd: -1 });
  assert.deepEqual([negative.status, codeOf(negative)], [400, 'invalid_limit']);
  const missing = await call('DELETE', '/keys/laptop');
  assert.deepEqual([missing.status, codeOf(missing)], [404, 'not_found']);
  const unknownField = await call('POST', '/keys', { name: 'tablet', admin: true });
  assert.deepEqual([unknownField.status, codeOf(unknownField)], [400, 'usage']);
  const notJson = await call('POST', '/keys', '{ broken');
  assert.deepEqual([notJson.status, codeOf(notJson)], [400, 'usage']);
  assert.equal((await call('GET', '/nothing')).status, 404);
});

test('期限付きで発行し、期限を変え、なくせる。期間ではなく日時で受け付ける', async () => {
  const added = await call('POST', '/keys', { name: 'phone', expires: '2099-01-31T00:00+09:00' });
  assert.equal(added.status, 201);
  assert.equal((added.json['key'] as { expires: unknown }).expires, '2099-01-30T15:00:00.000Z');
  const changed = await call('PUT', '/keys/phone/expiry', { expires: '2099-03-01T00:00Z' });
  assert.equal((changed.json['key'] as { expires: unknown }).expires, '2099-03-01T00:00:00.000Z');
  const cleared = await call('PUT', '/keys/phone/expiry', { expires: null });
  assert.equal((cleared.json['key'] as { expires: unknown }).expires, null);
  assert.equal((await readKeyFile(keysPath))[0]?.expires, undefined);

  for (const [method, path, body] of [
    ['POST', '/keys', { name: 'tablet', expires: '30d' }],
    ['POST', '/keys', { name: 'tablet', expires: '2000-01-01T00:00Z' }],
    ['PUT', '/keys/phone/expiry', { expires: '2099-02-30T00:00Z' }],
  ] as const) {
    const r = await call(method, path, body);
    assert.deepEqual([r.status, codeOf(r)], [400, 'invalid_expiry'], JSON.stringify(body));
  }
  const missing = await call('PUT', '/keys/laptop/expiry', { expires: null });
  assert.deepEqual([missing.status, codeOf(missing)], [404, 'not_found']);
  const noField = await call('PUT', '/keys/phone/expiry', {});
  assert.deepEqual([noField.status, codeOf(noField)], [400, 'usage']);
});

test('同時に発行しても、どちらの変更も失われない', async () => {
  const results = await Promise.all(['a', 'b', 'c', 'd'].map((name) => call('POST', '/keys', { name })));
  assert.deepEqual(results.map((r) => r.status), [201, 201, 201, 201]);
  assert.deepEqual((await readKeyFile(keysPath)).map((r) => r.name).sort(), ['a', 'b', 'c', 'd']);
});

test('使用量は、サーバーがメモリに持っている値を返す', async () => {
  await call('POST', '/keys', { name: 'phone' });
  const [record] = await readKeyFile(keysPath);
  const key = { name: 'phone', created: record!.created, limits: {} };
  ledger.admit(key, new Date());
  ledger.record(key, new Date(), { base: { input: 1, cacheWrite5m: 1, cacheWrite1h: 1, cacheRead: 1, output: 1 } }, [
    { input: 1_000_000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 },
  ]);
  const usage = await call('GET', '/usage');
  const [u] = usage.json['usage'] as { name: string; fiveHour: { totals: { costUsd: number } } }[];
  assert.equal(u?.name, 'phone');
  assert.equal(u?.fiveHour.totals.costUsd, 1);
});
