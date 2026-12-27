// 設定の読み込みと検証（設計書11章「設定」）。
// 本物の設定はリポジトリの外（~/.config/llm-gateway/）に置く。例は config.example.toml。
//
// 裏側の接続先（Upstream）は設定から作らない。本番は必ずログイン済みのプランを使い、
// 模擬の API への接続はテストでだけ作る（設計書11章「模擬の API への接続」）。

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { z } from 'zod';
import type { ModelPricing, Price } from './usage/pricing.ts';
import { parseWeeklyReset, type WeeklyReset } from './usage/windows.ts';

export const CONFIG_DIR = join(homedir(), '.config', 'llm-gateway');
export const CONFIG_PATH = join(CONFIG_DIR, 'config.toml');
export const KEYS_PATH = join(CONFIG_DIR, 'keys.toml');

const port = z.number().int().min(1).max(65535);
const positiveInt = z.number().int().min(1);
/** 100万トークンあたりの USD（設計書9章「使用量と上限」） */
const PriceSchema = z.strictObject({
  input: z.number().min(0),
  cache_write_5m: z.number().min(0),
  cache_write_1h: z.number().min(0),
  cache_read: z.number().min(0),
  output: z.number().min(0),
});

const ConfigSchema = z
  .strictObject({
    listen: z.strictObject({
      /** 直接つなぐ用。CF-Connecting-IP を信用しない */
      direct_port: port,
      /** cloudflared の転送先。CF-Connecting-IP を信用する */
      tunnel_port: port,
    }),
    limits: z
      .strictObject({
        max_turns: positiveInt.default(4),
        max_body_mb: positiveInt.default(32),
        tool_wait_minutes: positiveInt.default(60),
      })
      .prefault({}),
    auth: z
      .strictObject({
        max_failures: positiveInt.default(10),
        failure_window_minutes: positiveInt.default(10),
      })
      .prefault({}),
    claude_cli: z.strictObject({
      /** CLI の作業フォルダ。サーバー専用の空フォルダにする */
      workdir: z.string().min(1),
    }),
    models: z
      .array(
        z.strictObject({
          /** クライアントに見せる名前。`claude` か `anthropic` を含める（設計書3章） */
          id: z.string().regex(/claude|anthropic/, 'model id must contain "claude" or "anthropic"'),
          backend: z.literal('claude-cli'),
          /** 裏側での実際のモデル名 */
          model: z.string().min(1),
          /** 使用量を API の料金に換算するための料金表。上限を確かめるのに使うので、省略できない */
          price: PriceSchema,
          /** 入力が threshold_tokens を超える呼び出しの料金（Haiku 5.5 など） */
          long_context: z.strictObject({ threshold_tokens: positiveInt, price: PriceSchema }).optional(),
        }),
      )
      .min(1),
    usage: z.strictObject({
      /** 1週間の枠が戻る曜日と時刻（`wed 09:00`）。プランの「設定 > 使用状況」に出るものに合わせてもよい */
      weekly_reset: z.string(),
      /** weekly_reset の地方時の、UTC からの差（`+09:00`） */
      utc_offset: z.string(),
      /** 使用量の帳簿 */
      file: z.string().min(1).default('~/.local/state/llm-gateway/usage.json'),
    }),
    client: z
      .strictObject({
        /**
         * クライアントのセットアップ用スクリプトに埋め込む、このサーバーの URL（設計書10章「クライアントのセットアップ」）。
         * 要求のヘッダーから作らないのは、偽ったヘッダーで別の接続先を埋め込ませないため。
         * スクリプトに文字列として埋め込むので、引用符などが入りえない形（https、ホスト名、ポート）に限る
         */
        public_url: z
          .string()
          .regex(/^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/, 'https://<host>[:port] (no path, no trailing slash)')
          .optional(),
      })
      .prefault({}),
    capture: z
      .strictObject({
        /** 印を付けたキーの要求と応答を残すフォルダ（設計書10章「中身の記録」） */
        dir: z.string().min(1).default('~/.local/state/llm-gateway/capture'),
      })
      .prefault({}),
    admin: z
      .strictObject({
        /** 管理の窓口の Unix ドメインソケット（設計書9章「管理画面からの操作」） */
        socket: z.string().min(1).default('~/.local/state/llm-gateway/admin.sock'),
      })
      .prefault({}),
  })
  .superRefine((c, ctx) => {
    if (parseWeeklyReset(c.usage.weekly_reset, c.usage.utc_offset) === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'weekly_reset must look like "wed 09:00" and utc_offset like "+09:00"',
        path: ['usage'],
      });
    }
    if (c.listen.direct_port === c.listen.tunnel_port) {
      ctx.addIssue({ code: 'custom', message: 'direct_port and tunnel_port must differ', path: ['listen'] });
    }
    const ids = new Set<string>();
    for (const m of c.models) {
      if (ids.has(m.id)) ctx.addIssue({ code: 'custom', message: `duplicate model id: ${m.id}`, path: ['models'] });
      ids.add(m.id);
    }
  });

export interface ModelRoute {
  readonly id: string;
  readonly backend: 'claude-cli';
  readonly model: string;
  readonly pricing: ModelPricing;
}

export interface Config {
  readonly listen: { readonly directPort: number; readonly tunnelPort: number };
  readonly limits: { readonly maxTurns: number; readonly maxBodyBytes: number; readonly toolWaitMs: number };
  readonly auth: { readonly maxFailures: number; readonly failureWindowMs: number };
  readonly claudeCli: { readonly workdir: string };
  readonly models: readonly ModelRoute[];
  readonly usage: { readonly weeklyReset: WeeklyReset; readonly file: string };
  readonly admin: { readonly socket: string };
  readonly capture: { readonly dir: string };
  /** 省略すると、セットアップ用スクリプトを配らない */
  readonly client: { readonly publicUrl?: string };
}

export function parseConfig(text: string): Config {
  const c = ConfigSchema.parse(parse(text));
  return {
    listen: { directPort: c.listen.direct_port, tunnelPort: c.listen.tunnel_port },
    limits: {
      maxTurns: c.limits.max_turns,
      maxBodyBytes: c.limits.max_body_mb * 1024 * 1024,
      toolWaitMs: c.limits.tool_wait_minutes * 60_000,
    },
    auth: { maxFailures: c.auth.max_failures, failureWindowMs: c.auth.failure_window_minutes * 60_000 },
    claudeCli: { workdir: expandHome(c.claude_cli.workdir) },
    models: c.models.map((m) => ({
      id: m.id,
      backend: m.backend,
      model: m.model,
      pricing: {
        base: price(m.price),
        ...(m.long_context === undefined
          ? {}
          : { longContext: { thresholdTokens: m.long_context.threshold_tokens, price: price(m.long_context.price) } }),
      },
    })),
    usage: {
      weeklyReset: parseWeeklyReset(c.usage.weekly_reset, c.usage.utc_offset)!,
      file: expandHome(c.usage.file),
    },
    admin: { socket: expandHome(c.admin.socket) },
    capture: { dir: expandHome(c.capture.dir) },
    client: c.client.public_url === undefined ? {} : { publicUrl: c.client.public_url },
  };
}

export async function loadConfig(path: string = CONFIG_PATH): Promise<Config> {
  return parseConfig(await readFile(path, 'utf8'));
}

function price(p: z.infer<typeof PriceSchema>): Price {
  return {
    input: p.input,
    cacheWrite5m: p.cache_write_5m,
    cacheWrite1h: p.cache_write_1h,
    cacheRead: p.cache_read,
    output: p.output,
  };
}

function expandHome(path: string): string {
  return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;
}
