// クライアントの履歴を、CLI の記録（transcript）の形に組み立てる（設計書6章「方法」）。
// 記録の形は公開された仕様ではないので、組み立てる処理はこのファイルだけに置く（設計書6章「弱点」）。
// 手本は spike/stage0/transcript.mjs。

import type { SessionKey, SessionStore, SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import type {
  BetaContentBlockParam,
  BetaMessageParam,
  BetaTextBlockParam,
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

/**
 * 会話の途中の system のメッセージを、記録に書くときの attachment の種類。
 * CLI は、記録の attachment のうち `rendered` を持つものを、その文のまま、その位置に system のメッセージとして
 * API に送る。CLI の知らない種類でもそうなることを確かめた（設計書6章・12章）
 */
export const CLIENT_SYSTEM_ATTACHMENT = 'llm_gateway_client_system';

export type NormalizedMessage =
  | { readonly role: 'user' | 'assistant'; readonly content: BetaContentBlockParam[] }
  /** 会話の途中の system のメッセージ。中身は、テキストのブロック1つにまとめる */
  | { readonly role: 'system'; readonly content: [BetaTextBlockParam] };

/**
 * 6章の手順2〜4。
 * - `cache_control` を外す
 * - 途中の `role: "system"` のメッセージは、system のまま残す。中身はテキストだけにする
 * - user と assistant は、同じ役割が続いたら、1つのメッセージにまとめる
 * - 最初の assistant のメッセージより前は、1つの user のメッセージにまとめる（foldBeforeFirstAnswer）
 */
export function normalizeHistory(messages: readonly BetaMessageParam[]): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  for (const m of messages) {
    if (m.role === 'system' && m.clear_at != null) {
      // 一時的な指示を、残り続けるメッセージにすると意味が変わるので拒否する（設計書3章）
      throw new BackendError('invalid_request', 'system message clear_at is not supported');
    }
    const content = m.content ?? [];
    const blocks: BetaContentBlockParam[] =
      typeof content === 'string'
        ? [{ type: 'text', text: content }]
        : content.map((b) => toBlock(b as BetaContentBlockParam));
    if (blocks.length === 0) continue;
    if (m.role === 'system') {
      const texts = blocks.map((b) => {
        if (b.type !== 'text') throw new BackendError('invalid_request', `content block '${b.type}' is not supported in a system message`);
        return b.text;
      });
      out.push({ role: 'system', content: [{ type: 'text', text: texts.join('\n\n') }] });
      continue;
    }
    for (const b of blocks) {
      if (!ALLOWED_BLOCKS.has(b.type)) {
        throw new BackendError('invalid_request', `content block '${b.type}' is not supported yet`);
      }
    }
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const prev = out.at(-1);
    if (prev !== undefined && prev.role === role) prev.content.push(...blocks);
    else out.push({ role, content: blocks });
  }
  return foldBeforeFirstAnswer(out);
}

/**
 * 最初の assistant のメッセージより前を、1つの user のメッセージにまとめる（system のメッセージはテキストにする）。
 *
 * 最初の質問のリクエストでは、質問のあとの system のメッセージを置ける場所がない。記録が attachment だけだと、
 * CLI は system のメッセージとして送らず、user の文にして応答を挟む（設計書12章）。そのため、最初の質問の
 * まわりの system のメッセージは、質問と同じメッセージにテキストとして入れる。CLI が API に送る内容を
 * 毎回同じにする（プロンプトキャッシュと控えを効かせる）ため、あとのリクエストでも同じようにまとめる。
 */
function foldBeforeFirstAnswer(messages: NormalizedMessage[]): NormalizedMessage[] {
  const answer = messages.findIndex((m) => m.role === 'assistant');
  const end = answer === -1 ? messages.length : answer;
  // まとめるものがない（1つだけ）か、user のメッセージがない（system だけ）ならそのまま
  if (end <= 1 || messages.slice(0, end).every((m) => m.role !== 'user')) return messages;
  return [{ role: 'user', content: messages.slice(0, end).flatMap((m) => m.content) }, ...messages.slice(end)];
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
  return history.map((m) =>
    m.role === 'system'
      ? m
      : { role: m.role, content: m.content.map((b) => (b.type === 'tool_use' ? { ...b, name: names.toModel(b.name) } : b)) },
  );
}

/** 履歴の tool_use の名前（窓口ツールの対応表を作るため） */
export function toolUseNames(history: readonly NormalizedMessage[]): string[] {
  return history.flatMap((m) => (m.content as BetaContentBlockParam[]).flatMap((b) => (b.type === 'tool_use' ? [b.name] : [])));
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
    if (m.role === 'system') {
      entries.push({
        ...common,
        type: 'attachment',
        attachment: { type: CLIENT_SYSTEM_ATTACHMENT },
        rendered: [{ content: m.content[0].text }],
        renderedRole: 'system',
      });
    } else if (m.role === 'user') {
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
