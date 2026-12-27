// 使用量のコマンド（keys set-limit、usage）。一時的な HOME で動かす。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { promisify } from 'node:util';
import { readKeyFile } from '../../src/auth/keys.ts';
import { UsageLedger, writeUsageFile } from '../../src/usage/ledger.ts';
import { parseWeeklyReset } from '../../src/usage/windows.ts';

const run = promisify(execFile);
const cli = join(import.meta.dirname, '..', '..', 'src', 'cli.ts');
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'llm-gateway-home-'));
  await mkdir(join(home, '.config', 'llm-gateway'), { recursive: true });
  const example = await readFile(join(import.meta.dirname, '..', '..', 'config.example.toml'), 'utf8');
  await writeFile(join(home, '.config', 'llm-gateway', 'config.toml'), example);
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function json(...args: string[]): Promise<{ code: number; out: Record<string, unknown> }> {
  try {
    const r = await run(process.execPath, [cli, ...args, '--json'], { env: { ...process.env, HOME: home } });
    return { code: 0, out: JSON.parse(r.stdout) };
  } catch (e) {
    const err = e as { code: number; stdout: string };
    return { code: err.code, out: JSON.parse(err.stdout) };
  }
}

test('keys set-limit で上限を変え、none でなくし、指定しなかった枠は変えない', async () => {
  await json('keys', 'add', 'phone');
  const set = await json('keys', 'set-limit', 'phone', '--five-hour-usd', '2.5', '--weekly-usd', '20');
  assert.deepEqual((set.out['key'] as { limits: unknown }).limits, { fiveHourUsd: 2.5, weeklyUsd: 20 });
  await json('keys', 'set-limit', 'phone', '--five-hour-usd', 'none');
  const [record] = await readKeyFile(join(home, '.config', 'llm-gateway', 'keys.toml'));
  assert.deepEqual(record?.limits, { weeklyUsd: 20 });

  const codeOf = (r: { out: Record<string, unknown> }): unknown => (r.out['error'] as { code: string } | undefined)?.code;
  assert.equal(codeOf(await json('keys', 'set-limit', 'phone', '--weekly-usd=-1')), 'invalid_limit');
  assert.equal(codeOf(await json('keys', 'set-limit', 'phone', '--weekly-usd', 'abc')), 'invalid_limit');
  assert.equal(codeOf(await json('keys', 'set-limit', 'laptop', '--weekly-usd', '1')), 'not_found');
  assert.equal(codeOf(await json('keys', 'set-limit', 'phone')), 'usage');
  assert.equal(codeOf(await json('keys', 'add', 'tablet', '--weekly-usd', '1')), 'usage');
});

test('usage で、いまあるキーの枠ごとの使用量と1時間ごとの履歴を出す。帳簿がなければ0', async () => {
  await json('keys', 'add', 'phone');
  await json('keys', 'set-limit', 'phone', '--weekly-usd', '20');
  const empty = await json('usage');
  assert.equal(empty.code, 0);
  const [first] = empty.out['usage'] as { name: string; fiveHour: { start: unknown; totals: { costUsd: number } }; weekly: { limitUsd: number } }[];
  assert.equal(first?.name, 'phone');
  assert.equal(first?.fiveHour.start, null);
  assert.equal(first?.weekly.limitUsd, 20);

  // サーバーが書いた帳簿の代わりに、テストで書く
  const [record] = await readKeyFile(join(home, '.config', 'llm-gateway', 'keys.toml'));
  const ledger = new UsageLedger(parseWeeklyReset('wed 09:00', '+09:00')!);
  const k = { name: 'phone', created: record!.created, limits: record!.limits };
  const now = new Date();
  ledger.admit(k, now);
  ledger.record(k, now, { base: { input: 1, cacheWrite5m: 1, cacheWrite1h: 1, cacheRead: 1, output: 1 } }, [
    { input: 500_000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 },
  ]);
  ledger.record({ name: 'revoked-key', created: 'x', limits: {} }, now, { base: { input: 1, cacheWrite5m: 1, cacheWrite1h: 1, cacheRead: 1, output: 1 } }, []);
  await writeUsageFile(join(home, '.local', 'state', 'llm-gateway', 'usage.json'), ledger.toState());

  const used = await json('usage');
  const list = used.out['usage'] as { name: string; fiveHour: { totals: { costUsd: number } }; weekly: { totals: { costUsd: number } }; hourly: unknown[] }[];
  // 失効したキーは出さない
  assert.deepEqual(list.map((u) => u.name), ['phone']);
  assert.equal(list[0]?.fiveHour.totals.costUsd, 0.5);
  assert.equal(list[0]?.weekly.totals.costUsd, 0.5);
  assert.equal(list[0]?.hourly.length, 1);
  assert.equal(used.out['schemaVersion'], 2);
});

test('keys set-capture で中身の記録の印を付けたり外したりし、ほかの項目は変えない', async () => {
  await json('keys', 'add', 'phone');
  await json('keys', 'set-limit', 'phone', '--weekly-usd', '20');
  assert.equal((await json('keys', 'set-capture', 'phone', 'on')).code, 0);
  const path = join(home, '.config', 'llm-gateway', 'keys.toml');
  const [on] = await readKeyFile(path);
  assert.equal(on?.capture, true);
  assert.deepEqual(on?.limits, { weeklyUsd: 20 });
  const list = await run(process.execPath, [cli, 'keys', 'list'], { env: { ...process.env, HOME: home } });
  assert.match(list.stdout, /\tcapture=on\n/);
  await json('keys', 'set-capture', 'phone', 'off');
  const [off] = await readKeyFile(path);
  assert.equal(off?.capture, undefined);

  const codeOf = (r: { out: Record<string, unknown> }): unknown => (r.out['error'] as { code: string } | undefined)?.code;
  assert.equal(codeOf(await json('keys', 'set-capture', 'phone')), 'usage');
  assert.equal(codeOf(await json('keys', 'set-capture', 'phone', 'yes')), 'usage');
  assert.equal(codeOf(await json('keys', 'set-capture', 'laptop', 'on')), 'not_found');
  assert.equal(codeOf(await json('keys', 'list', 'phone', 'on')), 'usage');
});
