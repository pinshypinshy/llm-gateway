// クライアントの履歴を、CLI の記録（transcript）の形に組み立てる（設計書6章「方法」）。
// 記録の形は公開された仕様ではないので、組み立てる処理はこのファイルだけに置く（設計書6章「弱点」）。
// 手本は spike/stage0/transcript.mjs。

import type { SessionKey, SessionStore, SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import type {
  BetaContentBlockParam,
  BetaMessageParam,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { randomUUID } from 'node:crypto';
import { BackendError } from '../../core/errors.ts';
import type { ToolNames } from './window-tools.ts';

/**
 * 記録に書く CLI のバージョン。SDK 0.3.337 に同梱の CLI のもの。
 * SDK を更新するときは、ここも合わせて直す（設計書2章・13章）。
 */
const CLI_VERSION = '2.1.337';

/**
 * 履歴に入ってよいブロック（設計書6章）。Anthropic 側で動くツールのブロック（server_tool_use など）は、
 * CLI が作り直せないので入れない
 */
const ALLOWED_BLOCKS = new Set(['text', 'image', 'document', 'thinking', 'redacted_thinking', 'tool_use', 'tool_result']);

export interface NormalizedMessage {
  readonly role: 'user' | 'assistant';
  readonly content: BetaContentBlockParam[];
}

/**
 * 6章の手順2〜4。
 * - `cache_control` を外す
 * - 途中の `role: "system"` のメッセージを、`user` のテキストにする
 * - 同じ役割が続いたら、1つのメッセージにまとめる
 */
export function normalizeHistory(messages: readonly BetaMessageParam[]): NormalizedMessage[] {
  const out: { role: 'user' | 'assistant'; content: BetaContentBlockParam[] }[] = [];
  for (const m of messages) {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    if (m.role === 'system' && m.clear_at != null) {
      // 一時的な指示を、残り続ける user のテキストに変えると意味が変わるので拒否する（設計書3章）
      throw new BackendError('invalid_request', 'system message clear_at is not supported');
    }
    const content = m.content ?? [];
    const blocks: BetaContentBlockParam[] =
      typeof content === 'string'
        ? [{ type: 'text', text: content }]
        : content.map((b) => toBlock(b as BetaContentBlockParam));
    if (blocks.length === 0) continue;
    for (const b of blocks) {
      if (!ALLOWED_BLOCKS.has(b.type)) {
        throw new BackendError('invalid_request', `content block '${b.type}' is not supported yet`);
      }
    }
    const prev = out.at(-1);
    if (prev !== undefined && prev.role === role) prev.content.push(...blocks);
    else out.push({ role, content: blocks });
  }
  return out;
}

function toBlock(block: BetaContentBlockParam): BetaContentBlockParam {
  const { cache_control: _dropped, ...rest } = block as BetaContentBlockParam & { cache_control?: unknown };
  // ツールの結果の中のブロックにも cache_control が付きうる
  if (rest.type === 'tool_result' && Array.isArray(rest.content)) {
    return { ...rest, content: rest.content.map((b) => toBlock(b as BetaContentBlockParam)) } as BetaContentBlockParam;
  }
  return rest as BetaContentBlockParam;
}

/** 6章の手順1：履歴の tool_use の名前を、モデルから見える窓口ツールの名前にする */
export function withModelToolNames(history: readonly NormalizedMessage[], names: ToolNames): NormalizedMessage[] {
  return history.map((m) => ({
    role: m.role,
    content: m.content.map((b) => (b.type === 'tool_use' ? { ...b, name: names.toModel(b.name) } : b)),
  }));
}

/** 履歴の tool_use の名前（窓口ツールの対応表を作るため） */
export function toolUseNames(history: readonly NormalizedMessage[]): string[] {
  return history.flatMap((m) => m.content.flatMap((b) => (b.type === 'tool_use' ? [b.name] : [])));
}

export interface TranscriptContext {
  readonly sessionId: string;
  readonly cwd: string;
  /** assistant のメッセージに書くモデル名 */
  readonly model: string;
  /** 最初の記録のつなぎ先（控えの続きに足すとき）。省略すると先頭から始める */
  readonly parentUuid?: string | null;
}

/** 6章の手順5：記録の形に組み立てる */
export function buildTranscript(
  history: readonly NormalizedMessage[],
  ctx: TranscriptContext,
): SessionStoreEntry[] {
  const entries: SessionStoreEntry[] = [];
  let parentUuid: string | null = ctx.parentUuid ?? null;
  // 時刻は、いまより前に1秒ずつ並べる
  let time = Date.now() - history.length * 1000;
  for (const m of history) {
    const uuid = randomUUID();
    const common = {
      parentUuid,
      isSidechain: false,
      uuid,
      timestamp: new Date((time += 1000)).toISOString(),
      userType: 'external',
      entrypoint: 'sdk-ts',
      cwd: ctx.cwd,
      sessionId: ctx.sessionId,
      version: CLI_VERSION,
    };
    if (m.role === 'user') {
      entries.push({ ...common, type: 'user', message: { role: 'user', content: m.content } });
    } else {
      entries.push({
        ...common,
        type: 'assistant',
        message: {
          model: ctx.model,
          id: `msg_rebuilt_${uuid.slice(0, 8)}`,
          type: 'message',
          role: 'assistant',
          content: m.content,
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
      });
    }
    parentUuid = uuid;
  }
  return entries;
}

/** 組み立てた記録を CLI に読み込ませ、CLI が書いた記録を受け取る sessionStore */
export interface TranscriptStore extends SessionStore {
  /** CLI が書いた記録（6章の控えで使う。区切り6） */
  readonly appended: readonly SessionStoreEntry[];
}

export function transcriptStore(sessionId: string, entries: readonly SessionStoreEntry[]): TranscriptStore {
  const appended: SessionStoreEntry[] = [];
  return {
    appended,
    async append(_key: SessionKey, batch: SessionStoreEntry[]) {
      appended.push(...batch);
    },
    async load(key: SessionKey) {
      // このターンのセッション以外は読み込ませない
      return key.sessionId === sessionId ? [...entries] : null;
    },
  };
}
