// キーのファイルの読み直し（設計書9章「キー」）。
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileKeySource } from '../../src/auth/key-source.ts';
import { addKey, revokeKey, writeKeyFile } from '../../src/auth/keys.ts';
import type { LogEntry } from '../../src/core/log.ts';

let dir: string;
let path: string;
let logs: LogEntry[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'llm-gateway-key-source-'));
  path = join(dir, 'keys.toml');
  logs = [];
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const names = async (source: () => Promise<readonly { name: string }[]>): Promise<string[]> => (await source()).map((r) => r.name);

test('発行と失効を、起動し直さずに次の呼び出しから反映する', async () => {
  const a = addKey([], 'phone', { webSearch: false });
  await writeKeyFile(path, a.records);
  const source = await fileKeySource(path, (e) => logs.push(e));
  assert.deepEqual(await names(source), ['phone']);

  const b = addKey(a.records, 'laptop', { webSearch: true });
  await writeKeyFile(path, b.records);
  assert.deepEqual(await names(source), ['phone', 'laptop']);

  await writeKeyFile(path, revokeKey(b.records, 'phone'));
  assert.deepEqual(await names(source), ['laptop']);
  assert.deepEqual(logs, [
    { event: 'keys_reloaded', keyCount: 2 },
    { event: 'keys_reloaded', keyCount: 1 },
  ]);
});

test('変わっていなければ読み直さない', async () => {
  await writeKeyFile(path, addKey([], 'phone', { webSearch: false }).records);
  const source = await fileKeySource(path, (e) => logs.push(e));
  await source();
  await source();
  assert.deepEqual(logs, []);
});

test('読み直したファイルが壊れていたら、前の一覧を使い続け、警告は1回だけ記録する', async () => {
  await writeKeyFile(path, addKey([], 'phone', { webSearch: false }).records);
  const source = await fileKeySource(path, (e) => logs.push(e));
  await writeFile(path, '{ broken');
  assert.deepEqual(await names(source), ['phone']);
  assert.deepEqual(await names(source), ['phone']);
  assert.deepEqual(logs, [{ event: 'warning', code: 'keys_reload_failed' }]);

  // 直したら、また読み直す
  await writeKeyFile(path, addKey([], 'laptop', { webSearch: false }).records);
  assert.deepEqual(await names(source), ['laptop']);
});

test('ファイルがなくなったら、どのキーも使えない', async () => {
  await writeKeyFile(path, addKey([], 'phone', { webSearch: false }).records);
  const source = await fileKeySource(path, (e) => logs.push(e));
  await rm(path);
  assert.deepEqual(await source(), []);
});

test('起動時のファイルが壊れていたら、起動を止める。ないときは、キーなしで始める', async () => {
  await writeFile(path, '{ broken');
  await assert.rejects(fileKeySource(path, (e) => logs.push(e)));
  await rm(path);
  assert.deepEqual(await (await fileKeySource(path, (e) => logs.push(e)))(), []);
});

test('同時の呼び出しは、1回の読み直しにまとめる', async () => {
  const a = addKey([], 'phone', { webSearch: false });
  await writeKeyFile(path, a.records);
  const source = await fileKeySource(path, (e) => logs.push(e));
  await writeKeyFile(path, addKey(a.records, 'laptop', { webSearch: false }).records);
  const results = await Promise.all([source(), source(), source()]);
  for (const r of results) assert.equal(r.length, 2);
  assert.equal(logs.length, 1);
});
