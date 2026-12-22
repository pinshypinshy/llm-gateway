// リクエスト本文の読み込みと検証（設計書3章「受け取った項目の扱い」）。
// 形だけを確かめ、ブロックの種類の検査は裏側（transcript.ts）に任せる。

import type { BetaMessageParam, BetaTextBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import type { BlockShape, CacheBreakpoint, RequestLayout, RequestSize } from '../core/log.ts';
import type { ChatRequest, ClientTool, Effort } from '../core/types.ts';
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

/**
 * クライアントのツール。窓口ツールとして写せるもの（名前・説明・入力スキーマ）だけを受け付ける。
 * `strict`、`defer_loading` など、CLI に渡せない指定は意味が変わるので拒否する（設計書3章）。
 * 名前の文字は、窓口ツールの名前（`mcp__client__<名前>`）にしても崩れない範囲に限る。
 */
const Tool = z.strictObject({
  type: z.literal('custom').optional(),
  name: z.string().regex(/^[A-Za-z0-9_-]+$/),
  description: z.string().optional(),
  input_schema: z.looseObject({ type: z.literal('object') }),
  cache_control: z.unknown().optional(),
});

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
  tools: z.array(z.looseObject({})).optional(),
  tool_choice: z.looseObject({ type: z.string() }).optional(),
});

const KNOWN_FIELDS = new Set<string>([
  ...IGNORED_FIELDS,
  'model', 'messages', 'system', 'stream', 'thinking', 'output_config', 'tools', 'tool_choice', 'context_management',
]);

/**
 * `context_management` のうち、無視しても意味が変わらない形：思考ブロックをすべて残す指定だけ。
 * クライアントの Claude Code が毎回付けてくる（設計書12章）。それ以外の編集（古いツールの結果を消すなど）は拒否する
 */
function isNoopContextManagement(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const { edits, ...rest } = value as { edits?: unknown };
  if (Object.keys(rest).length > 0 || !Array.isArray(edits)) return false;
  return edits.every((e: unknown) => {
    if (typeof e !== 'object' || e === null) return false;
    const { type, keep, ...others } = e as { type?: unknown; keep?: unknown };
    const keepAll = keep === 'all' || (typeof keep === 'object' && keep !== null && (keep as { type?: unknown }).type === 'all' && Object.keys(keep).length === 1);
    return type === 'clear_thinking_20251015' && keepAll && Object.keys(others).length === 0;
  });
}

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
  if ('context_management' in raw && (raw as { context_management?: unknown }).context_management != null
    && !isNoopContextManagement((raw as { context_management?: unknown }).context_management)) {
    throw invalid('context_management is not supported, except keeping all thinking blocks.');
  }

  const tools = parseTools(body.tools ?? []);
  const hasTools = tools.length > 0;
  // CLI にはツールの使い方を強制する手段がないので、auto（指定なしと同じ）だけを受け付ける。
  // none は、ツールがないときだけ意味が変わらない
  if (body.tool_choice !== undefined) {
    const { type, ...rest } = body.tool_choice;
    const allowed = type === 'auto' || (type === 'none' && !hasTools);
    if (!allowed) throw invalid(`tool_choice '${type}' is not supported.`);
    const extra = Object.keys(rest)[0];
    if (extra !== undefined) throw invalid(`tool_choice.${extra} is not supported.`);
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
    tools,
    ...(body.thinking === undefined ? {} : { thinking: body.thinking as NonNullable<ChatRequest['thinking']> }),
    ...(effort === undefined ? {} : { effort }),
  };
  return { model: body.model, stream: body.stream ?? false, chat, hasTools };
}

function parseTools(raw: readonly Record<string, unknown>[]): ClientTool[] {
  const names = new Set<string>();
  return raw.map((t, i) => {
    if (t['type'] !== undefined && t['type'] !== 'custom') {
      // Anthropic 側で動くツール（web_search_* など）は、窓口ツールにできない
      throw invalid(`Tool type '${String(t['type'])}' is not supported.`);
    }
    const parsed = Tool.safeParse(t);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = ['tools', i, ...(issue?.path ?? [])].join('.');
      const detail = issue?.code === 'unrecognized_keys' ? `field '${issue.keys.join("', '")}' is not supported` : (issue?.message ?? '');
      throw invalid(`Invalid request: ${where} ${detail}`.trim());
    }
    const { name, description, input_schema } = parsed.data;
    if (names.has(name)) throw invalid(`Tool name '${name}' is duplicated.`);
    names.add(name);
    return { name, ...(description === undefined ? {} : { description }), inputSchema: input_schema };
  });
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

/**
 * 要求の大きさの内訳を数える（設計書10章「記録」）。数だけを返し、中身は返さない。
 * 検査の前に呼ぶので、形が崩れた本文でも例外を出さない
 */
export function measureRequest(raw: unknown): RequestSize | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const body = raw as Record<string, unknown>;
  const chars = (v: unknown): number => (v === undefined ? 0 : (JSON.stringify(v)?.length ?? 0));
  return {
    bodyChars: chars(body),
    messages: Array.isArray(body['messages']) ? body['messages'].length : 0,
    messageChars: chars(body['messages']),
    systemChars: chars(body['system']),
    tools: Array.isArray(body['tools']) ? body['tools'].length : 0,
    toolChars: chars(body['tools']),
  };
}

const BLOCK_TYPES = new Set<BlockShape['type']>(['text', 'image', 'document', 'thinking', 'redacted_thinking', 'tool_use', 'tool_result']);
/** 記録が膨らまないよう、区切りとブロックの数に上限を設ける（API の区切りは4つまで） */
const MAX_BREAKPOINTS = 8;
const MAX_BLOCKS = 32;

/**
 * キャッシュの区切りの位置と、最後のメッセージの形を数える（設計書10章「記録」）。数と決まった名前だけを返す。
 * 検査の前に呼ぶので、形が崩れた本文でも例外を出さない
 */
export function measureLayout(raw: unknown): RequestLayout | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const body = raw as Record<string, unknown>;
  const chars = (v: unknown): number => (v === undefined ? 0 : (JSON.stringify(v)?.length ?? 0));
  const record = (v: unknown): Record<string, unknown> | undefined =>
    typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  const ttlOf = (v: unknown): CacheBreakpoint['ttl'] | undefined => {
    const c = record(record(v)?.['cache_control']);
    if (c === undefined) return undefined;
    return c['ttl'] === undefined || c['ttl'] === '5m' ? '5m' : c['ttl'] === '1h' ? '1h' : 'other';
  };
  const breakpoints: CacheBreakpoint[] = [];
  // part の中のブロックを順に見て、区切りの位置と、そこまでの文字数を数える。文字数は配列を JSON にしたときの長さに合わせる
  const scan = (part: CacheBreakpoint['part'], blocks: unknown, message?: number, offset = 0): void => {
    if (!Array.isArray(blocks)) return;
    let prefix = offset + 1; // 「[」
    blocks.forEach((b, i) => {
      prefix += chars(b) + (i > 0 ? 1 : 0); // 「,」
      const ttl = ttlOf(b);
      if (ttl !== undefined && breakpoints.length < MAX_BREAKPOINTS) {
        breakpoints.push({ part, ...(message === undefined ? {} : { message }), block: i, ttl, prefixChars: prefix });
      }
    });
  };
  scan('system', body['system']);
  scan('tools', body['tools']);
  const messages = Array.isArray(body['messages']) ? body['messages'] : [];
  let offset = 1; // 「[」
  messages.forEach((m, i) => {
    const content = record(m)?.['content'];
    // メッセージの中で content の前にある部分（role など）は数えないので、messages の区切りの位置はおおよその値になる
    scan('messages', content, i, offset);
    offset += chars(m) + 1;
  });
  const last = record(messages.at(-1));
  if (last === undefined) return { breakpoints };
  const role = last['role'] === 'user' || last['role'] === 'assistant' ? last['role'] : 'other';
  const content = last['content'];
  const blocks: BlockShape[] = typeof content === 'string'
    ? [{ type: 'text', chars: chars(content) }]
    : Array.isArray(content)
      ? content.slice(0, MAX_BLOCKS).map((b) => {
        const type = record(b)?.['type'];
        const ttl = ttlOf(b);
        return {
          type: typeof type === 'string' && BLOCK_TYPES.has(type as BlockShape['type']) ? (type as BlockShape['type']) : 'other',
          chars: chars(b),
          ...(ttl === undefined ? {} : { cache: ttl }),
        };
      })
      : [];
  return { breakpoints, lastMessage: { role, blocks } };
}

/** 本文の検査で断る。文は llm-gateway が作るもの（項目の名前や場所）で、会話の中身を入れないので、理由として記録に残す */
const invalid = (message: string): ApiError =>
  new ApiError(400, 'invalid_request_error', message, undefined, message.slice(0, MAX_REJECT_REASON));
/** 理由の文の長さの上限。思いがけず長い値が混ざっても、記録が膨らまないように */
const MAX_REJECT_REASON = 300;
const tooLarge = (): ApiError => new ApiError(413, 'request_too_large', 'Request body is too large.');
