// 使用量と上限（設計書9章「使用量と上限」）：料金の換算、枠の区切り、帳簿、ファイル。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { StreamEvent } from '../../src/core/types.ts';
import { UsageCollector } from '../../src/http/log.ts';
import { readUsageFile, UsageLedger, type UsageKey } from '../../src/usage/ledger.ts';
import { costUsd, type ModelPricing } from '../../src/usage/pricing.ts';
import { openUsageStore } from '../../src/usage/store.ts';
import { parseWeeklyReset, weekStart } from '../../src/usage/windows.ts';

// 架空の料金表
const pricing: ModelPricing = {
  base: { input: 1, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, output: 5 },
  longContext: { thresholdTokens: 1000, price: { input: 10, cacheWrite5m: 10, cacheWrite1h: 10, cacheRead: 10, output: 10 } },
};
const call = (c: Partial<{ input: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; output: number }>) =>
  ({ input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, ...c });

test('種類ごとの料金で換算し、入力が長い呼び出しは全体を高い料金にする', () => {
  const small = call({ input: 100, cacheRead: 500, cacheWrite5m: 100, cacheWrite1h: 100, output: 200 });
  assert.ok(Math.abs(costUsd(pricing, small) - (100 * 1 + 500 * 0.1 + 100 * 1.25 + 100 * 2 + 200 * 5) / 1e6) < 1e-12);
  // 入力（キャッシュの読み書きを含む）が 1000 を超える。キャッシュから読んだ分も長さに数える
  const large = call({ input: 1, cacheRead: 1000, output: 1 });
  assert.ok(Math.abs(costUsd(pricing, large) - (1002 * 10) / 1e6) < 1e-12);
});

test('週の区切りは、設定した曜日と時刻（地方時）の直近のもの', () => {
  const reset = parseWeeklyReset('wed 09:00', '+09:00')!;
  // 2026-12-16 は水曜。日本時間 9:00 は UTC 0:00
  assert.equal(weekStart(new Date('2026-12-16T00:00:00Z'), reset).toISOString(), '2026-12-16T00:00:00.000Z');
  assert.equal(weekStart(new Date('2026-12-15T23:59:59Z'), reset).toISOString(), '2026-12-09T00:00:00.000Z');
  assert.equal(weekStart(new Date('2026-12-19T14:00:00Z'), reset).toISOString(), '2026-12-16T00:00:00.000Z');
  // 地方時では日付が変わる時刻（UTC の火曜 20:00 は日本時間の水曜 5:00。まだ前の週）
  assert.equal(weekStart(new Date('2026-12-15T20:00:00Z'), reset).toISOString(), '2026-12-09T00:00:00.000Z');
  assert.equal(parseWeeklyReset('wed 9:00', '+09:00'), undefined);
  assert.deepEqual(parseWeeklyReset('sun 23:30', '-05:00'), { weekday: 0, minuteOfDay: 23 * 60 + 30, utcOffsetMinutes: -300 });
});

const reset = parseWeeklyReset('wed 09:00', '+09:00')!;
const key = (limits: UsageKey['limits'] = {}): UsageKey => ({ name: 'phone', created: '2026-12-01T00:00:00.000Z', limits });
const at = (iso: string): Date => new Date(iso);
// 帳簿のテストでは段階のない料金表を使う。1呼び出しで 1 USD（入力 100万トークン、料金 1）
const flat: ModelPricing = { base: pricing.base };
const oneDollar = [call({ input: 1_000_000 })];

test('5時間の枠は最初のリクエストで始まり、5時間後に戻る', () => {
  const ledger = new UsageLedger(reset);
  const k = key({ fiveHourUsd: 2 });
  assert.deepEqual(ledger.admit(k, at('2026-12-17T01:00:00Z')), { ok: true });
  ledger.record(k, at('2026-12-17T01:00:10Z'), flat, oneDollar);
  ledger.record(k, at('2026-12-17T03:00:00Z'), flat, oneDollar);
  const refused = ledger.admit(k, at('2026-12-17T05:59:59Z'));
  assert.deepEqual(refused, { ok: false, window: 'five_hour', resetsAt: at('2026-12-17T06:00:00Z') });
  // 5時間たてば、次のリクエストで新しい枠が始まる
  assert.deepEqual(ledger.admit(k, at('2026-12-17T06:00:00Z')), { ok: true });
  const v = ledger.view(k, at('2026-12-17T06:00:01Z'));
  assert.equal(v.fiveHour.start?.toISOString(), '2026-12-17T06:00:00.000Z');
  assert.equal(v.fiveHour.totals.costUsd, 0);
  assert.equal(v.weekly.totals.costUsd, 2);
  assert.equal(v.weekly.totals.requests, 2);
});

test('1週間の枠を超えたら断り、5時間の枠は始めない。週が変われば戻る', () => {
  const ledger = new UsageLedger(reset);
  const k = key({ weeklyUsd: 1 });
  ledger.admit(k, at('2026-12-17T01:00:00Z'));
  ledger.record(k, at('2026-12-17T01:00:00Z'), flat, oneDollar);
  // 5時間の枠が終わった後に来たリクエスト
  const refused = ledger.admit(k, at('2026-12-18T01:00:00Z'));
  assert.deepEqual(refused, { ok: false, window: 'weekly', resetsAt: at('2026-12-23T00:00:00Z') });
  assert.equal(ledger.view(k, at('2026-12-18T01:00:00Z')).fiveHour.start, null);
  assert.deepEqual(ledger.admit(k, at('2026-12-23T00:00:00Z')), { ok: true });
});

test('上限のないキーは断らない。同じ名前で発行し直したキーは、前の使用量を引き継がない', () => {
  const ledger = new UsageLedger(reset);
  ledger.record(key(), at('2026-12-17T01:00:00Z'), flat, oneDollar);
  assert.deepEqual(ledger.admit(key(), at('2026-12-17T01:00:00Z')), { ok: true });
  const reissued: UsageKey = { name: 'phone', created: '2026-12-17T02:00:00.000Z', limits: { weeklyUsd: 0.5 } };
  assert.equal(ledger.view(reissued, at('2026-12-17T02:00:00Z')).weekly.totals.costUsd, 0);
  assert.deepEqual(ledger.admit(reissued, at('2026-12-17T02:00:00Z')), { ok: true });
});

test('1時間ごとの履歴を残し、35日より古いものは消す', () => {
  const ledger = new UsageLedger(reset);
  ledger.record(key(), at('2026-11-01T00:10:00Z'), flat, oneDollar);
  ledger.record(key(), at('2026-12-17T01:10:00Z'), flat, oneDollar);
  ledger.record(key(), at('2026-12-17T01:50:00Z'), flat, [call({ output: 1 })]);
  const hourly = ledger.view(key(), at('2026-12-17T02:00:00Z')).hourly;
  assert.deepEqual(hourly.map((h) => [h.hour.toISOString(), h.totals.requests, h.totals.output]), [
    ['2026-12-17T01:00:00.000Z', 2, 1],
  ]);
});

test('帳簿はファイルに書かれ、開き直しても続きから数える。壊れていたら開かない', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'llm-gateway-usage-'));
  try {
    const path = join(dir, 'state', 'usage.json');
    const k = key({ fiveHourUsd: 1 });
    const store = await openUsageStore(path, reset, () => assert.fail('save failed'));
    store.admit(k, at('2026-12-17T01:00:00Z'));
    store.record(k, at('2026-12-17T01:00:00Z'), flat, oneDollar);
    // 書き出しを待つ
    for (let i = 0; i < 50 && (await readUsageFile(path)) === undefined; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.ok(!(await readFile(path, 'utf8')).includes('lgw-'));

    const reopened = await openUsageStore(path, reset, () => {});
    assert.equal(reopened.admit(k, at('2026-12-17T02:00:00Z')).ok, false);

    await writeFile(path, '{ broken');
    await assert.rejects(openUsageStore(path, reset, () => {}));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('キャッシュへの書き込みは、message_start の内訳で分け、内訳がない分と後から増えた分は1時間として数える', () => {
  const c = new UsageCollector();
  const start = (usage: object): StreamEvent => ({
    type: 'message_start',
    message: {
      id: 'msg', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 100, ...usage },
    },
  } as unknown as StreamEvent);
  const delta = (usage: object): StreamEvent =>
    ({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage } as unknown as StreamEvent);
  c.push(start({ cache_creation_input_tokens: 30, cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 10 } }));
  c.push(delta({ output_tokens: 7, cache_creation_input_tokens: 40 }));
  c.push(start({ cache_creation_input_tokens: 5, cache_creation: null }));
  c.push(delta({ output_tokens: 3 }));
  assert.deepEqual(c.calls, [
    { input: 10, cacheRead: 100, cacheWrite5m: 20, cacheWrite1h: 20, output: 7 },
    { input: 10, cacheRead: 100, cacheWrite5m: 0, cacheWrite1h: 5, output: 3 },
  ]);
});
