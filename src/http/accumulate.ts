// ストリームのイベントを、`stream: false` のときに返す1つのメッセージにまとめる。

import type {
  BetaContentBlock,
  BetaMessage,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { StreamEvent } from '../core/types.ts';

export class MessageAccumulator {
  #message: BetaMessage | undefined;
  readonly #content: Record<string, unknown>[] = [];
  /** tool_use などの入力の、途中の JSON の文字列 */
  readonly #partialJson = new Map<number, string>();

  push(event: StreamEvent): void {
    switch (event.type) {
      case 'message_start':
        this.#message = structuredClone(event.message);
        break;
      case 'content_block_start':
        this.#content[event.index] = structuredClone(event.content_block) as unknown as Record<string, unknown>;
        break;
      case 'content_block_delta': {
        const block = this.#content[event.index];
        if (block === undefined) break;
        const d = event.delta;
        if (d.type === 'text_delta') block['text'] = String(block['text'] ?? '') + d.text;
        else if (d.type === 'thinking_delta') block['thinking'] = String(block['thinking'] ?? '') + d.thinking;
        else if (d.type === 'signature_delta') block['signature'] = d.signature;
        else if (d.type === 'input_json_delta') {
          this.#partialJson.set(event.index, (this.#partialJson.get(event.index) ?? '') + d.partial_json);
        } else if (d.type === 'citations_delta') {
          const list = Array.isArray(block['citations']) ? (block['citations'] as unknown[]) : [];
          list.push(d.citation);
          block['citations'] = list;
        }
        break;
      }
      case 'content_block_stop': {
        const json = this.#partialJson.get(event.index);
        const block = this.#content[event.index];
        if (json !== undefined && block !== undefined) {
          block['input'] = json === '' ? {} : JSON.parse(json);
          this.#partialJson.delete(event.index);
        }
        break;
      }
      case 'message_delta':
        if (this.#message !== undefined) {
          this.#message.stop_reason = event.delta.stop_reason;
          this.#message.stop_sequence = event.delta.stop_sequence;
          // message_delta の usage は、null の項目を「変化なし」として扱う
          this.#message.usage = { ...this.#message.usage, ...(definedOnly(event.usage) as Partial<BetaMessage['usage']>) };
        }
        break;
      case 'message_stop':
        break;
    }
  }

  result(): BetaMessage {
    if (this.#message === undefined) throw new Error('message_start was not received');
    return { ...this.#message, content: this.#content.filter((b) => b !== undefined) as unknown as BetaContentBlock[] };
  }
}

function definedOnly<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined)) as Partial<T>;
}
