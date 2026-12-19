// 窓口ツールの受け渡し（設計書4章・5章・6章）。本物の claude CLI を、模擬の API につないで動かす。
// モデルの利用枠は使わない。

import { listSessions } from '@anthropic-ai/claude-agent-sdk';
import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ClaudeCliBackend } from '../../../src/backends/claude-cli/backend.ts';
import { normalizeHistory, withModelToolNames } from '../../../src/backends/claude-cli/transcript.ts';
import { ToolNames } from '../../../src/backends/claude-cli/window-tools.ts';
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

/** 入力なしで続けたときに、CLI が結果のメッセージに足す1文 */
const CLI_CONTINUE_TEXT = 'Continue from where you left off.';
/** 入力を渡して続けたときに、CLI が間に挟む応答（入れないようにした） */
const CLI_FILLER = 'No response requested.';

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
  // 同じ CLI が続けたので、履歴から作り直したときに CLI が足すものは入らない
  assert.ok(!JSON.stringify(sent(before + 1).messages).includes(CLI_CONTINUE_TEXT));
  assert.ok(!JSON.stringify(sent(before + 1).messages).includes(CLI_FILLER));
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
  // 結果のメッセージで終わり、間に応答を挟まない。CLI は結果のメッセージに1文を足す
  const last = messages.at(-1);
  assert.equal(last?.role, 'user');
  assert.ok(JSON.stringify(last?.content).includes('toolu_example_b'));
  assert.ok(JSON.stringify(last?.content).includes(CLI_CONTINUE_TEXT));
  assert.ok(!JSON.stringify(messages).includes(CLI_FILLER));
  assert.deepEqual(await listSessions({ dir: workdir.cwd }), []);
});

/** API に送った messages を、比べやすい形にする（cache_control を除く） */
function sentMessages(index: number): string[] {
  const strip = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(strip)
      : typeof v === 'object' && v !== null
        ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'cache_control').map(([k, x]) => [k, strip(x)]))
        : v;
  return sent(index).messages.map((m) => JSON.stringify([m.role, strip(typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content)]));
}

// 設計書6章の控え：ツールを挟んだ会話でも、前回 API に送った内容が、次の質問のリクエストの頭にそのまま入る
test('ツールを挟んだ会話の次の質問でも、控えが結果のあとまで効く', { timeout: 60_000 }, async () => {
  mock.enqueue(
    { blocks: [{ type: 'tool_use', id: 'toolu_example_cache', name: 'mcp__client__Read', input: { path: '/example/c.txt' } }] },
    { text: '中身はCでした。' },
    { text: '次の答え' },
  );
  const question: BetaMessageParam = { role: 'user', content: 'c.txt を読んで' };
  const turn = await backend.startTurn(request([question]), testOwner());
  const it = turn.events[Symbol.asyncIterator]();
  await readResponse(it);
  // クライアントの Claude Code と同じく、結果は文字列で、is_error: false を付けて送る
  const toolResult = { type: 'tool_result' as const, tool_use_id: 'toolu_example_cache', content: '中身C', is_error: false };
  assert.equal(turn.resume([toolResult]), true);
  while (!(await readResponse(it)).done);
  const previous = sentMessages(mock.messageRequests.length - 1).slice(0, -1);

  const history: BetaMessageParam[] = [
    question,
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_example_cache', name: 'Read', input: { path: '/example/c.txt' } }] },
    { role: 'user', content: [toolResult] },
    { role: 'assistant', content: '中身はCでした。' },
  ];
  // 控えの、どのメッセージまでが一致するか（4つすべて＝ツールの結果とそのあとの答えまで）
  const prepared = backend.cache.prepare(
    withModelToolNames(normalizeHistory(history), new ToolNames(['Read'])),
    { sessionId: 'session-example', cwd: workdir.cwd, model: MOCK_MODEL },
  );
  assert.equal(prepared.reusedMessages, 4);

  await collect(request([...history, { role: 'user', content: '次の質問' }]));
  const next = sentMessages(mock.messageRequests.length - 1);
  // 前回送った内容（末尾の環境情報を除く）が、そのまま頭に入っている
  assert.deepEqual(next.slice(0, previous.length), previous);
});

// Claude Code は、会話の途中に system のメッセージ（環境の説明、残りの文字数など）を入れてくる（設計書12章）。
// 直接 API につないだときと同じく、system のまま、同じ位置で API に届ける
const systemText = (m: { role: string; content: unknown } | undefined): string =>
  m === undefined ? '' : typeof m.content === 'string' ? m.content : (m.content as { text?: string }[]).map((b) => b.text ?? '').join('');

test('最初の質問のあとの system のメッセージは質問の後ろに入り、次の質問でも控えが効く', { timeout: 60_000 }, async () => {
  mock.enqueue({ text: '答え1' }, { text: '答え2' });
  const question: BetaMessageParam = { role: 'user', content: '質問1' };
  const env: BetaMessageParam = { role: 'system', content: '# Environment\n例のクライアントの環境' };
  await collect(request([question, env]));
  const first = sent(mock.messageRequests.length - 1).messages;
  // 最初の質問では、記録が system のメッセージだけになり CLI が system として送らないので、質問の後ろに入れる
  assert.deepEqual(first.map((m) => m.role), ['user', 'system']);
  assert.ok(JSON.stringify(first[0]?.content).includes('例のクライアントの環境'));
  assert.ok(!JSON.stringify(first).includes(CLI_FILLER));
  const previous = sentMessages(mock.messageRequests.length - 1);

  const history: BetaMessageParam[] = [question, env, { role: 'assistant', content: '答え1' }];
  const prepared = backend.cache.prepare(normalizeHistory(history), { sessionId: 'session-example', cwd: workdir.cwd, model: MOCK_MODEL });
  // まとめたあとの数（質問と system のメッセージ、答え）
  assert.equal(prepared.reusedMessages, 2);

  await collect(request([...history, { role: 'user', content: '質問2' }]));
  const next = sentMessages(mock.messageRequests.length - 1);
  assert.deepEqual(next.slice(0, previous.length), previous);
});

test('ツールの結果のあとの system のメッセージも、system のまま結果のあとに届き、間に応答を挟まない', { timeout: 60_000 }, async () => {
  mock.enqueue({ text: '3行です。' }, { text: '次の答え' });
  const history: BetaMessageParam[] = [
    { role: 'user', content: 'a.txt を読んで' },
    { role: 'system', content: '# Environment\n例のクライアントの環境' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_example_sys', name: 'Read', input: { path: '/example/a.txt' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_example_sys', content: '1\n2\n3' }] },
    { role: 'system', content: '<total_tokens>1000 tokens left</total_tokens>' },
  ];
  await collect(request(history));
  const messages = sent(mock.messageRequests.length - 1).messages;
  // 最初の質問のあとの system のメッセージは、質問と同じメッセージに入る（前のテスト）
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'user', 'system']);
  assert.ok(JSON.stringify(messages[0]?.content).includes('例のクライアントの環境'));
  assert.ok(JSON.stringify(messages[2]?.content).includes('toolu_example_sys'));
  assert.ok(systemText(messages[3]).startsWith('<total_tokens>1000 tokens left</total_tokens>'));
  assert.ok(!JSON.stringify(messages).includes(CLI_FILLER));
  const previous = sentMessages(mock.messageRequests.length - 1);

  const answered = [...history, { role: 'assistant', content: '3行です。' } as BetaMessageParam];
  const prepared = backend.cache.prepare(
    withModelToolNames(normalizeHistory(answered), new ToolNames(['Read'])),
    { sessionId: 'session-example', cwd: workdir.cwd, model: MOCK_MODEL },
  );
  // まとめたあとの数（質問、呼び出し、結果、system のメッセージ、答え）
  assert.equal(prepared.reusedMessages, 5);
  await collect(request([...answered, { role: 'user', content: '次の質問' }]));
  const next = sentMessages(mock.messageRequests.length - 1);
  assert.deepEqual(next.slice(0, previous.length), previous);
});

test('結果を待ったまま閉じたターンも控えにし、履歴から作り直したリクエストの頭が前回と同じになる', { timeout: 60_000 }, async () => {
  mock.enqueue(
    { blocks: [{ type: 'tool_use', id: 'toolu_example_park', name: 'mcp__client__Read', input: { path: '/example/p.txt' } }] },
    { text: '読みました。' },
  );
  const question: BetaMessageParam = { role: 'user', content: 'p.txt を読んで' };
  const turn = await backend.startTurn(request([question]), testOwner());
  await readResponse(turn.events[Symbol.asyncIterator]());
  const previous = sentMessages(mock.messageRequests.length - 1);
  await turn.abort();

  await collect(request([
    question,
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_example_park', name: 'Read', input: { path: '/example/p.txt' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_example_park', content: '中身P' }] },
    { role: 'system', content: '<total_tokens>1000 tokens left</total_tokens>' },
  ]));
  const next = sentMessages(mock.messageRequests.length - 1);
  // 前回送った内容（質問と CLI の環境情報）のあとに、前回の応答（ツールの呼び出し）が続く
  assert.deepEqual(next.slice(0, previous.length), previous);
  assert.ok(next[previous.length]?.includes('toolu_example_park'));
  assert.ok(next[previous.length]?.startsWith('["assistant"'));
});
