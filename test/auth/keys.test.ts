import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  addKey, hashKey, isExpired, KEY_PREFIX, parseExpiry, parseIsoDateTime, parseKeyFile, readKeyFile, revokeKey, serializeKeyFile,
  setCapture, setExpiry, writeKeyFile,
} from '../../src/auth/keys.ts';

const run = promisify(execFile);

test('キーは接頭辞付きの32バイトの乱数で、保存するのはハッシュだけ', () => {
  const { records, key } = addKey([], 'phone', { webSearch: false, now: new Date('2026-01-01T00:00:00Z') });
  assert.ok(key.startsWith(KEY_PREFIX));
  assert.equal(Buffer.from(key.slice(KEY_PREFIX.length), 'base64url').length, 32);
  assert.deepEqual(records, [
    { name: 'phone', sha256: hashKey(key), created: '2026-01-01T00:00:00.000Z', webSearch: false, limits: {} },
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
    assert.match(listed.stdout, /^phone\tcreated=.*\tweb_search=true\tfive_hour_usd=none\tweekly_usd=none\texpires=none\n$/);
    assert.ok(!listed.stdout.includes(key));

    await run(process.execPath, [cli, 'keys', 'revoke', 'phone'], { env });
    assert.equal((await run(process.execPath, [cli, 'keys', 'list'], { env })).stdout, '');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('--json では、結果もエラーも1つの JSON で標準出力に書き、ハッシュは出さない', async () => {
  const home = await mkdtemp(join(tmpdir(), 'llm-gateway-home-'));
  const env = { ...process.env, HOME: home };
  const cli = join(import.meta.dirname, '..', '..', 'src', 'cli.ts');
  const json = async (...args: string[]): Promise<{ code: number; out: unknown }> => {
    try {
      const r = await run(process.execPath, [cli, ...args, '--json'], { env });
      return { code: 0, out: JSON.parse(r.stdout) };
    } catch (e) {
      const err = e as { code: number; stdout: string };
      return { code: err.code, out: JSON.parse(err.stdout) };
    }
  };
  try {
    const added = await json('keys', 'add', 'phone', '--web-search');
    assert.equal(added.code, 0);
    const out = added.out as { schemaVersion: number; key: { name: string; created: string; webSearch: boolean; limits: unknown }; secret: string };
    assert.equal(out.schemaVersion, 2);
    assert.deepEqual(Object.keys(out).sort(), ['key', 'schemaVersion', 'secret']);
    assert.deepEqual({ ...out.key, created: undefined }, {
      name: 'phone', created: undefined, webSearch: true, limits: { fiveHourUsd: null, weeklyUsd: null }, expires: null,
    });
    assert.ok(out.secret.startsWith(KEY_PREFIX));

    const listed = await json('keys', 'list');
    assert.deepEqual(listed, { code: 0, out: { schemaVersion: 2, keys: [out.key] } });
    assert.ok(!JSON.stringify(listed.out).includes(hashKey(out.secret)));

    const dup = await json('keys', 'add', 'phone');
    assert.equal(dup.code, 1);
    assert.equal((dup.out as { error: { code: string } }).error.code, 'already_exists');
    assert.equal((await json('keys', 'add', 'Bad Name')).code, 1);
    assert.equal(((await json('keys', 'add', 'Bad')).out as { error: { code: string } }).error.code, 'invalid_name');
    assert.equal(((await json('keys', 'revoke', 'laptop')).out as { error: { code: string } }).error.code, 'not_found');
    const usage = await json('keys', 'remove', 'phone');
    assert.equal(usage.code, 2);
    assert.equal((usage.out as { error: { code: string } }).error.code, 'usage');
    assert.equal(((await json('keys', 'list', '--unknown')).out as { error: { code: string } }).error.code, 'usage');

    assert.deepEqual(await json('keys', 'revoke', 'phone'), { code: 0, out: { schemaVersion: 2, revoked: 'phone' } });
    assert.deepEqual(await json('keys', 'list'), { code: 0, out: { schemaVersion: 2, keys: [] } });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

const NOW = new Date('2026-01-01T00:00:00Z');
const code = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: unknown }).code;
  }
  return undefined;
};

test('期限の日時は、オフセット付きの ISO 8601 だけを受け付け、実在しない日時は断る', () => {
  assert.equal(parseIsoDateTime('2027-01-31T00:00+09:00')?.toISOString(), '2027-01-30T15:00:00.000Z');
  assert.equal(parseIsoDateTime('2027-01-31T00:00:30.5Z')?.toISOString(), '2027-01-31T00:00:30.500Z');
  assert.equal(parseIsoDateTime('2027-01-31T00:00-05:30')?.toISOString(), '2027-01-31T05:30:00.000Z');
  for (const bad of ['2027-01-31', '2027-01-31T00:00', '2027-02-30T00:00Z', '2027-01-31T24:00Z', '2027-13-01T00:00Z', '2027-01-31T00:00+24:00', 'tomorrow']) {
    assert.equal(parseIsoDateTime(bad), undefined, bad);
    assert.equal(code(() => parseExpiry(bad, 'at', NOW)), 'invalid_expiry', bad);
  }
});

test('期間は、今からの時間数か日数', () => {
  assert.equal(parseExpiry('12h', 'in', NOW).toISOString(), '2026-01-01T12:00:00.000Z');
  assert.equal(parseExpiry('30d', 'in', NOW).toISOString(), '2026-01-31T00:00:00.000Z');
  for (const bad of ['0d', '1.5d', '30', '1w', '-1d', '', '1000000d']) {
    assert.equal(code(() => parseExpiry(bad, 'in', NOW)), 'invalid_expiry', bad);
  }
});

test('期限付きで発行でき、変えたりなくしたりでき、ファイルに書いて読み戻せる', () => {
  const expires = new Date('2026-02-01T00:00:00Z');
  const { records } = addKey([], 'phone', { webSearch: false, now: NOW, expires });
  assert.equal(records[0]?.expires, '2026-02-01T00:00:00.000Z');
  assert.deepEqual(parseKeyFile(serializeKeyFile(records)), records);
  assert.ok(!isExpired(records[0]!, new Date('2026-01-31T23:59:59Z')));
  assert.ok(isExpired(records[0]!, expires));

  const later = setExpiry(records, 'phone', new Date('2026-03-01T00:00:00+09:00'), NOW);
  assert.equal(later[0]?.expires, '2026-02-28T15:00:00.000Z');
  const none = setExpiry(later, 'phone', null, NOW);
  assert.ok(!('expires' in none[0]!));
  assert.ok(!serializeKeyFile(none).includes('expires'));
});

test('過ぎた期限・ないキーへの期限は断る', () => {
  assert.equal(code(() => addKey([], 'phone', { webSearch: false, now: NOW, expires: NOW })), 'invalid_expiry');
  const { records } = addKey([], 'phone', { webSearch: false, now: NOW });
  assert.equal(code(() => setExpiry(records, 'phone', new Date('2025-12-31T00:00:00Z'), NOW)), 'invalid_expiry');
  assert.equal(code(() => setExpiry(records, 'laptop', null, NOW)), 'not_found');
});

test('手で書いたオフセット付きの期限は読めて、読めない期限はファイルが壊れているものとして扱う', () => {
  const head = `[[keys]]\nname = "a"\nsha256 = "${'0'.repeat(64)}"\ncreated = "x"\nweb_search = false\n`;
  assert.equal(parseKeyFile(`${head}expires = "2027-01-31T00:00+09:00"\n`)[0]?.expires, '2027-01-30T15:00:00.000Z');
  assert.throws(() => parseKeyFile(`${head}expires = "2027-01-31"\n`));
  assert.throws(() => parseKeyFile(`${head}expires = "someday"\n`));
});

test('コマンドで期限付きで発行し、変え、なくせる', async () => {
  const home = await mkdtemp(join(tmpdir(), 'llm-gateway-home-'));
  const env = { ...process.env, HOME: home };
  const cli = join(import.meta.dirname, '..', '..', 'src', 'cli.ts');
  const json = async (...args: string[]): Promise<{ code: number; out: Record<string, unknown> }> => {
    try {
      const r = await run(process.execPath, [cli, ...args, '--json'], { env });
      return { code: 0, out: JSON.parse(r.stdout) };
    } catch (e) {
      const err = e as { code: number; stdout: string };
      return { code: err.code, out: JSON.parse(err.stdout) };
    }
  };
  const expiresOf = (r: { out: Record<string, unknown> }): unknown => (r.out['key'] as { expires: unknown }).expires;
  const errorOf = (r: { out: Record<string, unknown> }): unknown => (r.out['error'] as { code: unknown } | undefined)?.code;
  try {
    const before = Date.now();
    const added = await json('keys', 'add', 'phone', '--expires-in', '30d');
    const expires = Date.parse(expiresOf(added) as string);
    assert.ok(expires >= before + 30 * 86_400_000 && expires <= Date.now() + 30 * 86_400_000);

    assert.equal(expiresOf(await json('keys', 'add', 'tablet', '--expires', '2099-01-31T00:00+09:00')), '2099-01-30T15:00:00.000Z');
    assert.equal(expiresOf(await json('keys', 'set-expiry', 'phone', '--expires', '2099-03-01T00:00Z')), '2099-03-01T00:00:00.000Z');
    assert.equal(expiresOf(await json('keys', 'set-expiry', 'phone', '--expires', 'none')), null);

    const listed = await run(process.execPath, [cli, 'keys', 'list'], { env });
    assert.match(listed.stdout, /^phone\t.*\texpires=none\ntablet\t.*\texpires=2099-01-30T15:00:00\.000Z\n$/);

    assert.equal(errorOf(await json('keys', 'add', 'laptop', '--expires', 'none')), 'invalid_expiry');
    assert.equal(errorOf(await json('keys', 'add', 'laptop', '--expires', '2000-01-01T00:00Z')), 'invalid_expiry');
    assert.equal(errorOf(await json('keys', 'set-expiry', 'phone', '--expires-in', '1w')), 'invalid_expiry');
    assert.equal(errorOf(await json('keys', 'set-expiry', 'laptop', '--expires-in', '1d')), 'not_found');
    assert.equal(errorOf(await json('keys', 'set-expiry', 'phone')), 'usage');
    assert.equal(errorOf(await json('keys', 'add', 'laptop', '--expires-in', '1d', '--expires', '2099-01-01T00:00Z')), 'usage');
    assert.equal(errorOf(await json('keys', 'set-limit', 'phone', '--expires-in', '1d')), 'usage');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('中身の記録の印を付けたり外したりでき、ファイルに書いて読み戻せる', () => {
  const { records } = addKey([], 'phone', { webSearch: false, now: NOW });
  const on = setCapture(records, 'phone', true);
  assert.equal(on[0]?.capture, true);
  assert.deepEqual(parseKeyFile(serializeKeyFile(on)), on);
  const off = setCapture(on, 'phone', false);
  assert.ok(!('capture' in off[0]!));
  assert.ok(!serializeKeyFile(off).includes('capture'));
  assert.equal(code(() => setCapture(records, 'laptop', true)), 'not_found');
});
