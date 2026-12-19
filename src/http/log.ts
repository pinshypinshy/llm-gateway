// 記録の書き出し（設計書10章）。1行に1つの JSON を標準出力に書く。
// 記録の型は core/log.ts にある。

import type { Logger, Usage } from '../core/log.ts';
import type { StreamEvent } from '../core/types.ts';
import type { CallUsage } from '../usage/pricing.ts';

export type { Logger, LogEntry, RequestLog, Usage } from '../core/log.ts';

export const stdoutLogger: Logger = (entry) => {
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`);
};

/** ストリームのイベントから、トークン数を集める */
export class UsageCollector {
  readonly usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
  toolUses = 0;
  /**
   * モデルの呼び出しごとの数（使用量の帳簿に使う）。
   * キャッシュへの書き込みの保持時間ごとの内訳は message_start にしかないので、そこで分ける。
   * あとの message_delta で増えた書き込みと、内訳がないときは、1時間として数える。料金の高い側に倒すため。
   * Web 検索でまとめた応答は、合計しか分からないので、1つの呼び出しとして数える（設計書9章「使用量と上限」）
   */
  readonly #calls: { input: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; output: number }[] = [];
  /** いまのメッセージについて、すでに数えたトークン数 */
  #current = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };

  get calls(): readonly CallUsage[] {
    return this.#calls;
  }

  push(event: StreamEvent): void {
    if (event.type === 'message_start') {
      const u = event.message.usage;
      this.usage.inputTokens += u.input_tokens;
      this.usage.cacheReadInputTokens += u.cache_read_input_tokens ?? 0;
      this.usage.cacheCreationInputTokens += u.cache_creation_input_tokens ?? 0;
      this.usage.outputTokens += u.output_tokens;
      this.#current = {
        input: u.input_tokens,
        output: u.output_tokens,
        cacheRead: u.cache_read_input_tokens ?? 0,
        cacheCreation: u.cache_creation_input_tokens ?? 0,
      };
      const write = u.cache_creation_input_tokens ?? 0;
      const write5m = Math.min(write, u.cache_creation?.ephemeral_5m_input_tokens ?? 0);
      this.#calls.push({
        input: u.input_tokens,
        cacheRead: u.cache_read_input_tokens ?? 0,
        cacheWrite5m: write5m,
        cacheWrite1h: write - write5m,
        output: u.output_tokens,
      });
    } else if (event.type === 'message_delta') {
      // message_delta の usage は、そのメッセージの累計なので、差分だけを足す。
      // 値のない（null の）項目は、変わっていないものとして扱う。
      // Web 検索でまとめた応答では、すべての応答の合計が入っている（search-merge.ts）
      const u = event.usage;
      this.usage.outputTokens += u.output_tokens - this.#current.output;
      this.#current.output = u.output_tokens;
      if (u.input_tokens != null) {
        this.usage.inputTokens += u.input_tokens - this.#current.input;
        this.#current.input = u.input_tokens;
      }
      if (u.cache_read_input_tokens != null) {
        this.usage.cacheReadInputTokens += u.cache_read_input_tokens - this.#current.cacheRead;
        this.#current.cacheRead = u.cache_read_input_tokens;
      }
      if (u.cache_creation_input_tokens != null) {
        this.usage.cacheCreationInputTokens += u.cache_creation_input_tokens - this.#current.cacheCreation;
        this.#current.cacheCreation = u.cache_creation_input_tokens;
      }
      const call = this.#calls.at(-1);
      if (call !== undefined) {
        call.output = u.output_tokens;
        if (u.input_tokens != null) call.input = u.input_tokens;
        if (u.cache_read_input_tokens != null) call.cacheRead = u.cache_read_input_tokens;
        if (u.cache_creation_input_tokens != null) {
          call.cacheWrite1h = Math.max(0, u.cache_creation_input_tokens - call.cacheWrite5m);
        }
      }
    } else if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
      this.toolUses++;
    }
  }
}
