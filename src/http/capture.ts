// 印を付けたキーの要求と応答を、中身ごと残す（設計書10章「中身の記録」）。
// ふだんの記録（log.ts）は中身を残さない。答えの質や形を確かめるために、一時的に使う。

import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from './log.ts';

export interface CaptureRecord {
  readonly time: string;
  readonly keyName: string;
  readonly status: number;
  readonly result: string;
  readonly durationMs: number;
  /** 届いた本文。JSON として読めなかったときは残らない */
  readonly request?: unknown;
  /** 返したメッセージ。ストリームのときは、イベントをまとめた形。途中で終わったときは、そこまで */
  readonly response?: unknown;
  /** 返したエラーの本文 */
  readonly error?: unknown;
}

/** 書き込みの失敗で要求を失敗させないよう、戻り値を待たない */
export type CaptureSink = (record: CaptureRecord) => void;

/**
 * `<dir>/<キーの名前>/<時刻>-<乱数>.json` に、1要求1ファイルで書く。
 * 中身には利用者の入力（画像を含む）が入るので、フォルダは 700、ファイルは 600 にする。
 */
export function fileCaptureSink(dir: string, logger: Logger): CaptureSink {
  return (record) => {
    const folder = join(dir, record.keyName);
    const file = join(folder, `${record.time.replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}.json`);
    (async () => {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await writeFile(file, JSON.stringify(record), { mode: 0o600 });
    })().catch(() => logger({ event: 'warning', code: 'capture_write_failed' }));
  };
}
