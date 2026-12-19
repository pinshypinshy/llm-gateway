// 6章の控え（単体のテスト）。記録は CLI が書く形を真似た、架空のもの。

import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeHistory } from '../../../src/backends/claude-cli/transcript.ts';
import { extractConversation, TranscriptCache } from '../../../src/backends/claude-cli/transcript-cache.ts';

const ctx = (sessionId: string) => ({ sessionId, cwd: '/tmp/example', model: 'claude-mock-1' });

/** CLI が書いたような記録：会話のメッセージの間に、書き添えの記録がはさまる */
function cliEntries(sessionId: string, turns: [string, string][]): SessionStoreEntry[] {
  const out: SessionStoreEntry[] = [{ type: 'custom-title', customTitle: 'llm-gateway', sessionId }];
  let parent: string | null = null;
  let n = 0;
  const push = (e: { type: string } & Record<string, unknown>): void => {
    const uuid = `${sessionId}-${n++}`;
    out.push({ ...e, uuid, parentUuid: parent, sessionId, isSidechain: false } as SessionStoreEntry);
    parent = uuid;
  };
  for (const [q, a] of turns) {
    push({ type: 'user', message: { role: 'user', content: q } });
    push({ type: 'attachment', attachment: { type: 'date', text: '書き添え' } });
    push({ type: 'assistant', message: { id: `msg-${q}`, role: 'assistant', content: [{ type: 'text', text: a, citations: null }] } });
  }
  out.push({ type: 'cost-state', sessionId });
  return out;
}

const history = (...texts: string[]) =>
  normalizeHistory(texts.map((t, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: t }) as const));

test('記録から、書き添えを除いた会話のメッセージを取り出す', () => {
  const { conversation, ends } = extractConversation(cliEntries('s', [['q1', 'a1'], ['q2', 'a2']]));
  assert.equal(conversation.length, 4);
  assert.deepEqual(ends, [1, 3, 4, 6]);
});

test('控えがなければ、全部を組み立てる', () => {
  const cache = new TranscriptCache();
  const r = cache.prepare(history('q1', 'a1'), ctx('new'));
  assert.equal(r.reusedMessages, 0);
  assert.equal(r.entries.length, 2);
});

test('続きの質問では、控えを書き添えごと使い、セッション ID をこのターンのものに書き換える', () => {
  const cache = new TranscriptCache();
  cache.remember([], cliEntries('old', [['q1', 'a1']]));
  const r = cache.prepare(history('q1', 'a1'), ctx('new'));
  assert.equal(r.reusedMessages, 2);
  assert.ok(r.entries.some((e) => e.type === 'attachment'), '書き添えも使う');
  for (const e of r.entries) if ('sessionId' in e) assert.equal(e['sessionId'], 'new');
});

// 設計書11章のテスト8
test('途中から一致しない履歴では、一致したところまでしか控えを使わず、古い内容が混ざらない', () => {
  const cache = new TranscriptCache();
  cache.remember([], cliEntries('old', [['q1', 'a1'], ['q2', 'a2']]));

  // 2つ目の質問を書き直した（巻き戻し）
  const r = cache.prepare(history('q1', 'a1', 'q2-edited', 'a2-new'), ctx('new'));
  assert.equal(r.reusedMessages, 2);
  const text = JSON.stringify(r.entries);
  assert.ok(!text.includes('"q2"') && !text.includes('"a2"'), '取り消した内容が混ざらない');
  assert.ok(text.includes('q2-edited') && text.includes('a2-new'));
  // 組み立てた部分は、控えの最後の記録につながる
  const lastReused = r.entries[r.reusedMessages === 2 ? 3 : 0];
  const firstRebuilt = r.entries.find((e) => JSON.stringify(e).includes('q2-edited'));
  assert.equal(firstRebuilt?.['parentUuid'], lastReused?.uuid);

  // 要約されて、最初から違う履歴
  const summarized = cache.prepare(history('要約', 'a-new'), ctx('new2'));
  assert.equal(summarized.reusedMessages, 0);
  assert.ok(!JSON.stringify(summarized.entries).includes('q1'));
});

test('1時間たった控えは使わない', () => {
  let now = 0;
  const cache = new TranscriptCache({ now: () => now });
  cache.remember([], cliEntries('old', [['q1', 'a1']]));
  now = 60 * 60 * 1000 + 1;
  assert.equal(cache.prepare(history('q1', 'a1'), ctx('new')).reusedMessages, 0);
  assert.equal(cache.size, 0);
});

test('控えの数には上限があり、前の控えを含む新しい控えができたら、前のものは消す', () => {
  const cache = new TranscriptCache({ maxCopies: 2 });
  cache.remember([], cliEntries('a', [['a1', 'x']]));
  cache.remember([], cliEntries('b', [['b1', 'x']]));
  cache.remember([], cliEntries('c', [['c1', 'x']]));
  assert.equal(cache.size, 2);
  assert.equal(cache.prepare(history('a1', 'x'), ctx('n')).reusedMessages, 0);

  cache.remember([], cliEntries('c2', [['c1', 'x'], ['c2', 'y']]));
  assert.equal(cache.size, 2);
});
