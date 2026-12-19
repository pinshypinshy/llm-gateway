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

interface SentBody {
  tools?: { name: string; input_schema?: unknown; defer_loading?: boolean }[];
  messages: { role: string; content: string | { type: string; [k: string]: unknown }[] }[];
}
const sent = (i: number): SentBody => mock.messageRequests[i]?.body as SentBody;

test('ツールを呼ぶ応答でターンが終わり、クライアントには元のツール名で届く', { timeout: 60_000 }, async () => {
  const before = mock.messageRequests.length;
  mock.enqueue({
    blocks: [
      { type: 'text', text: '読みます。' },
      { type: 'tool_use', id: 'toolu_example_1', name: 'mcp__client__Read', input: { path: '/example/a.txt' } },
    ],
  });
  const events = await collect(request([{ role: 'user', content: 'a.txt を読んで' }]));

  const starts = events.flatMap((e) => (e.type === 'content_block_start' ? [e.content_block] : []));
  assert.deepEqual(starts.map((b) => b.type), ['text', 'tool_use']);
  const toolUse = starts[1];
  assert.ok(toolUse?.type === 'tool_use');
  assert.equal(toolUse.name, 'Read');
  assert.equal(toolUse.id, 'toolu_example_1');
  const json = events
    .map((e) => (e.type === 'content_block_delta' && e.delta.type === 'input_json_delta' ? e.delta.partial_json : ''))
    .join('');
  assert.deepEqual(JSON.parse(json), { path: '/example/a.txt' });
  const delta = events.find((e) => e.type === 'message_delta');
  assert.equal(delta?.type === 'message_delta' ? delta.delta.stop_reason : undefined, 'tool_use');
  assert.equal(events.at(-1)?.type, 'message_stop');

  // CLI は続きを API に頼まずに閉じる（結果は次のリクエストで届く）
  assert.equal(mock.messageRequests.length - before, 1);
  assert.deepEqual(await listSessions({ dir: workdir.cwd }), []);

  // 11章のテスト7：API に送るツールの一覧は、窓口ツールと、中身のない置き場所だけ。スキーマはそのまま写る
  const tools = sent(before).tools ?? [];
  assert.deepEqual(tools.map((t) => t.name).sort(), ['DeferredToolPlaceholder', 'mcp__client__Grep', 'mcp__client__Read']);
  assert.deepEqual(tools.find((t) => t.name === 'mcp__client__Read')?.input_schema, readTool.inputSchema);
  assert.equal(tools.find((t) => t.name === 'DeferredToolPlaceholder')?.defer_loading, true);
  for (const t of tools) if (t.name !== 'DeferredToolPlaceholder') assert.notEqual(t.defer_loading, true, t.name);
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
