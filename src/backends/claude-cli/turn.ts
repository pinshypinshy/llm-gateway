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
import {
  normalizeHistory,
  toolUseNames,
  transcriptStore,
  withModelToolNames,
  type TranscriptStore,
} from './transcript.ts';
import type { TranscriptCache } from './transcript-cache.ts';
import type { Upstream } from './upstream.ts';
import { ToolNames, windowServer, type WindowCall } from './window-tools.ts';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

/**
 * ツールの結果で終わる履歴を続けるときの入力（設計書6章「待機中のプロセスを失った場合」）。
 * tool_result を入力にすると、CLI が「中断された」という内容に置き換えるので、結果までを履歴にして、これを入力する。
 * CLI は間に「No response requested.」という応答を挟むが、API に送る履歴の中だけで、クライアントには流れない
 */
export const CONTINUE_PROMPT = 'Continue based on the tool results above.';

export interface TurnContext {
  readonly upstream: Upstream;
  readonly cwd: string;
  readonly logger?: Logger;
  /** 6章の控え */
  readonly cache: TranscriptCache;
}

export function startClaudeCliTurn(request: ChatRequest, ctx: TurnContext): Turn {
  const { input, history, names } = prepare(request, ctx);
  const abortController = new AbortController();
  // クライアントの都合で中断したかの印。SDK の abortController だけで止めると、close と同じく
  // 続きを API に頼むことがあるので、先に interrupt してから SDK の中断を使う
  const aborted = new AbortController();
  // ターンが終わったら、待っている窓口ツールの呼び出しを終わらせる
  const calls = new AbortController();
  const called = Promise.withResolvers<void>();
  const window =
    request.tools.length === 0
      ? undefined
      : windowServer(request.tools, (call) => {
          called.resolve();
          return waitForAbort(call, calls.signal);
        });
  const options = buildOptions(request, { ...ctx, abortController, ...(window === undefined ? {} : { window }) });
  // CLI が書いた記録を控えにするため、履歴がなくても sessionStore を渡す
  options.sessionStore = history.store;
  if (history.loaded.length > 0) options.resume = history.sessionId;
  else options.sessionId = history.sessionId;
  const q = query({ prompt: once(input), options });
  return {
    events: run(q, ctx, aborted.signal, history, new SearchMerger(request.webSearch), names, calls, called.promise),
    submitToolResult(_result: ToolResult): void {
      throw new BackendError('internal', 'tool results are not supported until stage 2');
    },
    async abort(): Promise<void> {
      aborted.abort();
      await shutdown(q);
      abortController.abort();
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

function prepare(
  request: ChatRequest,
  ctx: TurnContext,
): { input: SDKUserMessage; history: PreparedTurnHistory; names: ToolNames } {
  const normalized = normalizeHistory(request.messages);
  const names = new ToolNames([...request.tools.map((t) => t.name), ...toolUseNames(normalized)]);
  const messages = withModelToolNames(normalized, names);
  const last = messages.at(-1);
  if (last === undefined || last.role !== 'user') {
    throw new BackendError('invalid_request', 'the last message must be from the user');
  }
  // ツールの結果を含むときは、結果までを履歴にし、継続の指示を入力する
  const endsWithToolResult = last.content.some((b) => b.type === 'tool_result');
  const content = endsWithToolResult ? [{ type: 'text' as const, text: CONTINUE_PROMPT }] : last.content;
  const input: SDKUserMessage = {
    type: 'user',
    // SDK の型は Beta でない版だが、CLI は中身をそのまま API に送る。
    // Beta 版にしかないブロックの扱いは、HTTP の窓口の検証で絞る
    message: { role: 'user', content: content as MessageParam['content'] },
    parent_tool_use_id: null,
  };
  const earlier = endsWithToolResult ? messages : messages.slice(0, -1);
  const sessionId = randomUUID();
  const loaded =
    earlier.length === 0 ? [] : ctx.cache.prepare(earlier, { sessionId, cwd: ctx.cwd, model: request.model }).entries;
  return { input, history: { sessionId, loaded, store: transcriptStore(sessionId, loaded) }, names };
}

/**
 * 窓口ツールの呼び出し。ツールを呼ぶ応答でターンを終え、CLI を閉じるので、結果は返さない。
 * 結果は次のリクエストの履歴として届く（設計書6章「待機中のプロセスを失った場合」の方法で続ける）
 */
function waitForAbort(_call: WindowCall, signal: AbortSignal): Promise<CallToolResult> {
  return new Promise((resolve) => {
    const done = (): void => resolve({ isError: true, content: [{ type: 'text', text: 'The tool call was cancelled.' }] });
    if (signal.aborted) done();
    else signal.addEventListener('abort', done, { once: true });
  });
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
  names: ToolNames,
  calls: AbortController,
  called: Promise<void>,
): AsyncGenerator<StreamEvent> {
  let sessionId: string | undefined;
  let sawStop = false;
  // ツールを呼ぶ応答（stop_reason が tool_use）が終わったら、ターンを終える
  let stopForTools = false;
  let result: SDKResultMessage | undefined;
  try {
    try {
      // for await で抜けると、SDK の return() が CLI を閉じてしまい、閉じる前に interrupt できないので、手で回す
      read: while (true) {
        const next = await q.next();
        if (next.done === true) break;
        const m = next.value;
        if (m.type === 'system' && m.subtype === 'init') {
          sessionId = m.session_id;
        } else if (m.type === 'stream_event') {
          // サブエージェントのイベントは流さない（段階1では起きない想定）
          if (m.parent_tool_use_id !== null) continue;
          // まとめた後のイベントで、message_stop が届いたかを判断する（検索の途中の message_stop は流さないため）
          for (const event of merger.push(m.event)) {
            if (event.type === 'message_delta') stopForTools = event.delta.stop_reason === 'tool_use';
            yield toClientNames(event, names);
            if (event.type === 'message_stop') {
              sawStop = true;
              if (stopForTools) break read;
            }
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
    // ツールを呼ぶ応答で終えたときは、CLI が窓口ツールを呼ぶのを待ってから閉じる。
    // 呼ぶ前に interrupt しても、CLI はその後ツールを呼び、閉じたときに続きを API に頼んでしまう（設計書12章）
    if (stopForTools) await withTimeout(called, INTERRUPT_TIMEOUT_MS);
    await shutdown(q);
    calls.abort();
    if (sessionId !== undefined) await removeTranscript(sessionId, ctx);
  }

  if (signal.aborted) throw new BackendError('internal', 'turn aborted');
  if (result?.is_error) throw classifyError(result);
  // 成功かどうかは、終了コードや subtype ではなく、message_stop が届いたかで判断する（設計書10章）
  if (!sawStop) throw new BackendError('internal', 'message_stop was not received');
  // 正常に終わったターンだけを控えにする
  ctx.cache.remember(history.loaded, history.store.appended);
}

/** interrupt に応じなかったときに、待たずに閉じるまでの時間 */
const INTERRUPT_TIMEOUT_MS = 2_000;

/**
 * CLI を閉じる。窓口ツールの結果を待っている CLI を close だけで閉じると、CLI は呼び出しを「中断された」結果にして、
 * 閉じ終わるまでの間に続きを API に頼んでしまう（模擬の API で3回届いた。設計書12章）。
 * 先に interrupt でターンをやめさせると、API には何も届かない。
 */
async function shutdown(q: Query): Promise<void> {
  try {
    await withTimeout(q.interrupt().catch(() => undefined), INTERRUPT_TIMEOUT_MS);
  } finally {
    q.close();
  }
}

/** promise が終わるか、時間が過ぎるまで待つ */
async function withTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
  try {
    await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** ストリームの tool_use の名前を、クライアントのツール名に戻す（設計書5章） */
function toClientNames(event: StreamEvent, names: ToolNames): StreamEvent {
  if (event.type !== 'content_block_start' || event.content_block.type !== 'tool_use') return event;
  return { ...event, content_block: { ...event.content_block, name: names.toClient(event.content_block.name) } };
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
