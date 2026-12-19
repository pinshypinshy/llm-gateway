import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTranscript, normalizeHistory, toolUseNames, withModelToolNames } from '../../../src/backends/claude-cli/transcript.ts';
import { ToolNames } from '../../../src/backends/claude-cli/window-tools.ts';
import { BackendError } from '../../../src/core/errors.ts';

const invalid = (e: unknown) => e instanceof BackendError && e.kind === 'invalid_request';

test('cache_control を外す', () => {
  const out = normalizeHistory([
    { role: 'user', content: [{ type: 'text', text: 'a', cache_control: { type: 'ephemeral' } }] },
  ]);
  assert.deepEqual(out, [{ role: 'user', content: [{ type: 'text', text: 'a' }] }]);
});

test('途中の system メッセージは system のまま残し、user と assistant は同じ役割が続いたらまとめる', () => {
  const out = normalizeHistory([
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: 'a1' },
    { role: 'assistant', content: [{ type: 'text', text: 'a1-cont' }] },
    { role: 'system', content: [{ type: 'text', text: 'note1' }, { type: 'text', text: 'note2', cache_control: { type: 'ephemeral' } }] },
    { role: 'user', content: 'q2' },
  ]);
  assert.deepEqual(out, [
    { role: 'user', content: [{ type: 'text', text: 'q1' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'a1' }, { type: 'text', text: 'a1-cont' }] },
    { role: 'system', content: [{ type: 'text', text: 'note1\n\nnote2' }] },
    { role: 'user', content: [{ type: 'text', text: 'q2' }] },
  ]);
  assert.throws(
    () => normalizeHistory([{ role: 'system', content: [{ type: 'tool_removal', tool_name: 'Read' }] } as never]),
    invalid,
  );
});

test('system メッセージは、rendered を持つ attachment として記録に書く', () => {
  const [entry] = buildTranscript([{ role: 'system', content: [{ type: 'text', text: 'note' }] }], {
    sessionId: '00000000-0000-4000-8000-000000000000',
    cwd: '/example',
    model: 'claude-example',
  });
  assert.equal(entry?.type, 'attachment');
  assert.deepEqual(entry?.['rendered'], [{ content: 'note' }]);
  assert.equal(entry?.['renderedRole'], 'system');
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

test('ツールの呼び出しと結果を履歴に入れ、結果の中の cache_control も外す', () => {
  const out = normalizeHistory([
    { role: 'user', content: 'q' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { path: '/example' } }] },
    {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'toolu_1',
        content: [{ type: 'text', text: 'r', cache_control: { type: 'ephemeral' } }],
        cache_control: { type: 'ephemeral' },
      }],
    },
  ]);
  assert.deepEqual(out[2]?.content, [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'r' }] }]);
  assert.deepEqual(toolUseNames(out), ['Read']);
});

test('履歴の tool_use の名前を、窓口ツールの名前にする', () => {
  const history = normalizeHistory([
    { role: 'user', content: 'q' },
    { role: 'assistant', content: [{ type: 'text', text: 'a' }, { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] },
  ]);
  const out = withModelToolNames(history, new ToolNames(['Read']));
  assert.deepEqual(out[1]?.content[1], { type: 'tool_use', id: 'toolu_1', name: 'mcp__client__Read', input: {} });
  assert.deepEqual(out[1]?.content[0], { type: 'text', text: 'a' });
});

test('Anthropic 側で動くツールのブロックを含む履歴を拒否する', () => {
  assert.throws(
    () => normalizeHistory([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: [{ type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} }] },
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
