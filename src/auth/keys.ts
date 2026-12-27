// キーの発行・失効と、キーのファイルの読み書き（設計書9章「キー」）。
// 保存するのは SHA-256 のハッシュだけ。キーそのものは発行時に一度だけ表示する。

import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parse, stringify } from 'smol-toml';
import { z } from 'zod';

export const KEY_PREFIX = 'lgw-';

/** キーの名前。記録に残すので、短い英数字とハイフンに限る */
export const KEY_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** 発行・失効を断った理由。`keys … --json` の出力で、呼び出し元（管理画面）が見分けるのに使う */
export type KeyErrorCode = 'invalid_name' | 'already_exists' | 'not_found' | 'invalid_limit' | 'invalid_expiry';

export class KeyError extends Error {
  readonly code: KeyErrorCode;
  constructor(code: KeyErrorCode, message: string) {
    super(message);
    this.name = 'KeyError';
    this.code = code;
  }
}

export interface KeyRecord {
  readonly name: string;
  /** キーの SHA-256（16進数） */
  readonly sha256: string;
  /** 作った日時（ISO 8601） */
  readonly created: string;
  /** Web 検索を許可するか（設計書7章） */
  readonly webSearch: boolean;
  /** 使用量の上限。API の料金に換算した USD。ないものは上限なし（設計書9章「使用量と上限」） */
  readonly limits: KeyLimits;
  /** 使用期限（ISO 8601）。この時刻からは使えない。ないものは無期限（設計書9章「キー」） */
  readonly expires?: string;
  /** 要求と応答を中身ごと残すか（設計書10章「中身の記録」）。ないものは残さない */
  readonly capture?: boolean;
}

export interface KeyLimits {
  /** 5時間の枠 */
  readonly fiveHourUsd?: number;
  /** 1週間の枠 */
  readonly weeklyUsd?: number;
}

const KeyFileSchema = z.strictObject({
  keys: z
    .array(
      z.strictObject({
        name: z.string().regex(KEY_NAME_PATTERN),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        created: z.string(),
        web_search: z.boolean(),
        limit_five_hour_usd: z.number().min(0).optional(),
        limit_weekly_usd: z.number().min(0).optional(),
        // 読めない期限は、ファイルが壊れているものとして扱う（黙って無期限にしない）
        expires: z.string().refine((t) => parseIsoDateTime(t) !== undefined, 'not an ISO 8601 date and time with an offset').optional(),
        capture: z.boolean().optional(),
      }),
    )
    .default([]),
});

export function generateKey(): string {
  return KEY_PREFIX + randomBytes(32).toString('base64url');
}

export function hashKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

export function parseKeyFile(text: string): KeyRecord[] {
  const parsed = KeyFileSchema.parse(parse(text));
  const records = parsed.keys.map((k) => ({
    name: k.name,
    sha256: k.sha256,
    created: k.created,
    webSearch: k.web_search,
    limits: {
      ...(k.limit_five_hour_usd === undefined ? {} : { fiveHourUsd: k.limit_five_hour_usd }),
      ...(k.limit_weekly_usd === undefined ? {} : { weeklyUsd: k.limit_weekly_usd }),
    },
    ...(k.expires === undefined ? {} : { expires: parseIsoDateTime(k.expires)!.toISOString() }),
    ...(k.capture === true ? { capture: true } : {}),
  }));
  const names = new Set<string>();
  for (const r of records) {
    if (names.has(r.name)) throw new Error(`duplicate key name: ${r.name}`);
    names.add(r.name);
  }
  return records;
}

export function serializeKeyFile(records: readonly KeyRecord[]): string {
  const header = '# llm-gateway のキー。`llm-gateway keys` で編集する。保存しているのはハッシュだけ\n';
  return header + stringify({
    keys: records.map((r) => ({
      name: r.name,
      sha256: r.sha256,
      created: r.created,
      web_search: r.webSearch,
      ...(r.limits.fiveHourUsd === undefined ? {} : { limit_five_hour_usd: r.limits.fiveHourUsd }),
      ...(r.limits.weeklyUsd === undefined ? {} : { limit_weekly_usd: r.limits.weeklyUsd }),
      ...(r.expires === undefined ? {} : { expires: r.expires }),
      ...(r.capture === true ? { capture: true } : {}),
    })),
  }) + '\n';
}

/** ファイルがなければ、キーは1つもないものとする */
export async function readKeyFile(path: string): Promise<KeyRecord[]> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  return parseKeyFile(text);
}

/** 途中で失敗しても壊れないよう、一時ファイルに書いてから置き換える。本人だけが読める権限にする */
export async function writeKeyFile(path: string, records: readonly KeyRecord[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, serializeKeyFile(records), { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

export function addKey(
  records: readonly KeyRecord[],
  name: string,
  options: { readonly webSearch: boolean; readonly expires?: Date; readonly now?: Date },
): { records: KeyRecord[]; key: string } {
  const now = options.now ?? new Date();
  if (!KEY_NAME_PATTERN.test(name)) {
    throw new KeyError('invalid_name', 'key name must be 1-32 characters of a-z, 0-9 and "-", starting with a letter or digit');
  }
  if (records.some((r) => r.name === name)) throw new KeyError('already_exists', `key "${name}" already exists`);
  if (options.expires !== undefined) checkExpiry(options.expires, now);
  const key = generateKey();
  const record: KeyRecord = {
    name,
    sha256: hashKey(key),
    created: now.toISOString(),
    webSearch: options.webSearch,
    limits: {},
    ...(options.expires === undefined ? {} : { expires: options.expires.toISOString() }),
  };
  return { records: [...records, record], key };
}

export function revokeKey(records: readonly KeyRecord[], name: string): KeyRecord[] {
  if (!records.some((r) => r.name === name)) throw new KeyError('not_found', `key "${name}" does not exist`);
  return records.filter((r) => r.name !== name);
}

/** 上限を変える。null は上限をなくす。指定しなかった枠は変えない */
export function setLimits(
  records: readonly KeyRecord[],
  name: string,
  change: { readonly fiveHourUsd?: number | null; readonly weeklyUsd?: number | null },
): KeyRecord[] {
  if (!records.some((r) => r.name === name)) throw new KeyError('not_found', `key "${name}" does not exist`);
  for (const v of [change.fiveHourUsd, change.weeklyUsd]) {
    if (typeof v === 'number' && !(Number.isFinite(v) && v >= 0)) throw new KeyError('invalid_limit', 'a limit must be a number of 0 or more');
  }
  return records.map((r) => {
    if (r.name !== name) return r;
    const five = change.fiveHourUsd === undefined ? r.limits.fiveHourUsd : change.fiveHourUsd ?? undefined;
    const week = change.weeklyUsd === undefined ? r.limits.weeklyUsd : change.weeklyUsd ?? undefined;
    return {
      ...r,
      limits: { ...(five === undefined ? {} : { fiveHourUsd: five }), ...(week === undefined ? {} : { weeklyUsd: week }) },
    };
  });
}

/** 使用期限を変える。null は無期限にする */
export function setExpiry(records: readonly KeyRecord[], name: string, expires: Date | null, now: Date = new Date()): KeyRecord[] {
  if (!records.some((r) => r.name === name)) throw new KeyError('not_found', `key "${name}" does not exist`);
  if (expires !== null) checkExpiry(expires, now);
  return records.map((r) => {
    if (r.name !== name) return r;
    const { expires: _old, ...rest } = r;
    return expires === null ? rest : { ...rest, expires: expires.toISOString() };
  });
}

/** 要求と応答を中身ごと残すかを変える */
export function setCapture(records: readonly KeyRecord[], name: string, on: boolean): KeyRecord[] {
  if (!records.some((r) => r.name === name)) throw new KeyError('not_found', `key "${name}" does not exist`);
  return records.map((r) => {
    if (r.name !== name) return r;
    const { capture: _old, ...rest } = r;
    return on ? { ...rest, capture: true } : rest;
  });
}

/** 期限が来て使えないか。期限の時刻ちょうどから使えない */
export function isExpired(record: KeyRecord, now: Date): boolean {
  return record.expires !== undefined && Date.parse(record.expires) <= now.getTime();
}

/**
 * コマンドで受け取った期限を読む。
 * 日時は、オフセット付きの ISO 8601（`2027-01-31T00:00+09:00`、`…Z`）だけを受け付ける。オフセットがないと、どの時刻帯か決められないため。
 * 期間は、今からの時間数か日数（`12h`、`30d`）。
 */
export function parseExpiry(text: string, kind: 'at' | 'in', now: Date = new Date()): Date {
  if (kind === 'in') {
    const m = /^([1-9][0-9]{0,5})([hd])$/.exec(text);
    if (m === null) throw new KeyError('invalid_expiry', 'a duration must be a whole number of hours or days, such as 12h or 30d');
    return new Date(now.getTime() + Number(m[1]) * (m[2] === 'h' ? 3_600_000 : 86_400_000));
  }
  const at = parseIsoDateTime(text);
  if (at === undefined) {
    throw new KeyError('invalid_expiry', 'an expiry must be an ISO 8601 date and time with an offset, such as 2027-01-31T00:00+09:00');
  }
  return at;
}

/**
 * オフセット付きの ISO 8601 の日時を読む。秒と小数は省ける。
 * Date.parse は 2月30日を3月2日に繰り上げて読むので、日付と時刻が実在するかを自分で確かめる
 */
export function parseIsoDateTime(text: string): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(text);
  if (m === null) return undefined;
  const [y, mo, d, h, mi, s = 0, ms = 0] = [m[1], m[2], m[3], m[4], m[5], m[6], m[7]?.padEnd(3, '0')].map((v) => (v === undefined ? undefined : Number(v))) as number[];
  const offset = m[8] === undefined ? 0 : (m[8] === '-' ? -1 : 1) * (Number(m[9]) * 60 + Number(m[10]));
  if (h! > 23 || mi! > 59 || s > 59 || Number(m[9] ?? 0) > 23 || Number(m[10] ?? 0) > 59) return undefined;
  const day = new Date(Date.UTC(y!, mo! - 1, d!));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo! - 1 || day.getUTCDate() !== d) return undefined;
  return new Date(Date.UTC(y!, mo! - 1, d!, h!, mi!, s, ms) - offset * 60_000);
}

/** 過ぎた期限は、打ち間違いとみなして断る。すぐ止めたいときは revoke を使う */
function checkExpiry(expires: Date, now: Date): void {
  if (Number.isNaN(expires.getTime())) throw new KeyError('invalid_expiry', 'the expiry is not a valid date');
  if (expires.getTime() <= now.getTime()) throw new KeyError('invalid_expiry', 'the expiry must be in the future');
}
