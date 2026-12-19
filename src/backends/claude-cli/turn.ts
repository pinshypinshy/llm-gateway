// CLI の1つのターンを、core の Turn として扱う（設計書4章・8章）。

import {
  deleteSession,
  listSessions,
  query,
  type Query,
  type SDKResultMessage,
  type SDKUserMessage,
  type SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk';
import type { MessageParam } from '@anthropic-ai/sdk/resources';
import { randomUUID } from 'node:crypto';
import { BackendError } from '../../core/errors.ts';
import type { Logger } from '../../core/log.ts';
import type { ChatRequest, StreamEvent, ToolResult, Turn } from '../../core/types.ts';
import { buildOptions } from './options.ts';
import { SearchMerger } from './search-merge.ts';
import { normalizeHistory, transcriptStore, type TranscriptStore } from './transcript.ts';
import type { TranscriptCache } from './transcript-cache.ts';
import type { Upstream } from './upstream.ts';

export interface TurnContext {
  readonly upstream: Upstream;
  readonly cwd: string;
  readonly logger?: Logger;
  /** 6章の控え */
  readonly cache: TranscriptCache;
}

export function startClaudeCliTurn(request: ChatRequest, ctx: TurnContext): Turn {
  const { input, history } = prepare(request, ctx);
  const abortController = new AbortController();
  const options = buildOptions(request, { ...ctx, abortController });
  // CLI が書いた記録を控えにするため、履歴がなくても sessionStore を渡す
  options.sessionStore = history.store;
  if (history.loaded.length > 0) options.resume = history.sessionId;
  else options.sessionId = history.sessionId;
  const q = query({ prompt: once(input), options });
  return {
    events: run(q, ctx, abortController.signal, history, new SearchMerger(request.webSearch)),
    submitToolResult(_result: ToolResult): void {
      throw new BackendError('internal', 'tool results are not supported until stage 2');
    },
    async abort(): Promise<void> {
      abortController.abort();
      q.close();
    },
  };
}

/**
 * 最後のメッセージを CLI への入力にし、それより前を、読み込ませる履歴にする（設計書4章・6章）。
 * 履歴は毎回、クライアントが送ってきたものから作り直す。
 */
interface PreparedTurnHistory {
  readonly sessionId: string;
  /** CLI に読み込ませた記録 */
  readonly loaded: readonly SessionStoreEntry[];
  readonly store: TranscriptStore;
}

function prepare(request: ChatRequest, ctx: TurnContext): { input: SDKUserMessage; history: PreparedTurnHistory } {
  const messages = normalizeHistory(request.messages);
  const last = messages.at(-1);
  if (last === undefined || last.role !== 'user') {
    throw new BackendError('invalid_request', 'the last message must be from the user');
  }
  const input: SDKUserMessage = {
    type: 'user',
    // SDK の型は Beta でない版だが、CLI は中身をそのまま API に送る。
    // Beta 版にしかないブロックの扱いは、HTTP の窓口の検証で絞る（区切り5）
    message: { role: 'user', content: last.content as MessageParam['content'] },
    parent_tool_use_id: null,
  };
  const earlier = messages.slice(0, -1);
  const sessionId = randomUUID();
  const loaded =
    earlier.length === 0 ? [] : ctx.cache.prepare(earlier, { sessionId, cwd: ctx.cwd, model: request.model }).entries;
  return { input, history: { sessionId, loaded, store: transcriptStore(sessionId, loaded) } };
}

async function* once<T>(value: T): AsyncIterable<T> {
  yield value;
}

async function* run(
  q: Query,
  ctx: TurnContext,
  signal: AbortSignal,
  history: PreparedTurnHistory,
  merger: SearchMerger,
): AsyncGenerator<StreamEvent> {
  let sessionId: string | undefined;
  let sawStop = false;
  let result: SDKResultMessage | undefined;
  try {
    try {
      for await (const m of q) {
        if (m.type === 'system' && m.subtype === 'init') {
          sessionId = m.session_id;
        } else if (m.type === 'stream_event') {
          // サブエージェントのイベントは流さない（段階1では起きない想定）
          if (m.parent_tool_use_id !== null) continue;
          // まとめた後のイベントで、message_stop が届いたかを判断する（検索の途中の message_stop は流さないため）
          for (const event of merger.push(m.event)) {
            if (event.type === 'message_stop') sawStop = true;
            yield event;
          }
        } else if (m.type === 'result') {
          result = m;
        }
      }
    } catch (e) {
      if (signal.aborted) throw new BackendError('internal', 'turn aborted', { cause: e });
      throw new BackendError('internal', 'CLI failed', { cause: e });
    }
  } finally {
    q.close();
    if (sessionId !== undefined) await removeTranscript(sessionId, ctx);
  }

  if (signal.aborted) throw new BackendError('internal', 'turn aborted');
  if (result?.is_error) throw classifyError(result);
  // 成功かどうかは、終了コードや subtype ではなく、message_stop が届いたかで判断する（設計書10章）
  if (!sawStop) throw new BackendError('internal', 'message_stop was not received');
  // 正常に終わったターンだけを控えにする
  ctx.cache.remember(history.loaded, history.store.appended);
}

/**
 * CLI が書いた、このターンの記録だけを消す（設計書10章）。
 * 履歴を sessionStore から読み込ませたターンでは、作業フォルダに記録ができない（設計書12章）。
 * そのため削除に失敗したら、記録が本当に残っているかを確かめ、残っているときだけ警告を残す。
 */
async function removeTranscript(sessionId: string, ctx: TurnContext): Promise<void> {
  try {
    await deleteSession(sessionId, { dir: ctx.cwd });
  } catch {
    const remaining = await listSessions({ dir: ctx.cwd }).catch(() => undefined);
    if (remaining === undefined || remaining.some((s) => s.sessionId === sessionId)) {
      ctx.logger?.({ event: 'warning', code: 'transcript_delete_failed' });
    }
  }
}

function classifyError(result: SDKResultMessage): BackendError {
  const text = result.subtype === 'success' ? result.result : result.errors.join('\n');
  // 段階0で確かめた形：ログインがないと、subtype は success のまま is_error だけが true になり、
  // 結果の文に「Not logged in」が入る（設計書12章）
  if (/not logged in/i.test(text)) {
    return new BackendError('not_logged_in', 'CLI is not logged in');
  }
  // 利用上限に達したときの形は未確認。分かった時点で rate_limited を足す
  return new BackendError('internal', `CLI reported an error (subtype: ${result.subtype})`);
}
