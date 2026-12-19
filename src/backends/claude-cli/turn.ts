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
  type NormalizedMessage,
  normalizeHistory,
  toolUseNames,
  transcriptStore,
  withModelToolNames,
  type TranscriptStore,
} from './transcript.ts';
import type { TranscriptCache } from './transcript-cache.ts';
import type { Upstream } from './upstream.ts';
import { checkToolNames, toCallToolResult, ToolNames, WindowCalls, windowServer } from './window-tools.ts';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

/**
 * ツールの結果で終わる履歴を続けるとき、CLI に渡す環境変数（設計書6章「ツールの結果で終わる履歴」）。
 * 結果までを履歴にして、入力なしで CLI を起動すると、中断したターンの続きとして API に頼む。
 * CLI は、結果のメッセージに「Continue from where you left off.」という1文を足す。
 * この変数は SDK の型の説明に出てくるだけで、公式の文書では確かめていない（設計書12章）
 */
export const RESUME_INTERRUPTED_TURN_ENV = 'CLAUDE_CODE_RESUME_INTERRUPTED_TURN';

export interface TurnContext {
  readonly upstream: Upstream;
  readonly cwd: string;
  readonly logger?: Logger;
  /** 6章の控え */
  readonly cache: TranscriptCache;
}

export function startClaudeCliTurn(request: ChatRequest, ctx: TurnContext): Turn {
  const { input, history, names } = prepare(request, ctx);
  const source = input === undefined ? new HeldInput() : undefined;
  const abortController = new AbortController();
  // クライアントの都合で中断したかの印。SDK の abortController だけで止めると、close と同じく
  // 続きを API に頼むことがあるので、先に interrupt してから SDK の中断を使う
  const aborted = new AbortController();
  const calls = new WindowCalls();
  const window = request.tools.length === 0 ? undefined : windowServer(request.tools, (call) => calls.call(call));
  const options = buildOptions(request, { ...ctx, abortController, ...(window === undefined ? {} : { window }) });
  if (input === undefined) options.env = { ...options.env, [RESUME_INTERRUPTED_TURN_ENV]: '1' };
  // CLI が書いた記録を控えにするため、履歴がなくても sessionStore を渡す
  options.sessionStore = history.store;
  if (history.loaded.length > 0) options.resume = history.sessionId;
  else options.sessionId = history.sessionId;
  const q = query({ prompt: source?.messages() ?? once(input as SDKUserMessage), options });
  const cli = new CliHandle(q, calls, source);
  const events = run(cli, ctx, aborted.signal, history, new SearchMerger(request.webSearch), names);
  return {
    events,
    resume(results): boolean {
      const converted = new Map<string, CallToolResult>();
      for (const r of results) {
        const c = toCallToolResult(r);
        if (c === undefined) return false;
        converted.set(r.tool_use_id, c);
      }
      calls.supply(converted);
      return true;
    },
    async abort(): Promise<void> {
      aborted.abort();
      await cli.shutdown();
      abortController.abort();
      // 結果待ちで読まれずに止まっている繰り返しを終わらせ、記録の削除などの後始末を走らせる
      await events.return(undefined).catch(() => undefined);
    },
  };
}

interface PreparedTurnHistory {
  readonly sessionId: string;
  /** CLI に読み込ませた記録 */
  readonly loaded: readonly SessionStoreEntry[];
  readonly store: TranscriptStore;
  /** 読み込ませた記録の末尾のうち、入力より後ろにある system のメッセージの数（控えで並べ直すため） */
  readonly afterInput: number;
}

/**
 * 最後の user のメッセージを CLI への入力にし、それより前を、読み込ませる履歴にする（設計書4章・6章）。
 * 履歴は毎回、クライアントが送ってきたものから作り直す。
 *
 * - 最後の user のメッセージのあとの system のメッセージは、履歴の末尾に置く。CLI は、記録の末尾の
 *   attachment を入力のあとに置いて送るので、クライアントと同じ順になる
 * - 最後の user のメッセージの直前の system のメッセージは、そのままでは入力のあとに回ってしまうので、
 *   入力の頭にテキストとして入れる
 * - 最後の user のメッセージがツールの結果を含むときは、入力を渡さず、全部を履歴にする（input が undefined）
 */
function prepare(
  request: ChatRequest,
  ctx: TurnContext,
): { input: SDKUserMessage | undefined; history: PreparedTurnHistory; names: ToolNames } {
  checkToolNames(request.tools);
  const normalized = normalizeHistory(request.messages);
  const names = new ToolNames([...request.tools.map((t) => t.name), ...toolUseNames(normalized)]);
  const messages = withModelToolNames(normalized, names);
  const lastIndex = messages.findLastIndex((m) => m.role !== 'system');
  const last = messages[lastIndex];
  if (last === undefined || last.role !== 'user') {
    throw new BackendError('invalid_request', 'the last message must be from the user');
  }
  const after = messages.slice(lastIndex + 1);

  let input: SDKUserMessage | undefined;
  let earlier: NormalizedMessage[];
  let afterInput = 0;
  if (last.content.some((b) => b.type === 'tool_result')) {
    earlier = messages;
  } else {
    let start = lastIndex;
    while (start > 0 && messages[start - 1]?.role === 'system') start--;
    const before = messages.slice(start, lastIndex).flatMap((m) => m.content);
    input = {
      type: 'user',
      // SDK の型は Beta でない版だが、CLI は中身をそのまま API に送る。
      // Beta 版にしかないブロックの扱いは、HTTP の窓口の検証で絞る
      message: { role: 'user', content: [...before, ...last.content] as MessageParam['content'] },
      parent_tool_use_id: null,
    };
    earlier = [...messages.slice(0, start), ...after];
    afterInput = after.length;
  }
  const sessionId = randomUUID();
  const loaded =
    earlier.length === 0 ? [] : ctx.cache.prepare(earlier, { sessionId, cwd: ctx.cwd, model: request.model }).entries;
  return { input, history: { sessionId, loaded, store: transcriptStore(sessionId, loaded), afterInput }, names };
}

async function* once<T>(value: T): AsyncIterable<T> {
  yield value;
}

/**
 * 入力を渡さずに CLI を動かすための入力。何も渡さず、ターンが終わるまで閉じない
 * （閉じると、CLI が何もせずに終わってしまうおそれがあるため）
 */
class HeldInput {
  readonly #done = Promise.withResolvers<void>();

  async *messages(): AsyncIterable<SDKUserMessage> {
    await this.#done.promise;
  }

  release(): void {
    this.#done.resolve();
  }
}

async function* run(
  cli: CliHandle,
  ctx: TurnContext,
  signal: AbortSignal,
  history: PreparedTurnHistory,
  merger: SearchMerger,
  names: ToolNames,
): AsyncGenerator<StreamEvent> {
  let sessionId: string | undefined;
  let sawStop = false;
  let result: SDKResultMessage | undefined;
  try {
    try {
      // for await で抜けると、SDK の return() が CLI を閉じてしまい、閉じる前に interrupt できないので、手で回す
      while (true) {
        const next = await cli.query.next();
        if (next.done === true) break;
        const m = next.value;
        if (m.type === 'system' && m.subtype === 'init') {
          sessionId = m.session_id;
        } else if (m.type === 'stream_event') {
          // サブエージェントのイベントは流さない（起きない想定）
          if (m.parent_tool_use_id !== null) continue;
          // まとめた後のイベントで、message_stop が届いたかを判断する（検索の途中の message_stop は流さないため）
          for (const event of merger.push(m.event)) {
            if (event.type === 'message_start') cli.toolCallExpected = false;
            if (event.type === 'message_delta') cli.toolCallExpected = event.delta.stop_reason === 'tool_use';
            if (event.type === 'message_stop') sawStop = true;
            // ツールを呼ぶ応答の message_stop のあと、読み手（TurnPool）は結果が届くまで次を読まない。
            // その間、CLI は窓口ツールの中で結果を待つ
            yield toClientNames(event, names);
          }
        } else if (m.type === 'result') {
          // 入力を閉じない場合（HeldInput）は、結果のあとも CLI が終わらないので、ここで抜ける
          result = m;
          break;
        }
      }
    } catch (e) {
      if (signal.aborted) throw new BackendError('internal', 'turn aborted', { cause: e });
      throw new BackendError('internal', 'CLI failed', { cause: e });
    }
  } finally {
    await cli.shutdown();
    if (sessionId !== undefined) await removeTranscript(sessionId, ctx);
    // 応答が1つでも終わっていれば控えにする。ツールの結果を待ったまま閉じたターン（続きを履歴から作り直すとき）
    // の控えも、ツールの呼び出しまでは正しい内容なので、作り直したリクエストのキャッシュに効く。
    // 閉じたときに CLI が書き足す記録（中断の印など）は、クライアントの履歴と一致しないので使われない
    if (sawStop) ctx.cache.remember(history.loaded, history.store.appended, history.afterInput);
  }

  if (signal.aborted) throw new BackendError('internal', 'turn aborted');
  if (result?.is_error) throw classifyError(result);
  // 成功かどうかは、終了コードや subtype ではなく、message_stop が届いたかで判断する（設計書10章）
  if (!sawStop) throw new BackendError('internal', 'message_stop was not received');
}

/** interrupt に応じなかったときに、待たずに閉じるまでの時間 */
const INTERRUPT_TIMEOUT_MS = 2_000;

/**
 * 動いている CLI。閉じる手順を1か所にまとめ、何度呼んでも1回だけ閉じる。
 *
 * 窓口ツールの結果を待っている CLI を close（または SDK の abortController）だけで閉じると、CLI は呼び出しを
 * 「中断された」結果にして、閉じ終わるまでの間に続きを API に頼んでしまう（模擬の API で3回届いた。設計書12章）。
 * 先に interrupt でターンをやめさせると、API には何も届かない。ただし、ツールを呼ぶ応答が終わってから
 * 窓口ツールが呼ばれるまでの間に interrupt しても効かないので、その間なら呼ばれるのを待つ。
 */
class CliHandle {
  readonly query: Query;
  readonly #calls: WindowCalls;
  readonly #input: HeldInput | undefined;
  /** ツールを呼ぶ応答が終わり、窓口ツールが呼ばれるはずの間か */
  toolCallExpected = false;
  #closing: Promise<void> | undefined;

  constructor(query: Query, calls: WindowCalls, input: HeldInput | undefined) {
    this.query = query;
    this.#calls = calls;
    this.#input = input;
  }

  shutdown(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<void> {
    try {
      if (this.toolCallExpected) await withTimeout(this.#calls.nextCall(), INTERRUPT_TIMEOUT_MS);
      await withTimeout(this.query.interrupt().catch(() => undefined), INTERRUPT_TIMEOUT_MS);
    } finally {
      this.query.close();
      this.#calls.close();
      this.#input?.release();
    }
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
