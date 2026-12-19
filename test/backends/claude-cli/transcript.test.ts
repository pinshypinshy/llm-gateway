import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTranscript, normalizeHistory } from '../../../src/backends/claude-cli/transcript.ts';
import { BackendError } from '../../../src/core/errors.ts';

const invalid = (e: unknown) => e instanceof BackendError && e.kind === 'invalid_request';

test('cache_control を外す', () => {
  const out = normalizeHistory([
    { role: 'user', content: [{ type: 'text', text: 'a', cache_control: { type: 'ephemeral' } }] },
  ]);
  assert.deepEqual(out, [{ role: 'user', content: [{ type: 'text', text: 'a' }] }]);
});

test('途中の system メッセージを user のテキストにし、同じ役割が続いたらまとめる', () => {
  const out = normalizeHistory([
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: 'a1' },
    { role: 'assistant', content: [{ type: 'text', text: 'a1-cont' }] },
    { role: 'system', content: 'note' },
    { role: 'user', content: 'q2' },
  ]);
  assert.deepEqual(out, [
    { role: 'user', content: [{ type: 'text', text: 'q1' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'a1' }, { type: 'text', text: 'a1-cont' }] },
    { role: 'user', content: [{ type: 'text', text: 'note' }, { type: 'text', text: 'q2' }] },
  ]);
});

test('中身のない system メッセージは飛ばす', () => {
  const out = normalizeHistory([{ role: 'user', content: 'q' }, { role: 'system' }]);
  assert.deepEqual(out, [{ role: 'user', content: [{ type: 'text', text: 'q' }] }]);
});

test('思考ブロックは署名ごとそのまま残す', () => {
  const thinking = { type: 'thinking', thinking: 't', signature: 'sig-example' } as const;
  const out = normalizeHistory([
    { role: 'user', content: 'q' },
    { role: 'assistant', content: [thinking, { type: 'text', text: 'a' }] },
  ]);
  assert.deepEqual(out[1]?.content[0], thinking);
});

test('段階1では、ツールのブロックを含む履歴を拒否する', () => {
  assert.throws(
    () => normalizeHistory([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'x', input: {} }] },
    ]),
    invalid,
  );
});

test('clear_at の付いた system メッセージを拒否する', () => {
  assert.throws(() => normalizeHistory([{ role: 'system', content: 'x', clear_at: 'next_user_message' }]), invalid);
});

test('記録は親子の順につながり、セッション ID と作業フォルダが入る', () => {
  const entries = buildTranscript(
    normalizeHistory([{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }]),
    { sessionId: 'session-example', cwd: '/tmp/example', model: 'claude-mock-1' },
  );
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.['parentUuid'], null);
  assert.equal(entries[1]?.['parentUuid'], entries[0]?.uuid);
  assert.deepEqual(entries.map((e) => e.type), ['user', 'assistant']);
  for (const e of entries) {
    assert.equal(e['sessionId'], 'session-example');
    assert.equal(e['cwd'], '/tmp/example');
  }
});
