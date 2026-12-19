// HTTP の窓口から、本物の claude CLI（模擬の API につないだもの）まで通す。
// 段階1の完了の条件（会話を続けられ、応答がストリーミングで届く）を、模擬の API で確かめる。

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ClaudeCliBackend } from '../../src/backends/claude-cli/backend.ts';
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

async function ask(messages: unknown[], stream: boolean): Promise<Response> {
  return fetch(app.directUrl + '/v1/messages?beta=true', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${keys.plainKey}` },
    body: JSON.stringify({ model: 'claude-example', max_tokens: 1000, system: '例の指示', messages, stream }),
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
