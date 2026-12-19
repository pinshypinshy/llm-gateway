// 窓口ツールの受け渡し（設計書4章・5章・6章）。本物の claude CLI を、模擬の API につないで動かす。
// モデルの利用枠は使わない。

import { listSessions } from '@anthropic-ai/claude-agent-sdk';
import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ClaudeCliBackend } from '../../../src/backends/claude-cli/backend.ts';
import { CONTINUE_PROMPT } from '../../../src/backends/claude-cli/turn.ts';
import type { ChatRequest, ClientTool, StreamEvent } from '../../../src/core/types.ts';
import { createCliWorkdir, type CliWorkdir } from '../../helpers/cli-workdir.ts';
import { testOwner } from '../../helpers/owner.ts';
import { MOCK_MODEL, startMockAnthropic, type MockAnthropic } from '../../mock-anthropic/server.ts';

let mock: MockAnthropic;
let workdir: CliWorkdir;
let backend: ClaudeCliBackend;

before(async () => {
  mock = await startMockAnthropic();
  workdir = await createCliWorkdir();
  backend = new ClaudeCliBackend({ upstream: { kind: 'mock', baseUrl: mock.baseUrl }, cwd: workdir.cwd });
});

after(async () => {
  await mock.close();
  await workdir.cleanup();
});

const readTool: ClientTool = {
  name: 'Read',
  description: 'Read a file',
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string', description: 'file path' }, limit: { type: 'integer', minimum: 1 } },
    required: ['path'],
    additionalProperties: false,
  },
};
const grepTool: ClientTool = { name: 'Grep', description: 'Search files', inputSchema: { type: 'object', properties: { pattern: { type: 'string' } } } };

function request(messages: BetaMessageParam[], tools: ClientTool[] = [readTool, grepTool]): ChatRequest {
  return { model: MOCK_MODEL, system: [{ type: 'text', text: 'example' }], messages, tools, webSearch: false };
}

async function collect(req: ChatRequest): Promise<StreamEvent[]> {
  const turn = await backend.startTurn(req, testOwner());
  const events: StreamEvent[] = [];
  for await (const e of turn.events) events.push(e);
  return events;
}

/** 応答1つ分（message_stop まで）を読む。TurnPool と同じく、繰り返しを閉じずに途中で止める */
async function readResponse(it: AsyncIterator<StreamEvent>): Promise<{ events: StreamEvent[]; done: boolean }> {
  const events: StreamEvent[] = [];
  while (true) {
    const next = await it.next();
    if (next.done === true) return { events, done: true };
    events.push(next.value);
    if (next.value.type === 'message_stop') return { events, done: false };
  }
}

const textOfEvents = (events: StreamEvent[]): string =>
  events.map((e) => (e.type === 'content_block_delta' && e.delta.type === 'text_delta' ? e.delta.text : '')).join('');

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface SentBody {
  tools?: { name: string; input_schema?: unknown; defer_loading?: boolean }[];
  messages: { role: string; content: string | { type: string; [k: string]: unknown }[] }[];
}
const sent = (i: number): SentBody => mock.messageRequests[i]?.body as SentBody;
const blocksOf = (body: SentBody) =>
  body.messages.filter((m) => m.role !== 'system').flatMap((m) => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content));

test('ツールを呼ぶ応答のあと CLI は結果を待ち、結果を渡すと同じ CLI が続ける', { timeout: 60_000 }, async () => {
  const before = mock.messageRequests.length;
  mock.enqueue(
    {
      blocks: [
        { type: 'text', text: '読みます。' },
        { type: 'tool_use', id: 'toolu_example_1', name: 'mcp__client__Read', input: { path: '/example/a.txt' } },
        { type: 'tool_use', id: 'toolu_example_2', name: 'mcp__client__Read', input: { path: '/example/b.txt' } },
      ],
    },
    { text: '2つとも読みました。' },
  );
  const turn = await backend.startTurn(request([{ role: 'user', content: 'a.txt と b.txt を読んで' }]), testOwner());
  const it = turn.events[Symbol.asyncIterator]();
  const first = await readResponse(it);
  assert.equal(first.done, false);

  const starts = first.events.flatMap((e) => (e.type === 'content_block_start' ? [e.content_block] : []));
  assert.deepEqual(starts.map((b) => (b.type === 'tool_use' ? [b.type, b.name, b.id] : [b.type])), [
    ['text'],
    ['tool_use', 'Read', 'toolu_example_1'],
    ['tool_use', 'Read', 'toolu_example_2'],
  ]);
  const delta = first.events.find((e) => e.type === 'message_delta');
  assert.equal(delta?.type === 'message_delta' ? delta.delta.stop_reason : undefined, 'tool_use');

  // 11章のテスト7：API に送るツールの一覧は、窓口ツールと、中身のない置き場所だけ。スキーマはそのまま写る
  const tools = sent(before).tools ?? [];
  assert.deepEqual(tools.map((t) => t.name).sort(), ['DeferredToolPlaceholder', 'mcp__client__Grep', 'mcp__client__Read']);
  assert.deepEqual(tools.find((t) => t.name === 'mcp__client__Read')?.input_schema, readTool.inputSchema);
  assert.equal(tools.find((t) => t.name === 'DeferredToolPlaceholder')?.defer_loading, true);
  for (const t of tools) if (t.name !== 'DeferredToolPlaceholder') assert.notEqual(t.defer_loading, true, t.name);

  // 結果が届くまで、CLI は続きを API に頼まない
  await sleep(1000);
  assert.equal(mock.messageRequests.length - before, 1);

  // 11章のテスト2・3：まとめて届いた2つの結果が、正しい ID に渡り、24万文字の結果も切られずに届く
  const big = 'y'.repeat(240_000);
  assert.equal(turn.resume([
    { type: 'tool_result', tool_use_id: 'toolu_example_2', content: [{ type: 'text', text: big }] },
    { type: 'tool_result', tool_use_id: 'toolu_example_1', content: '中身A' },
  ]), true);
  const second = await readResponse(it);
  assert.equal(textOfEvents(second.events), '2つとも読みました。');
  assert.equal((await readResponse(it)).done, true);

  assert.equal(mock.messageRequests.length - before, 2);
  const results = blocksOf(sent(before + 1)).filter((b) => b.type === 'tool_result');
  assert.deepEqual(results.map((b) => b['tool_use_id']), ['toolu_example_1', 'toolu_example_2']);
  assert.ok(JSON.stringify(results[0]?.['content']).includes('中身A'));
  assert.ok(JSON.stringify(results[1]?.['content']).includes(big));
  // 同じ CLI が続けたので、履歴から作り直したときの継続の指示は入らない
  assert.ok(!JSON.stringify(sent(before + 1).messages).includes(CONTINUE_PROMPT));
  assert.deepEqual(await listSessions({ dir: workdir.cwd }), []);
});

test('結果を待っている CLI を閉じても、API に続きを頼まず、記録も残らない', { timeout: 60_000 }, async () => {
  const before = mock.messageRequests.length;
  mock.enqueue({ blocks: [{ type: 'tool_use', id: 'toolu_example_close', name: 'mcp__client__Grep', input: { pattern: 'x' } }] });
  const turn = await backend.startTurn(request([{ role: 'user', content: '探して' }]), testOwner());
  const it = turn.events[Symbol.asyncIterator]();
  await readResponse(it);
  // ツールを呼ぶ応答の直後（窓口ツールが呼ばれる前かもしれない時点）で閉じる
  await turn.abort();
  await sleep(2500);
  assert.equal(mock.messageRequests.length - before, 1);
  assert.deepEqual(await listSessions({ dir: workdir.cwd }), []);
});

test('変換できない結果は渡さずに false を返し、上限を超える結果はエラーとしてモデルに返す', { timeout: 60_000 }, async () => {
  const before = mock.messageRequests.length;
  mock.enqueue(
    { blocks: [{ type: 'tool_use', id: 'toolu_example_big', name: 'mcp__client__Read', input: { path: '/example/big' } }] },
    { text: '大きすぎました。' },
  );
  const turn = await backend.startTurn(request([{ role: 'user', content: '大きいファイルを読んで' }]), testOwner());
  const it = turn.events[Symbol.asyncIterator]();
  await readResponse(it);
  const doc = { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'x' } } as const;
  assert.equal(turn.resume([{ type: 'tool_result', tool_use_id: 'toolu_example_big', content: [doc] }]), false);
  assert.equal(turn.resume([{ type: 'tool_result', tool_use_id: 'toolu_example_big', content: 'z'.repeat(500_001) }]), true);
  while (!(await readResponse(it)).done);
  const result = blocksOf(sent(before + 1)).find((b) => b.type === 'tool_result');
  assert.equal(result?.['is_error'], true);
  assert.ok(JSON.stringify(result?.['content']).includes('too large'));
  assert.ok(!JSON.stringify(result?.['content']).includes('zzzz'));
});

test('ツールの呼び出しと結果を含む履歴が欠けずに API に届き、結果のあとを続けられる', { timeout: 60_000 }, async () => {
  // 11章のテスト1・2・4：待機中のプロセスがない状態で、同時に指示された2つのツールの結果が届く
  const before = mock.messageRequests.length;
  mock.enqueue({ text: '2つのファイルを読みました。' });
  const big = 'x'.repeat(240_000);
  const events = await collect(request([
    { role: 'user', content: 'a.txt と b.txt を読んで' },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: '読みます。' },
        { type: 'tool_use', id: 'toolu_example_a', name: 'Read', input: { path: '/example/a.txt' } },
        { type: 'tool_use', id: 'toolu_example_b', name: 'Read', input: { path: '/example/b.txt' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_example_a', content: '中身A' },
        // 11章のテスト3：24万文字の結果が、切られずに届く
        { type: 'tool_result', tool_use_id: 'toolu_example_b', content: [{ type: 'text', text: big }], cache_control: { type: 'ephemeral' } },
      ],
    },
  ]));

  const text = events.map((e) => (e.type === 'content_block_delta' && e.delta.type === 'text_delta' ? e.delta.text : '')).join('');
  assert.equal(text, '2つのファイルを読みました。');
  assert.equal(mock.messageRequests.length - before, 1);

  const messages = sent(before).messages.filter((m) => m.role !== 'system');
  const blocks = messages.flatMap((m) => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content));
  const uses = blocks.filter((b) => b.type === 'tool_use');
  assert.deepEqual(uses.map((b) => [b['id'], b['name'], b['input']]), [
    ['toolu_example_a', 'mcp__client__Read', { path: '/example/a.txt' }],
    ['toolu_example_b', 'mcp__client__Read', { path: '/example/b.txt' }],
  ]);
  const results = blocks.filter((b) => b.type === 'tool_result');
  assert.deepEqual(results.map((b) => b['tool_use_id']), ['toolu_example_a', 'toolu_example_b']);
  assert.equal(JSON.stringify(results[0]?.['content']).includes('中身A'), true);
  const bigSent = JSON.stringify(results[1]?.['content']);
  assert.ok(bigSent.includes(big), `length ${bigSent.length}`);
  assert.ok(!bigSent.includes('interrupted'));
  // 結果のあとに、継続の指示が入力として届く
  const last = messages.at(-1);
  assert.equal(last?.role, 'user');
  assert.ok(JSON.stringify(last?.content).includes(CONTINUE_PROMPT));
  assert.deepEqual(await listSessions({ dir: workdir.cwd }), []);
});
