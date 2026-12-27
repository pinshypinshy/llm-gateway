// HTTP の窓口を、空いているポートで立てるテスト用の補助。

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { staticKeySource } from '../../src/auth/key-source.ts';
import { addKey, type KeyRecord } from '../../src/auth/keys.ts';
import type { Owner } from '../../src/auth/owner.ts';
import type { Config } from '../../src/config.ts';
import type { LogEntry } from '../../src/core/log.ts';
import type { Backend } from '../../src/core/types.ts';
import { createApp } from '../../src/http/app.ts';
import type { CaptureRecord } from '../../src/http/capture.ts';
import type { ClientFiles } from '../../src/http/client-files.ts';
import { UsageLedger } from '../../src/usage/ledger.ts';
import type { WeeklyReset } from '../../src/usage/windows.ts';

export interface TestApp {
  readonly directUrl: string;
  readonly tunnelUrl: string;
  readonly logs: LogEntry[];
  readonly usage: UsageLedger;
  /** 印を付けたキーの中身の記録 */
  readonly captures: CaptureRecord[];
  close(): Promise<void>;
}

export const TEST_CONFIG: Pick<Config, 'limits' | 'auth' | 'models'> = {
  limits: { maxTurns: 4, maxBodyBytes: 1024 * 1024, toolWaitMs: 60_000 },
  auth: { maxFailures: 3, failureWindowMs: 60_000 },
  models: [{
    id: 'claude-example',
    backend: 'claude-cli',
    model: 'claude-mock-1',
    // 100万トークンあたり 1 USD。テストで金額を数えやすくする（架空の値）
    pricing: { base: { input: 1, cacheWrite5m: 1, cacheWrite1h: 1, cacheRead: 1, output: 1 } },
  }],
};

/** 毎週月曜 0:00（UTC） */
export const TEST_WEEKLY_RESET: WeeklyReset = { weekday: 1, minuteOfDay: 0, utcOffsetMinutes: 0 };

/** Web 検索を許可したキーと、許可していないキー */
export function testKeys(): { records: KeyRecord[]; searchKey: string; plainKey: string } {
  const a = addKey([], 'search', { webSearch: true });
  const b = addKey(a.records, 'plain', { webSearch: false });
  return { records: b.records, searchKey: a.key, plainKey: b.key };
}

export async function startTestApp(options: {
  backend: Backend<Owner>;
  keys: readonly KeyRecord[];
  config?: Partial<Pick<Config, 'limits' | 'auth' | 'models'>>;
  pingIntervalMs?: number;
  now?: () => Date;
  /** 配るファイル。立てたあとの URL を埋め込めるよう、あとから中身を足せる Map を渡す */
  clientFiles?: ClientFiles;
}): Promise<TestApp> {
  const logs: LogEntry[] = [];
  const usage = new UsageLedger(TEST_WEEKLY_RESET);
  const captures: CaptureRecord[] = [];
  const app = createApp({
    usage,
    capture: (r) => captures.push(r),
    ...(options.now === undefined ? {} : { now: options.now }),
    config: { ...TEST_CONFIG, ...options.config },
    keys: staticKeySource(options.keys),
    backend: options.backend,
    logger: (e) => logs.push(e),
    ...(options.pingIntervalMs === undefined ? {} : { pingIntervalMs: options.pingIntervalMs }),
    ...(options.clientFiles === undefined ? {} : { clientFiles: options.clientFiles }),
  });
  const direct = await listen(createServer(app.handler('direct')));
  const tunnel = await listen(createServer(app.handler('tunnel')));
  return {
    directUrl: direct.url,
    tunnelUrl: tunnel.url,
    logs,
    usage,
    captures,
    async close() {
      await Promise.all([direct, tunnel].map(({ server }) => {
        server.closeAllConnections();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      }));
    },
  };
}

async function listen(server: Server): Promise<{ server: Server; url: string }> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

export interface SseEvent {
  readonly event: string;
  readonly data: unknown;
}

/** SSE の本文を、イベントの並びにする */
export function parseSse(text: string): SseEvent[] {
  return text
    .split('\n\n')
    .filter((chunk) => chunk.trim() !== '')
    .map((chunk) => {
      const lines = chunk.split('\n');
      const event = lines.find((l) => l.startsWith('event: '))?.slice(7) ?? '';
      const data = lines.find((l) => l.startsWith('data: '))?.slice(6) ?? 'null';
      return { event, data: JSON.parse(data) as unknown };
    });
}

/** SSE のイベントから、答えの文を取り出す */
export function textOf(events: readonly SseEvent[]): string {
  return events
    .map((e) => e.data as { type?: string; delta?: { type?: string; text?: string } })
    .filter((d) => d.type === 'content_block_delta' && d.delta?.type === 'text_delta')
    .map((d) => d.delta?.text ?? '')
    .join('');
}
