import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  addKey, hashKey, KEY_PREFIX, parseKeyFile, readKeyFile, revokeKey, serializeKeyFile, writeKeyFile,
} from '../../src/auth/keys.ts';

const run = promisify(execFile);

test('キーは接頭辞付きの32バイトの乱数で、保存するのはハッシュだけ', () => {
  const { records, key } = addKey([], 'phone', { webSearch: false, now: new Date('2026-01-01T00:00:00Z') });
  assert.ok(key.startsWith(KEY_PREFIX));
  assert.equal(Buffer.from(key.slice(KEY_PREFIX.length), 'base64url').length, 32);
  assert.deepEqual(records, [
    { name: 'phone', sha256: hashKey(key), created: '2026-01-01T00:00:00.000Z', webSearch: false },
  ]);
  assert.ok(!serializeKeyFile(records).includes(key));
});

test('名前の重複と、決まりに合わない名前を拒否する', () => {
  const { records } = addKey([], 'phone', { webSearch: false });
  assert.throws(() => addKey(records, 'phone', { webSearch: false }));
  for (const bad of ['', 'Phone', '-a', 'a b', 'a'.repeat(33)]) {
    assert.throws(() => addKey([], bad, { webSearch: false }), bad);
  }
});

test('失効させると一覧から消え、ないキーの失効は失敗する', () => {
  const { records } = addKey([], 'phone', { webSearch: false });
  assert.deepEqual(revokeKey(records, 'phone'), []);
  assert.throws(() => revokeKey(records, 'laptop'));
});

test('ファイルに書いて読み戻せる。権限は本人だけ', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'llm-gateway-keys-'));
  try {
    const path = join(dir, 'sub', 'keys.toml');
    assert.deepEqual(await readKeyFile(path), []);
    const { records } = addKey([], 'phone', { webSearch: true });
    await writeKeyFile(path, records);
    assert.deepEqual(await readKeyFile(path), records);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('壊れたキーのファイルは読み込まない', () => {
  assert.throws(() => parseKeyFile('[[keys]]\nname = "a"\nsha256 = "short"\ncreated = "x"\nweb_search = false\n'));
  assert.throws(() => parseKeyFile('[[keys]]\nname = "a"\n'));
});

test('コマンドで発行・一覧・失効ができ、キーは一度だけ標準出力に出る', async () => {
  const home = await mkdtemp(join(tmpdir(), 'llm-gateway-home-'));
  const env = { ...process.env, HOME: home };
  const cli = join(import.meta.dirname, '..', '..', 'src', 'cli.ts');
  try {
    const added = await run(process.execPath, [cli, 'keys', 'add', 'phone', '--web-search'], { env });
    const key = added.stdout.trim();
    assert.ok(key.startsWith(KEY_PREFIX));

    const file = await readFile(join(home, '.config', 'llm-gateway', 'keys.toml'), 'utf8');
    assert.ok(file.includes(hashKey(key)));
    assert.ok(!file.includes(key));

    const listed = await run(process.execPath, [cli, 'keys', 'list'], { env });
    assert.match(listed.stdout, /^phone\tcreated=.*\tweb_search=true\n$/);
    assert.ok(!listed.stdout.includes(key));

    await run(process.execPath, [cli, 'keys', 'revoke', 'phone'], { env });
    assert.equal((await run(process.execPath, [cli, 'keys', 'list'], { env })).stdout, '');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
