// 本物の claude CLI（SDK に同梱のもの）を、模擬の API につないで動かす。
// モデルの利用枠は使わない。

import { listSessions } from '@anthropic-ai/claude-agent-sdk';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ClaudeCliBackend } from '../../../src/backends/claude-cli/backend.ts';
import { SERVER_NOTES } from '../../../src/backends/claude-cli/system-prompt.ts';
import type { StreamEvent } from '../../../src/core/types.ts';
import { createCliWorkdir, type CliWorkdir } from '../../helpers/cli-workdir.ts';
import { MOCK_MODEL, startMockAnthropic, type MockAnthropic } from '../../mock-anthropic/server.ts';

let mock: MockAnthropic;
let workdir: CliWorkdir;
let backend: ClaudeCliBackend;
const caller = { keyName: 'test' };

before(async () => {
  mock = await startMockAnthropic();
  workdir = await createCliWorkdir();
  backend = new ClaudeCliBackend({ upstream: { kind: 'mock', baseUrl: mock.baseUrl }, cwd: workdir.cwd });
});

after(async () => {
  await mock.close();
  await workdir.cleanup();
});

test('履歴のない1問の答えが、ストリームのイベントとして届く', { timeout: 60_000 }, async () => {
  mock.enqueue({ text: '模擬の答えです。' });
  const turn = await backend.startTurn(
    {
      model: MOCK_MODEL,
      system: [{ type: 'text', text: 'あなたは例のアシスタントです。' }],
      messages: [{ role: 'user', content: 'こんにちは' }],
      webSearch: false,
    },
    caller,
  );

  const events: StreamEvent[] = [];
  let sessionsAtStop = -1;
  for await (const e of turn.events) {
    events.push(e);
    // 消す前に記録があったことを確かめておく（書かれていないのに「消えた」と判定しないため）
    if (e.type === 'message_stop') sessionsAtStop = (await listSessions({ dir: workdir.cwd })).length;
  }

  // 台本の文が、順に届き、message_stop で終わる
  const text = events
    .filter((e) => e.type === 'content_block_delta' && e.delta.type === 'text_delta')
    .map((e) => (e.type === 'content_block_delta' && e.delta.type === 'text_delta' ? e.delta.text : ''))
    .join('');
  assert.equal(text, '模擬の答えです。');
  assert.equal(events[0]?.type, 'message_start');
  assert.equal(events.at(-1)?.type, 'message_stop');

  // 模擬の API にだけ、ダミーのキーで届いている（本物のログインを使っていない）
  assert.ok(mock.requests.length > 0);
  for (const r of mock.requests) assert.equal(r.usedMockKey, true, `${r.method} ${r.path}`);

  const sent = mock.messageRequests.at(-1)?.body as { system?: unknown; messages: unknown[]; tools?: unknown[] };
  // system に、5章の2つの文が足されている
  const system = JSON.stringify(sent.system);
  assert.ok(system.includes('あなたは例のアシスタントです。'));
  for (const note of SERVER_NOTES) assert.ok(system.includes(JSON.stringify(note).slice(1, -1)), note);

  // ターンが終わったら、このターンの記録が消えている
  assert.equal(sessionsAtStop, 1);
  const sessions = await listSessions({ dir: workdir.cwd });
  assert.deepEqual(sessions, []);
});

// 設計書11章のテスト7
test('API に送られるツールの一覧に、実行できるツールが含まれない', () => {
  assert.ok(mock.messageRequests.length > 0);
  for (const r of mock.messageRequests) {
    const tools = (r.body as { tools?: unknown[] }).tools ?? [];
    assert.deepEqual(tools, [], JSON.stringify(tools).slice(0, 500));
  }
});
