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
 * 本文に base64 の画像があれば、同じ名前に `-image-<番号>.<拡張子>` を付けたファイルにも書き出す（JSON の中身は変えない）。
 * 中身には利用者の入力（画像を含む）が入るので、フォルダは 700、ファイルは 600 にする。
 */
export function fileCaptureSink(dir: string, logger: Logger): CaptureSink {
  return (record) => {
    const folder = join(dir, record.keyName);
    const stem = `${record.time.replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`;
    (async () => {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await writeFile(join(folder, `${stem}.json`), JSON.stringify(record), { mode: 0o600 });
      await writeImages(join(folder, stem), record.request);
    })().catch(() => logger({ event: 'warning', code: 'capture_write_failed' }));
  };
}

/** 画像を `<stem>-image-<番号>.<拡張子>` に書き出し、書いたファイルのパスを返す。番号は本文に出てくる順で1から */
export async function writeImages(stem: string, request: unknown): Promise<string[]> {
  const written: string[] = [];
  for (const [i, image] of findImages(request).entries()) {
    const path = `${stem}-image-${i + 1}.${image.extension}`;
    await writeFile(path, image.bytes, { mode: 0o600 });
    written.push(path);
  }
  return written;
}

export interface CapturedImage {
  readonly extension: string;
  readonly bytes: Buffer;
}

const EXTENSIONS: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/**
 * 本文の中の、base64 の画像のブロック（`{ type: 'image', source: { type: 'base64', media_type, data } }`）を、出てくる順に集める。
 * ツールの結果の中の画像も拾えるよう、本文全体をたどる。URL の画像は中身がないので拾わない
 */
export function findImages(value: unknown): CapturedImage[] {
  const found: CapturedImage[] = [];
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const item of v) visit(item);
      return;
    }
    if (v === null || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    const source = o['source'] as Record<string, unknown> | undefined;
    if (o['type'] === 'image' && source?.['type'] === 'base64' && typeof source['data'] === 'string') {
      const mediaType = typeof source['media_type'] === 'string' ? source['media_type'] : '';
      found.push({ extension: EXTENSIONS[mediaType] ?? 'bin', bytes: Buffer.from(source['data'], 'base64') });
      return;
    }
    for (const child of Object.values(o)) visit(child);
  };
  visit(value);
  return found;
}
