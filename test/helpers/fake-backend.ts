// 台本どおりのイベントを返す、偽の裏側。HTTP の窓口のテストに使う。

import type { Owner } from '../../src/auth/owner.ts';
import type { Backend, ChatRequest, StreamEvent, ToolResult, Turn } from '../../src/core/types.ts';

export type Step =
  | { readonly kind: 'event'; readonly event: StreamEvent }
  | { readonly kind: 'wait'; readonly ms: number }
  | { readonly kind: 'fail'; readonly error: Error }
  /** abort が呼ばれるまで止まる */
  | { readonly kind: 'hang' };

export class FakeBackend implements Backend<Owner> {
  readonly requests: { request: ChatRequest; keyName: string }[] = [];
  aborts = 0;
  #scripts: Step[][] = [];

  enqueue(...steps: Step[]): void {
    this.#scripts.push(steps);
  }

  async startTurn(request: ChatRequest, caller: Owner): Promise<Turn> {
    this.requests.push({ request, keyName: caller.keyName });
    const steps = this.#scripts.shift() ?? [];
    const abort = Promise.withResolvers<void>();
    let aborted = false;
    const self = this;
    async function* events(): AsyncGenerator<StreamEvent> {
      for (const s of steps) {
        if (aborted) throw new Error('aborted');
        if (s.kind === 'event') yield s.event;
        else if (s.kind === 'wait') await Promise.race([sleep(s.ms), abort.promise]);
        else if (s.kind === 'fail') throw s.error;
        else await abort.promise;
      }
      if (aborted) throw new Error('aborted');
    }
    return {
      events: events(),
      submitToolResult(_r: ToolResult) {
        throw new Error('not supported');
      },
      async abort() {
        aborted = true;
        self.aborts++;
        abort.resolve();
      },
    };
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 1つのテキストのブロックだけの応答のイベント */
export function textReply(text: string, usage = { input: 10, output: 5, cacheRead: 0 }): Step[] {
  const ev = (event: object): Step => ({ kind: 'event', event: event as StreamEvent });
  return [
    ev({
      type: 'message_start',
      message: {
        id: 'msg_fake', type: 'message', role: 'assistant', model: 'claude-mock-1', content: [],
        stop_reason: null, stop_sequence: null,
        usage: { input_tokens: usage.input, output_tokens: 1, cache_read_input_tokens: usage.cacheRead, cache_creation_input_tokens: 0 },
      },
    }),
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } }),
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
    ev({ type: 'content_block_stop', index: 0 }),
    ev({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: usage.output } }),
    ev({ type: 'message_stop' }),
  ];
}
