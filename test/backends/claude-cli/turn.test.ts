// 本物の claude CLI（SDK に同梱のもの）を、模擬の API につないで動かす。
// モデルの利用枠は使わない。

import { listSessions } from '@anthropic-ai/claude-agent-sdk';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ClaudeCliBackend } from '../../../src/backends/claude-cli/backend.ts';
import { environmentNote, SERVER_NOTES } from '../../../src/backends/claude-cli/system-prompt.ts';
import type { LogEntry } from '../../../src/core/log.ts';
import type { ChatRequest, StreamEvent } from '../../../src/core/types.ts';
import { createCliWorkdir, type CliWorkdir } from '../../helpers/cli-workdir.ts';
import { testOwner } from '../../helpers/owner.ts';
import { MOCK_MODEL, startMockAnthropic, type MockAnthropic } from '../../mock-anthropic/server.ts';

let mock: MockAnthropic;
let workdir: CliWorkdir;
let backend: ClaudeCliBackend;
const logs: LogEntry[] = [];
const caller = testOwner();

before(async () => {
  mock = await startMockAnthropic();
  workdir = await createCliWorkdir();
  backend = new ClaudeCliBackend({
    upstream: { kind: 'mock', baseUrl: mock.baseUrl },
    cwd: workdir.cwd,
    logger: (e) => logs.push(e),
  });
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
      tools: [],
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
  for (const note of [environmentNote(workdir.cwd), ...SERVER_NOTES]) assert.ok(system.includes(JSON.stringify(note).slice(1, -1)), note);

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

/** 1つのターンを最後まで流し、答えの文を返す */
async function runTurn(messages: ChatRequest['messages']): Promise<string> {
  const turn = await backend.startTurn(
    { model: MOCK_MODEL, system: [{ type: 'text', text: 'example' }], messages, tools: [], webSearch: false },
    caller,
  );
  let text = '';
  for await (const e of turn.events) {
    if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') text += e.delta.text;
  }
  return text;
}

interface SentMessage {
  role: string;
  content: string | { type: string; text?: string; signature?: string }[];
}

/**
 * 模擬の API が最後に受け取った messages を、役割と文の並びにする。
 * CLI が末尾に足す環境情報の `system` メッセージ（設計書5章）は除く。
 */
function lastSentMessages(): { role: string; texts: string[]; raw: string }[] {
  const body = mock.messageRequests.at(-1)?.body as { messages: SentMessage[] };
  const added = body.messages.at(-1);
  assert.equal(added?.role, 'system');
  assert.ok(JSON.stringify(added?.content).includes('# Environment'));
  return body.messages.slice(0, -1).map((m) => ({
    role: m.role,
    texts: typeof m.content === 'string' ? [m.content] : m.content.flatMap((b) => (b.text === undefined ? [] : [b.text])),
    raw: JSON.stringify(m.content),
  }));
}

// 設計書11章のテスト1（段階1では、ツールを含まない形）
test('履歴が、欠けずに順番どおり API まで届く', { timeout: 60_000 }, async () => {
  mock.enqueue({ text: '3つ目の答え' });
  const answer = await runTurn([
    { role: 'user', content: '質問その1' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '考えた内容', signature: 'sig-example-1' },
        { type: 'text', text: '答えその1' },
      ],
    },
    { role: 'user', content: '質問その2' },
  ]);
  assert.equal(answer, '3つ目の答え');

  const sent = lastSentMessages();
  assert.deepEqual(sent.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.ok(sent[0]?.texts.includes('質問その1'));
  assert.ok(sent[1]?.texts.includes('答えその1'));
  assert.ok(sent[1]?.raw.includes('sig-example-1'), '思考ブロックの署名が届いている');
  assert.ok(sent[2]?.texts.includes('質問その2'));

  assert.deepEqual(await listSessions({ dir: workdir.cwd }), []);
});

// 設計書11章のテスト5
test('履歴を巻き戻したリクエストに、取り消した内容が混ざらない', { timeout: 60_000 }, async () => {
  mock.enqueue({ text: '元の答え' }, { text: '巻き戻した後の答え' });
  await runTurn([
    { role: 'user', content: '最初の質問' },
    { role: 'assistant', content: '取り消される答え' },
    { role: 'user', content: '取り消される質問' },
  ]);
  await runTurn([
    { role: 'user', content: '最初の質問' },
    { role: 'assistant', content: '書き直した答え' },
    { role: 'user', content: '新しい質問' },
  ]);

  const all = JSON.stringify(mock.messageRequests.at(-1)?.body);
  assert.ok(all.includes('書き直した答え'));
  assert.ok(all.includes('新しい質問'));
  assert.ok(!all.includes('取り消される答え'));
  assert.ok(!all.includes('取り消される質問'));
});

/** API に送った messages から、比べやすい形を作る（cache_control と、CLI が足す末尾の環境情報は除く） */
function sentMessages(index: number): string[] {
  const body = mock.messageRequests.at(index)?.body as { messages: { role: string; content: unknown }[] };
  const strip = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(strip)
      : typeof v === 'object' && v !== null
        ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'cache_control').map(([k, x]) => [k, strip(x)]))
        : v;
  return body.messages.map((m) => JSON.stringify([m.role, strip(typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content)]));
}

// 設計書6章の控え：前回 API に送った内容が、次のリクエストの頭にそのまま入っていれば、
// プロンプトキャッシュが履歴の部分に効く
test('控えを使うと、前回 API に送った内容が、次のリクエストの頭にそのまま入る', { timeout: 60_000 }, async () => {
  mock.enqueue({ text: '控えの答え1' }, { text: '控えの答え2' });
  await runTurn([{ role: 'user', content: '控えの質問1' }]);
  const first = sentMessages(-1);
  await runTurn([
    { role: 'user', content: '控えの質問1' },
    { role: 'assistant', content: '控えの答え1' },
    { role: 'user', content: '控えの質問2' },
  ]);
  const second = sentMessages(-1);
  assert.deepEqual(second.slice(0, first.length), first);
  assert.ok(second[first.length]?.includes('控えの答え1'));
});

// 設計書11章のテスト8
test('巻き戻しや要約で控えと一致しなくなった履歴に、古い内容が混ざらない', { timeout: 60_000 }, async () => {
  mock.enqueue({ text: '巻き戻しの答え1' }, { text: '取り消される答え2' }, { text: '書き直した後の答え' }, { text: '要約の後の答え' });
  await runTurn([{ role: 'user', content: '巻き戻しの質問1' }]);
  const first = sentMessages(-1);
  await runTurn([
    { role: 'user', content: '巻き戻しの質問1' },
    { role: 'assistant', content: '巻き戻しの答え1' },
    { role: 'user', content: '取り消される質問2' },
  ]);

  // 2つ目の質問を書き直す
  await runTurn([
    { role: 'user', content: '巻き戻しの質問1' },
    { role: 'assistant', content: '巻き戻しの答え1' },
    { role: 'user', content: '書き直した質問2' },
  ]);
  const rewound = JSON.stringify(mock.messageRequests.at(-1)?.body);
  assert.ok(!rewound.includes('取り消される質問2') && !rewound.includes('取り消される答え2'));
  assert.ok(rewound.includes('書き直した質問2'));
  // 一致した部分は控えを使うので、1回目に送った内容が頭に入っている
  assert.deepEqual(sentMessages(-1).slice(0, first.length), first);

  // 要約されて、最初から違う履歴になった
  await runTurn([
    { role: 'user', content: '要約：これまでの会話の要約' },
    { role: 'assistant', content: '了解しました' },
    { role: 'user', content: '要約の後の質問' },
  ]);
  const summarized = JSON.stringify(mock.messageRequests.at(-1)?.body);
  for (const old of ['巻き戻しの質問1', '巻き戻しの答え1', '書き直した質問2', '書き直した後の答え']) {
    assert.ok(!summarized.includes(old), old);
  }
  assert.deepEqual(await listSessions({ dir: workdir.cwd }), []);
});

test('記録が残っていないのに、削除の失敗の警告を出さない', () => {
  // 履歴を読み込ませたターンでは作業フォルダに記録ができず、deleteSession は「見つからない」になる
  assert.deepEqual(logs.filter((l) => l.event === 'warning'), []);
});
