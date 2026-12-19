// 上限の枠の区切り（設計書9章「使用量と上限」）。定額プランの枠の形に合わせる。
//   5時間の枠：最初のリクエストで始まり、5時間後に終わる（遡って数える形ではない）
//   1週間の枠：決まった曜日・時刻で区切る。曜日と時刻は設定に書く（プランの戻る時刻に合わせなくてよい）

export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface WeeklyReset {
  /** 0 が日曜 */
  readonly weekday: number;
  /** その日の 0 時からの分 */
  readonly minuteOfDay: number;
  /** 曜日と時刻を表す地方時の、UTC からの差（分）。日本時間は 540 */
  readonly utcOffsetMinutes: number;
}

/** now を含む週の枠の始まり */
export function weekStart(now: Date, reset: WeeklyReset): Date {
  const offsetMs = reset.utcOffsetMinutes * 60_000;
  // 地方時を UTC の時刻として扱って計算し、最後に戻す
  const local = now.getTime() + offsetMs;
  const localMidnight = Math.floor(local / DAY_MS) * DAY_MS;
  const weekday = new Date(localMidnight).getUTCDay();
  let boundary = localMidnight - ((weekday - reset.weekday + 7) % 7) * DAY_MS + reset.minuteOfDay * 60_000;
  if (boundary > local) boundary -= WEEK_MS;
  return new Date(boundary - offsetMs);
}

export function weekEnd(start: Date): Date {
  return new Date(start.getTime() + WEEK_MS);
}

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

/** 設定の書き方（`wed 09:00`、`+09:00`）から作る。合わなければ undefined */
export function parseWeeklyReset(spec: string, utcOffset: string): WeeklyReset | undefined {
  const m = /^(sun|mon|tue|wed|thu|fri|sat) ([01]\d|2[0-3]):([0-5]\d)$/.exec(spec);
  const o = /^([+-])(0\d|1[0-4]):([0-5]\d)$/.exec(utcOffset);
  if (m === null || o === null) return undefined;
  const weekday = WEEKDAYS.indexOf(m[1] as (typeof WEEKDAYS)[number]);
  const sign = o[1] === '-' ? -1 : 1;
  return {
    weekday,
    minuteOfDay: Number(m[2]) * 60 + Number(m[3]),
    utcOffsetMinutes: sign * (Number(o[2]) * 60 + Number(o[3])),
  };
}
