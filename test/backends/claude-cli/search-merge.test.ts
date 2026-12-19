import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SearchMerger } from '../../../src/backends/claude-cli/search-merge.ts';
import type { StreamEvent } from '../../../src/core/types.ts';

const ev = (e: object): StreamEvent => e as StreamEvent;
const start = (id: string, input: number, cacheRead: number) =>
  ev({
    type: 'message_start',
    message: {
      id, type: 'message', role: 'assistant', model: 'claude-mock-1', content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: input, output_tokens: 1, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 0 },
    },
  });
const text = (index: number, t: string): StreamEvent[] => [
  ev({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }),
  ev({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: t } }),
  ev({ type: 'content_block_stop', index }),
];
const search = (index: number): StreamEvent[] => [
  ev({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: 'toolu_1', name: 'WebSearch', input: {} } }),
  ev({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '{"query":"q"}' } }),
  ev({ type: 'content_block_stop', index }),
];
const end = (reason: string, output: number): StreamEvent[] => [
  ev({ type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: output } }),
  ev({ type: 'message_stop' }),
];

const searchTurn: StreamEvent[] = [
  start('msg_1', 100, 0), ...text(0, '検索します。'), ...search(1), ...end('tool_use', 20),
  start('msg_2', 300, 90), ...text(0, '答えです。'), ...end('end_turn', 30),
];

test('検索の tool_use を除き、番号を振り直して1つの応答にまとめる', () => {
  const m = new SearchMerger(true);
  const out = searchTurn.flatMap((e) => m.push(e));
  assert.deepEqual(out.map((e) => e.type), [
    'message_start',
    'content_block_start', 'content_block_delta', 'content_block_stop',
    'content_block_start', 'content_block_delta', 'content_block_stop',
    'message_delta', 'message_stop',
  ]);
  const starts = out.filter((e) => e.type === 'content_block_start');
  assert.deepEqual(starts.map((e) => (e.type === 'content_block_start' ? [e.index, e.content_block.type] : [])), [[0, 'text'], [1, 'text']]);
  const delta = out.find((e) => e.type === 'message_delta');
  assert.ok(delta?.type === 'message_delta');
  assert.equal(delta.delta.stop_reason, 'end_turn');
  // 使ったトークン数は、すべての応答の合計にする
  assert.equal(delta.usage.input_tokens, 400);
  assert.equal(delta.usage.output_tokens, 50);
  assert.equal(delta.usage.cache_read_input_tokens, 90);
});

test('Web 検索が無効なら、何も変えない', () => {
  const m = new SearchMerger(false);
  assert.deepEqual(searchTurn.flatMap((e) => m.push(e)), searchTurn);
});

test('検索で止まったまま続きが来なければ、message_stop を流さない', () => {
  const m = new SearchMerger(true);
  const out = searchTurn.slice(0, 9).flatMap((e) => m.push(e));
  assert.ok(!out.some((e) => e.type === 'message_stop'));
});
