// キーごとの使用量の帳簿と、上限の確認（設計書9章「使用量と上限」）。
// 書くのはサーバーだけ。コマンド（`usage`）は読むだけにする。2つのプロセスが同じファイルを書かないようにするため。
// 残すのは、キーの名前、作った日時、トークン数、換算した金額だけ。会話の中身は書かない。

import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { costUsd, type CallUsage, type ModelPricing } from './pricing.ts';
import { FIVE_HOURS_MS, weekEnd, weekStart, type WeeklyReset } from './windows.ts';

/** 1時間ごとの履歴を残す長さ */
export const HISTORY_MS = 35 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export interface Totals {
  readonly costUsd: number;
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite5m: number;
  readonly cacheWrite1h: number;
  readonly output: number;
  readonly requests: number;
}

export const ZERO: Totals = { costUsd: 0, input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, requests: 0 };

export interface UsageLimits {
  /** 5時間の枠の上限（USD に換算した金額） */
  readonly fiveHourUsd?: number;
  /** 1週間の枠の上限 */
  readonly weeklyUsd?: number;
}

/**
 * 帳簿でのキー。同じ名前で発行し直したキーに、前のキーの使用量を引き継がないよう、作った日時も合わせて見る
 */
export interface UsageKey {
  readonly name: string;
  readonly created: string;
  readonly limits: UsageLimits;
}

export type Admission =
  | { readonly ok: true }
  | { readonly ok: false; readonly window: 'five_hour' | 'weekly'; readonly resetsAt: Date };

export interface WindowView {
  /** 5時間の枠が始まっていなければ null */
  readonly start: Date | null;
  readonly resetsAt: Date | null;
  readonly limitUsd: number | null;
  readonly totals: Totals;
}

export interface KeyUsageView {
  readonly fiveHour: WindowView;
  readonly weekly: WindowView;
  /** 古い順。使ったときだけある */
  readonly hourly: readonly { readonly hour: Date; readonly totals: Totals }[];
}

interface Window {
  start: number;
  totals: Totals;
}

interface Entry {
  created: string;
  fiveHour: Window | null;
  week: Window | null;
  /** 1時間の始まり（UTC のミリ秒）ごと */
  hourly: Map<number, Totals>;
}

export class UsageLedger {
  readonly #weeklyReset: WeeklyReset;
  readonly #entries: Map<string, Entry>;

  constructor(weeklyReset: WeeklyReset, state?: UsageState) {
    this.#weeklyReset = weeklyReset;
    this.#entries = state === undefined ? new Map() : fromState(state);
  }

  /**
   * リクエストを受けてよいかを確かめる。受けるときは、5時間の枠が始まっていなければ、ここで始める。
   * 1週間の枠を超えて断るリクエストでは、5時間の枠を始めない
   */
  admit(key: UsageKey, now: Date): Admission {
    const entry = this.#entry(key);
    const week = this.#currentWeek(entry, now);
    if (key.limits.weeklyUsd !== undefined && week.totals.costUsd >= key.limits.weeklyUsd) {
      return { ok: false, window: 'weekly', resetsAt: weekEnd(new Date(week.start)) };
    }
    const fiveHour = currentFiveHour(entry, now) ?? (entry.fiveHour = { start: now.getTime(), totals: ZERO });
    if (key.limits.fiveHourUsd !== undefined && fiveHour.totals.costUsd >= key.limits.fiveHourUsd) {
      return { ok: false, window: 'five_hour', resetsAt: new Date(fiveHour.start + FIVE_HOURS_MS) };
    }
    return { ok: true };
  }

  /** 1回のリクエストで使った分を記録する。モデルの呼び出しが1つもなくても、リクエストの数は数える */
  record(key: UsageKey, now: Date, pricing: ModelPricing, calls: readonly CallUsage[]): void {
    const entry = this.#entry(key);
    const add = totalsOf(pricing, calls);
    // 受けたあとで5時間がたった（長いリクエストなど）ときは、いま始まった枠に入れる
    const fiveHour = currentFiveHour(entry, now) ?? (entry.fiveHour = { start: now.getTime(), totals: ZERO });
    fiveHour.totals = sum(fiveHour.totals, add);
    const week = this.#currentWeek(entry, now);
    week.totals = sum(week.totals, add);
    const hour = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
    entry.hourly.set(hour, sum(entry.hourly.get(hour) ?? ZERO, add));
    for (const h of entry.hourly.keys()) if (h < now.getTime() - HISTORY_MS) entry.hourly.delete(h);
  }

  view(key: UsageKey, now: Date): KeyUsageView {
    const stored = this.#entries.get(key.name);
    const entry = stored !== undefined && stored.created === key.created ? stored : undefined;
    const fiveHour = entry === undefined ? undefined : currentFiveHour(entry, now);
    const ws = weekStart(now, this.#weeklyReset).getTime();
    const week = entry?.week !== null && entry?.week.start === ws ? entry.week : undefined;
    return {
      fiveHour: {
        start: fiveHour === undefined ? null : new Date(fiveHour.start),
        resetsAt: fiveHour === undefined ? null : new Date(fiveHour.start + FIVE_HOURS_MS),
        limitUsd: key.limits.fiveHourUsd ?? null,
        totals: fiveHour?.totals ?? ZERO,
      },
      weekly: {
        start: new Date(ws),
        resetsAt: weekEnd(new Date(ws)),
        limitUsd: key.limits.weeklyUsd ?? null,
        totals: week?.totals ?? ZERO,
      },
      hourly: entry === undefined
        ? []
        : [...entry.hourly]
          .filter(([h]) => h >= now.getTime() - HISTORY_MS)
          .sort(([a], [b]) => a - b)
          .map(([h, totals]) => ({ hour: new Date(h), totals })),
    };
  }

  toState(): UsageState {
    return {
      schemaVersion: 1,
      keys: Object.fromEntries(
        [...this.#entries].map(([name, e]) => [name, {
          created: e.created,
          fiveHour: e.fiveHour === null ? null : windowToState(e.fiveHour),
          week: e.week === null ? null : windowToState(e.week),
          hourly: [...e.hourly].sort(([a], [b]) => a - b).map(([h, t]) => ({ hour: new Date(h).toISOString(), ...t })),
        }]),
      ),
    };
  }

  /** 同じ名前でも、作った日時が違えば別のキーとして始め直す */
  #entry(key: UsageKey): Entry {
    const e = this.#entries.get(key.name);
    if (e !== undefined && e.created === key.created) return e;
    const fresh: Entry = { created: key.created, fiveHour: null, week: null, hourly: new Map() };
    this.#entries.set(key.name, fresh);
    return fresh;
  }

  #currentWeek(entry: Entry, now: Date): Window {
    const start = weekStart(now, this.#weeklyReset).getTime();
    if (entry.week === null || entry.week.start !== start) entry.week = { start, totals: ZERO };
    return entry.week;
  }
}

function currentFiveHour(entry: Entry, now: Date): Window | undefined {
  const w = entry.fiveHour;
  return w !== null && now.getTime() >= w.start && now.getTime() < w.start + FIVE_HOURS_MS ? w : undefined;
}

function totalsOf(pricing: ModelPricing, calls: readonly CallUsage[]): Totals {
  let t: Totals = { ...ZERO, requests: 1 };
  for (const c of calls) {
    t = {
      costUsd: t.costUsd + costUsd(pricing, c),
      input: t.input + c.input,
      cacheRead: t.cacheRead + c.cacheRead,
      cacheWrite5m: t.cacheWrite5m + c.cacheWrite5m,
      cacheWrite1h: t.cacheWrite1h + c.cacheWrite1h,
      output: t.output + c.output,
      requests: t.requests,
    };
  }
  return t;
}

function sum(a: Totals, b: Totals): Totals {
  return {
    costUsd: a.costUsd + b.costUsd,
    input: a.input + b.input,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite5m: a.cacheWrite5m + b.cacheWrite5m,
    cacheWrite1h: a.cacheWrite1h + b.cacheWrite1h,
    output: a.output + b.output,
    requests: a.requests + b.requests,
  };
}

// ---- ファイル（~/.local/state/llm-gateway/usage.json） ----

const count = z.number().int().min(0);
const TotalsSchema = z.strictObject({
  costUsd: z.number().min(0),
  input: count,
  cacheRead: count,
  cacheWrite5m: count,
  cacheWrite1h: count,
  output: count,
  requests: count,
});
const time = z.iso.datetime({ offset: true });
const WindowSchema = z.strictObject({ start: time, ...TotalsSchema.shape });
const StateSchema = z.strictObject({
  schemaVersion: z.literal(1),
  keys: z.record(
    z.string(),
    z.strictObject({
      created: z.string(),
      fiveHour: WindowSchema.nullable(),
      week: WindowSchema.nullable(),
      hourly: z.array(z.strictObject({ hour: time, ...TotalsSchema.shape })),
    }),
  ),
});
export type UsageState = z.infer<typeof StateSchema>;

function windowToState(w: Window): z.infer<typeof WindowSchema> {
  return { start: new Date(w.start).toISOString(), ...w.totals };
}

function totalsFrom(t: z.infer<typeof TotalsSchema>): Totals {
  return {
    costUsd: t.costUsd, input: t.input, cacheRead: t.cacheRead, cacheWrite5m: t.cacheWrite5m,
    cacheWrite1h: t.cacheWrite1h, output: t.output, requests: t.requests,
  };
}

function fromState(state: UsageState): Map<string, Entry> {
  const parsed = StateSchema.parse(state);
  return new Map(Object.entries(parsed.keys).map(([name, e]) => [name, {
    created: e.created,
    fiveHour: e.fiveHour === null ? null : { start: Date.parse(e.fiveHour.start), totals: totalsFrom(e.fiveHour) },
    week: e.week === null ? null : { start: Date.parse(e.week.start), totals: totalsFrom(e.week) },
    hourly: new Map(e.hourly.map((h) => [Date.parse(h.hour), totalsFrom(h)])),
  }]));
}

/**
 * ファイルがなければ空の帳簿。壊れていたら例外にする。
 * 黙って空として扱うと、上限まで使ったキーが、また使えるようになってしまうため
 */
export async function readUsageFile(path: string): Promise<UsageState | undefined> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  return StateSchema.parse(JSON.parse(text));
}

/** 一時ファイルに書いてから置き換える。本人だけが読める権限にする */
export async function writeUsageFile(path: string, state: UsageState): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}
