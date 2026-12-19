// HTTP の窓口から、本物の claude CLI（模擬の API につないだもの）まで通す。
// 段階1の完了の条件（会話を続けられ、応答がストリーミングで届く）を、模擬の API で確かめる。

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ClaudeCliBackend } from '../../src/backends/claude-cli/backend.ts';
import { CONTINUE_PROMPT } from '../../src/backends/claude-cli/turn.ts';
import { parseSse, startTestApp, testKeys, textOf, type TestApp } from '../helpers/app.ts';
import { createCliWorkdir, type CliWorkdir } from '../helpers/cli-workdir.ts';
import { startMockAnthropic, type MockAnthropic } from '../mock-anthropic/server.ts';

const keys = testKeys();
let mock: MockAnthropic;
let workdir: CliWorkdir;
let app: TestApp;

before(async () => {
  mock = await startMockAnthropic();
  workdir = await createCliWorkdir();
  const backend = new ClaudeCliBackend({ upstream: { kind: 'mock', baseUrl: mock.baseUrl }, cwd: workdir.cwd });
  app = await startTestApp({ backend, keys: keys.records });
});

after(async () => {
  await app.close();
  await mock.close();
  await workdir.cleanup();
});

async function ask(messages: unknown[], stream: boolean, extra: Record<string, unknown> = {}): Promise<Response> {
  return fetch(app.directUrl + '/v1/messages?beta=true', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${keys.plainKey}` },
    body: JSON.stringify({ model: 'claude-example', max_tokens: 1000, system: '例の指示', messages, stream, ...extra }),
  });
}

test('会話を続けられ、応答がストリーミングで届く', { timeout: 60_000 }, async () => {
  mock.enqueue({ text: '1つ目の答え' }, { text: '2つ目の答え' });

  const first = await ask([{ role: 'user', content: '1つ目の質問' }], true);
  assert.match(first.headers.get('content-type') ?? '', /^text\/event-stream/);
  const firstEvents = parseSse(await first.text());
  assert.equal(textOf(firstEvents), '1つ目の答え');
  assert.equal(firstEvents.at(-1)?.event, 'message_stop');

  const second = await ask(
    [
      { role: 'user', content: '1つ目の質問' },
      { role: 'assistant', content: textOf(firstEvents) },
      { role: 'user', content: '2つ目の質問' },
    ],
    true,
  );
  assert.equal(textOf(parseSse(await second.text())), '2つ目の答え');

  // 2回目の API へのリクエストに、1回目のやり取りが入っている
  const sent = JSON.stringify(mock.messageRequests.at(-1)?.body);
  for (const t of ['1つ目の質問', '1つ目の答え', '2つ目の質問']) assert.ok(sent.includes(t), t);
});

test('stream: false でも答えが返る', { timeout: 60_000 }, async () => {
  mock.enqueue({ text: 'まとめた答え' });
  const res = await ask([{ role: 'user', content: '質問' }], false);
  assert.equal(res.status, 200);
  const msg = (await res.json()) as { content: { text: string }[] };
  assert.equal(msg.content[0]?.text, 'まとめた答え');
});

test('ツールを呼ぶ応答がクライアントの名前で届き、結果を送ると、待っていた CLI が続ける', { timeout: 60_000 }, async () => {
  const before = mock.messageRequests.length;
  const tools = [{ name: 'Bash', description: 'Run a command', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }];
  mock.enqueue(
    { blocks: [{ type: 'tool_use', id: 'toolu_example_http', name: 'mcp__client__Bash', input: { command: 'ls' } }] },
    { text: 'ファイルは2つです。' },
  );
  const question = { role: 'user', content: 'ファイルを数えて' };
  const first = parseSse(await (await ask([question], true, { tools })).text());
  const start = first.find((e) => e.event === 'content_block_start')?.data as { content_block: { type: string; name: string; id: string } };
  assert.deepEqual([start.content_block.type, start.content_block.name, start.content_block.id], ['tool_use', 'Bash', 'toolu_example_http']);
  assert.equal(first.at(-1)?.event, 'message_stop');

  const second = await ask(
    [
      question,
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_example_http', name: 'Bash', input: { command: 'ls' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_example_http', content: 'a.txt\nb.txt' }] },
    ],
    true,
    { tools },
  );
  assert.equal(textOf(parseSse(await second.text())), 'ファイルは2つです。');
  const last = JSON.stringify(mock.messageRequests.at(-1)?.body);
  assert.ok(last.includes('a.txt\\nb.txt'));
  // 履歴から作り直さず、待っていた CLI が続けた
  assert.equal(mock.messageRequests.length - before, 2);
  assert.ok(!last.includes(CONTINUE_PROMPT));
  const requests = app.logs.filter((e) => e.event === 'request' && e.path === '/v1/messages').slice(-2);
  assert.deepEqual(requests.map((e) => (e.event === 'request' ? e.resumed : undefined)), [false, true]);
});
