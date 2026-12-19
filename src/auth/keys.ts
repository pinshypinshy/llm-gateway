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
export type KeyErrorCode = 'invalid_name' | 'already_exists' | 'not_found' | 'invalid_limit';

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
  options: { readonly webSearch: boolean; readonly now?: Date },
): { records: KeyRecord[]; key: string } {
  if (!KEY_NAME_PATTERN.test(name)) {
    throw new KeyError('invalid_name', 'key name must be 1-32 characters of a-z, 0-9 and "-", starting with a letter or digit');
  }
  if (records.some((r) => r.name === name)) throw new KeyError('already_exists', `key "${name}" already exists`);
  const key = generateKey();
  const record: KeyRecord = {
    name,
    sha256: hashKey(key),
    created: (options.now ?? new Date()).toISOString(),
    webSearch: options.webSearch,
    limits: {},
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
