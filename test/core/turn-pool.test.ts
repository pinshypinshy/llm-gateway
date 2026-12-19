// 待機中のターンの管理（設計書4章「待機中のターンの後始末」、9章「負荷の制限」）。偽の裏側で確かめる。

import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TurnPool, type ActiveTurn, type TurnCloseReason } from '../../src/core/turn-pool.ts';
import type { ChatRequest, StreamEvent } from '../../src/core/types.ts';
import { FakeBackend, textReply, toolUseReply } from '../helpers/fake-backend.ts';
import { testOwner } from '../helpers/owner.ts';

const question: BetaMessageParam = { role: 'user', content: 'a.txt を読んで' };
const answer: BetaMessageParam = {
  role: 'assistant',
  content: [{ type: 'tool_use', id: 'toolu_example_1', name: 'Read', input: { path: '/example/a.txt' } }],
};
const result: BetaMessageParam = {
  role: 'user',
  content: [{ type: 'tool_result', tool_use_id: 'toolu_example_1', content: '中身' }],
};

function request(messages: BetaMessageParam[], extra: Partial<ChatRequest> = {}): ChatRequest {
  return {
    model: 'claude-mock-1',
    system: [{ type: 'text', text: 'example' }],
    messages,
    tools: [{ name: 'Read', inputSchema: { type: 'object' } }],
    webSearch: false,
    ...extra,
  };
}

/** 手で進める時計 */
function manualSchedule() {
  const timers: { fn: () => void; cancelled: boolean }[] = [];
  return {
    schedule(fn: () => void) {
      const t = { fn, cancelled: false };
      timers.push(t);
      return () => (t.cancelled = true);
    },
    fireAll() {
      for (const t of timers.splice(0)) if (!t.cancelled) t.fn();
    },
  };
}

function setup(maxTurns = 4) {
  const backend = new FakeBackend();
  const clock = manualSchedule();
  const closed: TurnCloseReason[] = [];
  const pool = new TurnPool({ maxTurns, waitMs: 60_000, schedule: clock.schedule, onClose: (r) => closed.push(r) });
  const owner = testOwner();
  const start = (req: ChatRequest, keyName = owner.keyName) => pool.start(req, keyName, () => backend.startTurn(req, owner));
  return { backend, clock, closed, pool, start };
}

async function read(turn: ActiveTurn | undefined): Promise<StreamEvent[]> {
  assert.ok(turn !== undefined);
  const events: StreamEvent[] = [];
  for await (const e of turn.response()) events.push(e);
  return events;
}

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

test('ツールを呼ぶ応答で待機に入り、続きのリクエストで結果を渡して続ける', async () => {
  const { backend, pool, start } = setup();
  backend.enqueue(...toolUseReply([{ id: 'toolu_example_1', name: 'Read' }]), ...textReply('読みました'));
  const first = await read(await start(request([question])));
  assert.equal(first.at(-1)?.type, 'message_stop');
  assert.deepEqual([pool.active, pool.waiting], [1, 1]);

  const resumed = await pool.resume(request([question, answer, result]), testOwner().keyName);
  assert.ok(resumed !== undefined);
  assert.deepEqual(backend.resumed, [[{ type: 'tool_result', tool_use_id: 'toolu_example_1', content: '中身' }]]);
  const second = await read(resumed);
  assert.ok(second.some((e) => e.type === 'content_block_delta' && e.delta.type === 'text_delta' && e.delta.text === '読みました'));
  // 最後の応答を読み切ったら、枠を返す
  assert.deepEqual([pool.active, pool.waiting], [0, 0]);
  assert.equal(backend.requests.length, 1);
});

test('キー・設定・履歴・結果のどれかが違えば、続きとして扱わない。同じ ID を待つターンは、もう使えないので閉じる', async () => {
  const key = testOwner().keyName;
  const otherResult: BetaMessageParam = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_other', content: 'x' }] };
  const withText: BetaMessageParam = {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'toolu_example_1', content: '中身' }, { type: 'text', text: '追記' }],
  };
  const trailingSystem: BetaMessageParam = { role: 'system', content: '<total_tokens>100 tokens left</total_tokens>' };
  // [名前, リクエスト, キー, 待機中のターンを閉じるか]
  const cases: [string, ChatRequest, string, boolean][] = [
    ['別のキー', request([question, answer, result]), 'someone-else', false],
    ['待っていない ID の結果', request([question, answer, otherResult]), key, false],
    ['結果がない', request([question, answer, { role: 'user', content: '続けて' }]), key, false],
    ['別の system', request([question, answer, result], { system: [{ type: 'text', text: 'other' }] }), key, true],
    ['別のツール', request([question, answer, result], { tools: [] }), key, true],
    ['前の履歴が違う', request([{ role: 'user', content: '別の質問' }, answer, result]), key, true],
    ['間に別のメッセージがある', request([question, { role: 'assistant', content: 'x' }, { role: 'user', content: 'y' }, answer, result]), key, true],
    ['結果のほかにテキストがある', request([question, answer, withText]), key, true],
    ['結果のあとに system のメッセージがある', request([question, answer, result, trailingSystem]), key, true],
  ];
  for (const [name, req, keyName, closes] of cases) {
    const { backend, closed, pool, start } = setup();
    backend.enqueue(...toolUseReply([{ id: 'toolu_example_1', name: 'Read' }]));
    await read(await start(request([question])));
    assert.equal(await pool.resume(req, keyName), undefined, name);
    assert.equal(backend.resumed.length, 0, name);
    assert.deepEqual([pool.waiting, closed], closes ? [0, ['unresumable']] : [1, []], name);
  }
});

test('cache_control や、文字列とテキストのブロックの違いは、意味を変えないので続きとして扱う', async () => {
  const { backend, pool, start } = setup();
  const env: BetaMessageParam = { role: 'system', content: '# Environment\n例の環境' };
  backend.enqueue(...toolUseReply([{ id: 'toolu_example_1', name: 'Read' }]));
  await read(await start(request([question, env])));
  const cached: BetaMessageParam = {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'toolu_example_1', content: '中身', cache_control: { type: 'ephemeral' } }],
  };
  const envAsBlocks: BetaMessageParam = { role: 'system', content: [{ type: 'text', text: '# Environment\n例の環境' }] };
  assert.ok((await pool.resume(request([question, envAsBlocks, answer, cached]), testOwner().keyName)) !== undefined);
});

test('裏側が結果を渡せない形なら、待機中のターンを閉じて undefined を返す', async () => {
  const { backend, closed, pool, start } = setup();
  backend.enqueue(...toolUseReply([{ id: 'toolu_example_1', name: 'Read' }]));
  await read(await start(request([question])));
  backend.refuseResume = true;
  assert.equal(await pool.resume(request([question, answer, result]), testOwner().keyName), undefined);
  assert.deepEqual(closed, ['unresumable']);
  assert.deepEqual([pool.active, pool.waiting, backend.aborts], [0, 0, 1]);
});

test('待機が上限の時間を過ぎたら閉じる', async () => {
  const { backend, clock, closed, pool, start } = setup();
  backend.enqueue(...toolUseReply([{ id: 'toolu_example_1', name: 'Read' }]));
  await read(await start(request([question])));
  clock.fireAll();
  await flush();
  assert.deepEqual(closed, ['timeout']);
  assert.deepEqual([pool.active, pool.waiting, backend.aborts], [0, 0, 1]);
  assert.equal(await pool.resume(request([question, answer, result]), testOwner().keyName), undefined);
});

test('枠が満杯なら、いちばん古い待機中のターンを閉じて空ける。待機中がなければ始めない', async () => {
  const { backend, closed, pool, start } = setup(2);
  backend.enqueue(...toolUseReply([{ id: 'toolu_old', name: 'Read' }]));
  backend.enqueue(...toolUseReply([{ id: 'toolu_new', name: 'Read' }]));
  await read(await start(request([{ role: 'user', content: '古い質問' }])));
  await read(await start(request([{ role: 'user', content: '新しい質問' }])));
  assert.deepEqual([pool.active, pool.waiting], [2, 2]);

  backend.enqueue({ kind: 'hang' });
  const third = await start(request([{ role: 'user', content: '3つ目' }]));
  assert.ok(third !== undefined);
  assert.deepEqual(closed, ['evicted']);
  assert.deepEqual([pool.active, pool.waiting], [2, 1]);
  // 閉じたのは古い方。新しい方は続けられる
  const newAnswer: BetaMessageParam = { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_new', name: 'Read', input: {} }] };
  const newResult: BetaMessageParam = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_new', content: 'r' }] };

  // 動いているターン2つで満杯なので、4つ目は始めない
  backend.enqueue({ kind: 'hang' });
  const resumedNew = await pool.resume(request([{ role: 'user', content: '新しい質問' }, newAnswer, newResult]), testOwner().keyName);
  assert.ok(resumedNew !== undefined);
  assert.equal(await start(request([{ role: 'user', content: '4つ目' }])), undefined);
  assert.equal(backend.requests.length, 3);

  await third.abort();
  await resumedNew.abort();
  assert.equal(pool.active, 0);
});

test('応答を読むのを途中でやめたら、ターンを閉じて枠を返す', async () => {
  const { backend, pool, start } = setup();
  backend.enqueue(...textReply('途中'), { kind: 'hang' });
  const turn = await start(request([question]));
  assert.ok(turn !== undefined);
  for await (const e of turn.response()) {
    if (e.type === 'message_start') break;
  }
  assert.deepEqual([pool.active, backend.aborts], [0, 1]);
});

test('裏側が始められなかったら、枠を返す', async () => {
  const { pool } = setup(1);
  await assert.rejects(pool.start(request([question]), 'k', async () => {
    throw new Error('example failure');
  }));
  assert.equal(pool.active, 0);
});
