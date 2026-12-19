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

export const CONFIG_DIR = join(homedir(), '.config', 'llm-gateway');
export const CONFIG_PATH = join(CONFIG_DIR, 'config.toml');
export const KEYS_PATH = join(CONFIG_DIR, 'keys.toml');

const port = z.number().int().min(1).max(65535);
const positiveInt = z.number().int().min(1);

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
        }),
      )
      .min(1),
  })
  .superRefine((c, ctx) => {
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
}

export interface Config {
  readonly listen: { readonly directPort: number; readonly tunnelPort: number };
  readonly limits: { readonly maxTurns: number; readonly maxBodyBytes: number; readonly toolWaitMs: number };
  readonly auth: { readonly maxFailures: number; readonly failureWindowMs: number };
  readonly claudeCli: { readonly workdir: string };
  readonly models: readonly ModelRoute[];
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
    models: c.models.map((m) => ({ id: m.id, backend: m.backend, model: m.model })),
  };
}

export async function loadConfig(path: string = CONFIG_PATH): Promise<Config> {
  return parseConfig(await readFile(path, 'utf8'));
}

function expandHome(path: string): string {
  return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;
}
