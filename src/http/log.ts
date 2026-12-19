// 記録の書き出し（設計書10章）。1行に1つの JSON を標準出力に書く。
// 記録の型は core/log.ts にある。

import type { Logger, Usage } from '../core/log.ts';
import type { StreamEvent } from '../core/types.ts';

export type { Logger, LogEntry, RequestLog, Usage } from '../core/log.ts';

export const stdoutLogger: Logger = (entry) => {
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`);
};

/** ストリームのイベントから、トークン数を集める */
export class UsageCollector {
  readonly usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
  toolUses = 0;
  /** いまのメッセージについて、すでに数えた出力のトークン数 */
  #currentOutput = 0;

  push(event: StreamEvent): void {
    if (event.type === 'message_start') {
      const u = event.message.usage;
      this.usage.inputTokens += u.input_tokens;
      this.usage.cacheReadInputTokens += u.cache_read_input_tokens ?? 0;
      this.usage.cacheCreationInputTokens += u.cache_creation_input_tokens ?? 0;
      this.usage.outputTokens += u.output_tokens;
      this.#currentOutput = u.output_tokens;
    } else if (event.type === 'message_delta') {
      // message_delta の output_tokens は、そのメッセージの累計なので、差分だけを足す
      this.usage.outputTokens += event.usage.output_tokens - this.#currentOutput;
      this.#currentOutput = event.usage.output_tokens;
    } else if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
      this.toolUses++;
    }
  }
}
