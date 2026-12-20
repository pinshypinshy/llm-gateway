// キーと使用量の JSON の形（設計書9章「管理画面からの操作」）。
// コマンドの --json と、管理の窓口（admin.sock）の応答で同じ形を使う。管理画面（server-console）がこの形を読むので、
// 形を変えるときは SCHEMA_VERSION を上げる。

import type { KeyErrorCode, KeyRecord } from '../auth/keys.ts';
import type { KeyUsageView, Totals, WindowView } from '../usage/ledger.ts';

// 2：キーに expires（使用期限）を足した
export const SCHEMA_VERSION = 2;

/** ハッシュは含めない */
export interface KeySummary {
  readonly name: string;
  readonly created: string;
  readonly webSearch: boolean;
  /** USD に換算した金額。null は上限なし */
  readonly limits: { readonly fiveHourUsd: number | null; readonly weeklyUsd: number | null };
  /** 使用期限（ISO 8601、UTC）。null は無期限 */
  readonly expires: string | null;
}

export interface WindowJson {
  /** 5時間の枠が始まっていなければ null */
  readonly start: string | null;
  readonly resetsAt: string | null;
  readonly limitUsd: number | null;
  readonly totals: Totals;
}

export interface KeyUsageJson {
  readonly name: string;
  readonly created: string;
  readonly fiveHour: WindowJson;
  readonly weekly: WindowJson;
  /** 1時間ごと（古い順。使った時間だけ）。直近35日分 */
  readonly hourly: readonly ({ readonly hour: string } & Totals)[];
}

/** usage：使い方の誤り。failed：ファイルの読み書きの失敗など、ほかの失敗 */
export type ErrorCode = KeyErrorCode | 'usage' | 'failed';

type Envelope<T> = { readonly schemaVersion: typeof SCHEMA_VERSION } & T;
export type IssuedJson = Envelope<{ readonly key: KeySummary; readonly secret: string }>;
export type KeyJson = Envelope<{ readonly key: KeySummary }>;
export type RevokedJson = Envelope<{ readonly revoked: string }>;
export type KeysJson = Envelope<{ readonly keys: readonly KeySummary[] }>;
export type UsageJson = Envelope<{ readonly now: string; readonly usage: readonly KeyUsageJson[] }>;
export type ErrorJson = Envelope<{ readonly error: { readonly code: ErrorCode; readonly message: string } }>;
export type JsonOutput = IssuedJson | KeyJson | RevokedJson | KeysJson | UsageJson | ErrorJson;

export function keySummary(r: KeyRecord): KeySummary {
  return {
    name: r.name,
    created: r.created,
    webSearch: r.webSearch,
    limits: { fiveHourUsd: r.limits.fiveHourUsd ?? null, weeklyUsd: r.limits.weeklyUsd ?? null },
    expires: r.expires ?? null,
  };
}

export function keyUsageJson(r: KeyRecord, v: KeyUsageView): KeyUsageJson {
  return {
    name: r.name,
    created: r.created,
    fiveHour: windowJson(v.fiveHour),
    weekly: windowJson(v.weekly),
    hourly: v.hourly.map((h) => ({ hour: h.hour.toISOString(), ...h.totals })),
  };
}

function windowJson(w: WindowView): WindowJson {
  return {
    start: w.start?.toISOString() ?? null,
    resetsAt: w.resetsAt?.toISOString() ?? null,
    limitUsd: w.limitUsd,
    totals: w.totals,
  };
}
