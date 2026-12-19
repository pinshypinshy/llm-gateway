// リクエスト本文の読み込みと検証（設計書3章「受け取った項目の扱い」）。
// 形だけを確かめ、ブロックの種類の検査は裏側（transcript.ts）に任せる。

import type { BetaMessageParam, BetaTextBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import type { Effort } from '../core/types.ts';
import type { ChatRequest } from '../core/types.ts';
import { ApiError } from './errors.ts';

/**
 * CLI に渡せないので無視する項目（設計書3章）。
 * ここにない項目が来たら、意味が変わるおそれがあるので 400 で拒否する。
 */
export const IGNORED_FIELDS = [
  'max_tokens',
  'temperature',
  'top_p',
  'top_k',
  'stop_sequences',
  'metadata',
  'service_tier',
] as const;

const Block = z.looseObject({ type: z.string() });

const MessagesBody = z.looseObject({
  model: z.string().min(1),
  messages: z
    .array(
      z.looseObject({
        role: z.enum(['user', 'assistant', 'system']),
        content: z.union([z.string(), z.array(Block)]).optional(),
      }),
    )
    .min(1),
  system: z.union([z.string(), z.array(z.looseObject({ type: z.literal('text'), text: z.string() }))]).optional(),
  stream: z.boolean().optional(),
  thinking: z.looseObject({ type: z.string() }).optional(),
  output_config: z.looseObject({ effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).nullable().optional() }).optional(),
  tools: z.array(z.unknown()).optional(),
  tool_choice: z.looseObject({ type: z.string() }).optional(),
});

const KNOWN_FIELDS = new Set<string>([
  ...IGNORED_FIELDS,
  'model', 'messages', 'system', 'stream', 'thinking', 'output_config', 'tools', 'tool_choice',
]);

export interface ParsedMessagesRequest {
  /** クライアントが指定したモデル名（設定の対応表で引く前のもの） */
  readonly model: string;
  readonly stream: boolean;
  /** 裏側のモデル名と Web 検索の許可を入れる前の ChatRequest */
  readonly chat: Omit<ChatRequest, 'model' | 'webSearch'>;
  readonly hasTools: boolean;
}

export function parseMessagesRequest(raw: unknown): ParsedMessagesRequest {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw invalid('Request body must be a JSON object.');
  for (const key of Object.keys(raw)) {
    if (!KNOWN_FIELDS.has(key)) throw invalid(`Field '${key}' is not supported.`);
  }
  const parsed = MessagesBody.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw invalid(`Invalid request: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim());
  }
  const body = parsed.data;

  // 段階1には窓口ツールがないので、tools は拒否する（設計書3章）
  const hasTools = body.tools !== undefined && body.tools.length > 0;
  if (hasTools) throw invalid('Tools are not supported yet.');
  if (body.tool_choice !== undefined && body.tool_choice.type !== 'auto' && body.tool_choice.type !== 'none') {
    throw invalid(`tool_choice '${body.tool_choice.type}' is not supported.`);
  }
  // 出力形式の指定など、effort 以外の output_config は意味が変わるので拒否する
  for (const key of Object.keys(body.output_config ?? {})) {
    if (key !== 'effort') throw invalid(`output_config.${key} is not supported.`);
  }

  const system: BetaTextBlockParam[] =
    body.system === undefined ? [] : typeof body.system === 'string' ? [{ type: 'text', text: body.system }] : (body.system as BetaTextBlockParam[]);
  const effort: Effort | undefined = body.output_config?.effort ?? undefined;

  const chat: ParsedMessagesRequest['chat'] = {
    system,
    // 形は確かめた。ブロックの中身は裏側が許可する一覧で確かめる
    messages: body.messages as BetaMessageParam[],
    ...(body.thinking === undefined ? {} : { thinking: body.thinking as NonNullable<ChatRequest['thinking']> }),
    ...(effort === undefined ? {} : { effort }),
  };
  return { model: body.model, stream: body.stream ?? false, chat, hasTools };
}

/** 本文を、上限の大きさまで読み、JSON として解釈する */
export async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw tooLarge();
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw invalid('Request body is not valid JSON.');
  }
}

const invalid = (message: string): ApiError => new ApiError(400, 'invalid_request_error', message);
const tooLarge = (): ApiError => new ApiError(413, 'request_too_large', 'Request body is too large.');
