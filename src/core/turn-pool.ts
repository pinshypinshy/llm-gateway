// 動いているターンと、ツールの結果を待っているターンの管理（設計書4章「ツールを使う場合」「待機中のターンの後始末」、
// 9章「負荷の制限」）。HTTP のことも、個々の裏側のことも知らない。
//
// - 同時に動かすターンの数（待機中を含む）に上限を設ける。満杯なら、いちばん古い待機中のターンを閉じて空ける
// - ツールを呼ぶ応答（stop_reason が tool_use）で HTTP の応答を終えたターンを預かり、結果が届いたら続ける
// - 待機が上限の時間を過ぎたら閉じる
//
// 続きかどうかの判断を誤ると、別の会話に結果を渡してしまう。そのため、キー、設定、履歴がすべて一致するときだけ続け、
// 少しでも違えば待機中のターンを閉じて、裏側に履歴から作り直させる（遅くなるだけで、内容は変わらない）。

import type { ChatRequest, StreamEvent, ToolResult, Turn } from './types.ts';

/** 待機中のターンを閉じた理由 */
export type TurnCloseReason = 'timeout' | 'evicted' | 'unresumable';

export interface TurnPoolOptions {
  /** 同時に動かすターンの数（待機中を含む） */
  readonly maxTurns: number;
  /** ツールの結果を待つ時間の上限 */
  readonly waitMs: number;
  /** ms 後に fn を呼ぶ。返す関数で取り消す（core は Node の型を使わないので、外から渡す） */
  readonly schedule: (fn: () => void, ms: number) => () => void;
  /** 待機中のターンを閉じたとき */
  readonly onClose?: (reason: TurnCloseReason) => void;
}

/** @internal TurnPool と ActiveTurn の間でだけ受け渡す */
export interface Entry {
  readonly turn: Turn;
  readonly iterator: AsyncIterator<StreamEvent>;
  readonly keyName: string;
  /** 続きかどうかを比べるための、設定の形 */
  readonly config: string;
  /** 最後に受け取ったリクエストの、メッセージごとの比べるための形 */
  messages: readonly string[];
  /** 待っている tool_use の ID。待機中でなければ undefined */
  waitingFor: ReadonlySet<string> | undefined;
  cancelTimer: (() => void) | undefined;
  released: boolean;
}

export class TurnPool {
  readonly #options: TurnPoolOptions;
  #active = 0;
  /** 古い順 */
  #waiting: Entry[] = [];

  constructor(options: TurnPoolOptions) {
    this.#options = options;
  }

  /** 動いているターンと、待機中のターンの合計 */
  get active(): number {
    return this.#active;
  }

  get waiting(): number {
    return this.#waiting.length;
  }

  /**
   * 新しいターンを始める。枠が満杯なら、いちばん古い待機中のターンを閉じて空ける。
   * 待機中のターンもなければ、始めずに undefined を返す。
   */
  async start(request: ChatRequest, keyName: string, startTurn: () => Promise<Turn>): Promise<ActiveTurn | undefined> {
    while (this.#active >= this.#options.maxTurns) {
      const oldest = this.#waiting[0];
      if (oldest === undefined) return undefined;
      await this.#close(oldest, 'evicted');
    }
    this.#active++;
    let turn: Turn;
    try {
      turn = await startTurn();
    } catch (e) {
      this.#active--;
      throw e;
    }
    const entry: Entry = {
      turn,
      iterator: turn.events[Symbol.asyncIterator](),
      keyName,
      config: configKey(request),
      messages: request.messages.map(messageKey),
      waitingFor: undefined,
      cancelTimer: undefined,
      released: false,
    };
    return new ActiveTurn(entry, this);
  }

  /**
   * このリクエストが、待機中のターンの続き（そのターンの答えと、待っているツールすべての結果）なら、
   * 結果を渡して、続きの応答を読めるようにする。続きでなければ undefined を返す。
   * 続きでも、裏側が結果を渡せない形なら、そのターンを閉じて undefined を返す（呼び出し元は新しく始める）。
   */
  async resume(request: ChatRequest, keyName: string): Promise<ActiveTurn | undefined> {
    if (this.#waiting.length === 0) return undefined;
    const results = trailingToolResults(request);
    const entry = results === undefined ? undefined : this.#findContinuation(request, keyName, results);
    if (entry === undefined || results === undefined) {
      // 待っている ID の結果が届いたのに続きとして扱えないなら、そのターンが続きに使われることはもうない。
      // 枠とメモリを空けるため閉じる（ID は会話ごとに固有なので、同じキーの、同じ ID を待つターンだけを閉じる）
      const ids = toolResultIdsAfterLastAnswer(request);
      for (const e of this.#waiting.filter((w) => w.keyName === keyName && [...ids].some((id) => w.waitingFor?.has(id) === true))) {
        await this.#close(e, 'unresumable');
      }
      return undefined;
    }

    this.#unpark(entry);
    if (!entry.turn.resume(results)) {
      await this.#close(entry, 'unresumable');
      return undefined;
    }
    entry.messages = request.messages.map(messageKey);
    return new ActiveTurn(entry, this);
  }

  #findContinuation(request: ChatRequest, keyName: string, results: readonly ToolResult[]): Entry | undefined {
    const ids = new Set(results.map((r) => r.tool_use_id));
    const config = configKey(request);
    const messages = request.messages.map(messageKey);
    return this.#waiting.find((e) => isContinuation(e, keyName, config, messages, ids));
  }

  /** @internal ActiveTurn から呼ぶ。ツールの結果を待つ間、預かる */
  park(entry: Entry, toolUseIds: ReadonlySet<string>): void {
    entry.waitingFor = toolUseIds;
    entry.cancelTimer = this.#options.schedule(() => void this.#close(entry, 'timeout'), this.#options.waitMs);
    this.#waiting.push(entry);
  }

  /** @internal ターンが終わった（CLI の側で後始末が済んだ）ので、枠を返す */
  release(entry: Entry): void {
    if (entry.released) return;
    entry.released = true;
    this.#unpark(entry);
    this.#active--;
  }

  /** @internal ターンを閉じて、枠を返す */
  async abort(entry: Entry): Promise<void> {
    if (entry.released) return;
    this.release(entry);
    await entry.turn.abort();
  }

  #unpark(entry: Entry): void {
    entry.cancelTimer?.();
    entry.cancelTimer = undefined;
    entry.waitingFor = undefined;
    this.#waiting = this.#waiting.filter((e) => e !== entry);
  }

  async #close(entry: Entry, reason: TurnCloseReason): Promise<void> {
    if (entry.released) return;
    this.#options.onClose?.(reason);
    await this.abort(entry);
  }
}

/** HTTP の応答1つ分を読むための、動いているターン */
export class ActiveTurn {
  readonly #entry: Entry;
  readonly #pool: TurnPool;
  #used = false;

  /** @internal TurnPool だけが作る */
  constructor(entry: Entry, pool: TurnPool) {
    this.#entry = entry;
    this.#pool = pool;
  }

  /**
   * 応答1つ分のイベント。ツールを呼ぶ応答の message_stop で終わったら、ターンを待機に入れる。
   * 最後の応答なら、裏側の後始末と失敗の確認まで読み切ってから終わる（失敗は繰り返しの途中で投げる）。
   * 途中で読むのをやめたら（クライアントの切断）、ターンを閉じる。
   */
  async *response(): AsyncGenerator<StreamEvent> {
    if (this.#used) throw new Error('response() can be read only once');
    this.#used = true;
    const { iterator } = this.#entry;
    let finished = false;
    let stopReason: string | null | undefined;
    let toolUseIds = new Set<string>();
    try {
      while (true) {
        const next = await iterator.next();
        if (next.done === true) {
          finished = true;
          this.#pool.release(this.#entry);
          return;
        }
        const event = next.value;
        if (event.type === 'message_start') {
          stopReason = undefined;
          toolUseIds = new Set();
        } else if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
          toolUseIds.add(event.content_block.id);
        } else if (event.type === 'message_delta') {
          stopReason = event.delta.stop_reason;
        }
        yield event;
        if (event.type === 'message_stop' && stopReason === 'tool_use' && toolUseIds.size > 0) {
          finished = true;
          this.#pool.park(this.#entry, toolUseIds);
          return;
        }
      }
    } catch (e) {
      finished = true;
      this.#pool.release(this.#entry);
      throw e;
    } finally {
      if (!finished) await this.#pool.abort(this.#entry);
    }
  }

  /** クライアントの切断などで、ターンを閉じる */
  abort(): Promise<void> {
    return this.#pool.abort(this.#entry);
  }
}

/** 最後のメッセージが、ツールの結果だけからなる user のメッセージなら、その結果 */
function trailingToolResults(request: ChatRequest): ToolResult[] | undefined {
  const last = request.messages.at(-1);
  if (last === undefined || last.role !== 'user' || typeof last.content === 'string' || last.content === undefined) return undefined;
  const results = last.content.filter((b): b is ToolResult => b.type === 'tool_result');
  // 結果以外のブロック（テキストなど）は、待っている窓口ツールに渡せないので、続きとして扱わない
  if (results.length === 0 || results.length !== last.content.length) return undefined;
  return results;
}

/** 最後の assistant のメッセージより後にある、ツールの結果の ID */
function toolResultIdsAfterLastAnswer(request: ChatRequest): Set<string> {
  const ids = new Set<string>();
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const m = request.messages[i];
    if (m === undefined || m.role === 'assistant') break;
    if (typeof m.content === 'string' || m.content === undefined) continue;
    for (const b of m.content) if (b.type === 'tool_result') ids.add(b.tool_use_id);
  }
  return ids;
}

/**
 * 待機中のターンの続きか。
 * キーと設定が同じで、前のリクエストのメッセージ、そのターンの答え、待っているツールすべての結果、の順に並んでいること
 */
function isContinuation(
  entry: Entry,
  keyName: string,
  config: string,
  messages: readonly string[],
  resultIds: ReadonlySet<string>,
): boolean {
  if (entry.keyName !== keyName || entry.config !== config || entry.waitingFor === undefined) return false;
  if (entry.waitingFor.size !== resultIds.size || [...entry.waitingFor].some((id) => !resultIds.has(id))) return false;
  const n = entry.messages.length;
  if (messages.length !== n + 2) return false;
  for (let i = 0; i < n; i++) if (messages[i] !== entry.messages[i]) return false;
  return messages[n]?.startsWith('["assistant"') === true;
}

function configKey(request: ChatRequest): string {
  const { model, system, tools, thinking, effort, webSearch } = request;
  return JSON.stringify(canonical({ model, system, tools, thinking, effort, webSearch }));
}

function messageKey(message: ChatRequest['messages'][number]): string {
  return JSON.stringify([message.role, canonical(textBlocks(message.content))]);
}

/** 文字列の中身を、テキストのブロック1つの配列にそろえる（同じメッセージを、どちらの形でも送ってくるため） */
function textBlocks(content: unknown): unknown {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}

/**
 * 比べるための形。cache_control と値のない項目は、意味を変えないので除き、キーの順をそろえる。
 * ツールの結果は、中身の文字列をテキストのブロックにそろえ、is_error: false を除く
 */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== 'object' || value === null) return value;
  const record = value as Record<string, unknown>;
  const isToolResult = record['type'] === 'tool_result';
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    let v = record[key];
    if (isToolResult && key === 'content') v = textBlocks(v);
    if (isToolResult && key === 'is_error' && v === false) continue;
    if (key === 'cache_control' || v === null || v === undefined) continue;
    out[key] = canonical(v);
  }
  return out;
}
