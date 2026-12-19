// Web 検索の応答を、クライアントには1つの応答に見えるようにまとめる（設計書7章）。
//
// CLI は検索のたびにモデルを呼び直すので、1つのターンで複数の応答が流れてくる。
//   応答1：テキスト、WebSearch の tool_use（stop_reason: tool_use）
//   （CLI が検索する。検索の中のやり取りは流れてこない）
//   応答2：続きのテキスト
// 検索の tool_use を除き、ブロックの番号を振り直して、1つの応答にまとめる。
// 2つ目以降の message_start と、途中の message_delta・message_stop は流さない。
// 最後の message_delta の usage は、すべての応答の合計にする（記録とクライアントの両方で使う）。

import type { StreamEvent } from '../../core/types.ts';

/** CLI の Web 検索のツールの名前 */
export const WEB_SEARCH_TOOL = 'WebSearch';

interface UsageSum {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}

export class SearchMerger {
  readonly #enabled: boolean;
  #started = false;
  /** いまの応答のブロックの番号から、まとめた後の番号へ。除いたブロックは null */
  #indexMap = new Map<number, number | null>();
  #nextIndex = 0;
  #heldDelta: Extract<StreamEvent, { type: 'message_delta' }> | undefined;
  /** いまの応答で、検索でないツールを呼んだか */
  #otherToolUse = false;
  #searched = false;
  readonly #sum: UsageSum = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };

  /** Web 検索が有効なときだけ、検索の tool_use を除く。無効なら何も変えない */
  constructor(webSearchEnabled: boolean) {
    this.#enabled = webSearchEnabled;
  }

  push(event: StreamEvent): StreamEvent[] {
    if (!this.#enabled) return [event];
    switch (event.type) {
      case 'message_start': {
        const u = event.message.usage;
        this.#sum.input += u.input_tokens;
        this.#sum.cacheRead += u.cache_read_input_tokens ?? 0;
        this.#sum.cacheCreation += u.cache_creation_input_tokens ?? 0;
        this.#indexMap = new Map();
        this.#heldDelta = undefined;
        this.#otherToolUse = false;
        this.#searched = false;
        if (this.#started) return [];
        this.#started = true;
        return [event];
      }
      case 'content_block_start': {
        const block = event.content_block;
        if (block.type === 'tool_use' && block.name === WEB_SEARCH_TOOL) {
          this.#indexMap.set(event.index, null);
          this.#searched = true;
          return [];
        }
        if (block.type === 'tool_use') this.#otherToolUse = true;
        const index = this.#nextIndex++;
        this.#indexMap.set(event.index, index);
        return [{ ...event, index }];
      }
      case 'content_block_delta':
      case 'content_block_stop': {
        const index = this.#indexMap.get(event.index);
        if (index === null || index === undefined) return [];
        return [{ ...event, index }];
      }
      case 'message_delta':
        // そのメッセージの累計なので、message_stop まで持っておき、最後に合計を足す
        this.#heldDelta = event;
        return [];
      case 'message_stop': {
        const delta = this.#heldDelta;
        this.#heldDelta = undefined;
        if (delta !== undefined) this.#sum.output += delta.usage.output_tokens;
        // 検索だけを呼んで止まった応答なら、CLI が続きの応答を出すので、ここでは終えない
        if (delta?.delta.stop_reason === 'tool_use' && this.#searched && !this.#otherToolUse) return [];
        if (delta === undefined) return [event];
        const merged: StreamEvent = {
          ...delta,
          usage: {
            ...delta.usage,
            input_tokens: this.#sum.input,
            output_tokens: this.#sum.output,
            cache_read_input_tokens: this.#sum.cacheRead,
            cache_creation_input_tokens: this.#sum.cacheCreation,
          },
        };
        return [merged, event];
      }
    }
  }
}
