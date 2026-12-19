// 認証に使うキーの一覧を渡す（設計書9章「キー」）。
// キーのファイルは、リクエストのたびに変わったかを確かめて読み直す。発行・失効を、サーバーを起動し直さずに反映するため。

import { readFile, stat } from 'node:fs/promises';
import type { Logger } from '../core/log.ts';
import { parseKeyFile, type KeyRecord } from './keys.ts';

/** いま有効なキーの一覧を返す */
export type KeySource = () => Promise<readonly KeyRecord[]>;

/** 変わらない一覧（テスト用） */
export function staticKeySource(records: readonly KeyRecord[]): KeySource {
  return () => Promise.resolve(records);
}

/**
 * キーのファイルから読む。起動時の読み込みに失敗したら、例外にして起動を止める。
 *
 * - ファイルが変わったかは、inode・更新時刻・大きさで判断する。書くときは一時ファイルから置き換えるので、inode が変わる
 * - 読み直したファイルが壊れていたら、前の一覧を使い続け、警告を記録する（同じ状態のファイルについては1回だけ）
 * - ファイルがなくなったら、キーは1つもないものとする。どのキーも使えない側に倒すため
 */
export async function fileKeySource(path: string, logger: Logger): Promise<KeySource> {
  let signature = await currentSignature(path);
  let records = await load(path, signature);
  /** 同時に来たリクエストが、同じファイルを何度も読まないようにする */
  let pending: Promise<readonly KeyRecord[]> | undefined;

  async function refresh(): Promise<readonly KeyRecord[]> {
    let next: string;
    try {
      next = await currentSignature(path);
    } catch {
      // 権限の誤りなどで確かめられないときも、前の一覧を使い続ける
      logger({ event: 'warning', code: 'keys_reload_failed' });
      return records;
    }
    if (next === signature) return records;
    try {
      records = await load(path, next);
      logger({ event: 'keys_reloaded', keyCount: records.length });
    } catch {
      logger({ event: 'warning', code: 'keys_reload_failed' });
    }
    // 壊れていた場合も、同じ状態のファイルで警告を繰り返さないよう、見た状態を覚える
    signature = next;
    return records;
  }

  return () => {
    pending ??= refresh().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}

const MISSING = 'missing';

async function currentSignature(path: string): Promise<string> {
  try {
    const s = await stat(path, { bigint: true });
    return `${s.ino}:${s.mtimeNs}:${s.size}`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return MISSING;
    throw e;
  }
}

async function load(path: string, signature: string): Promise<KeyRecord[]> {
  if (signature === MISSING) return [];
  try {
    return parseKeyFile(await readFile(path, 'utf8'));
  } catch (e) {
    // stat と読み込みの間に消えた場合も、ないものとして扱う
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}
