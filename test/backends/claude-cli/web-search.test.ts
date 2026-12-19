// Web 検索（設計書7章）。本物の claude CLI を、模擬の API につないで動かす。
// 検索の中のやり取り（Anthropic 側で動く web_search のツールを使うリクエスト）も、模擬の API に届く。

import { listSessions } from '@anthropic-ai/claude-agent-sdk';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ClaudeCliBackend } from '../../../src/backends/claude-cli/backend.ts';
import type { StreamEvent } from '../../../src/core/types.ts';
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

test('検索をはさんだ応答が、1つの応答として届く', { timeout: 60_000 }, async () => {
  mock.enqueue(
    { blocks: [{ type: 'text', text: '検索します。' }, { type: 'tool_use', id: 'toolu_mock_1', name: 'WebSearch', input: { query: '例の検索語' } }] },
    // 検索の中のやり取りへの応答
    { text: '例の検索結果' },
    { text: '検索結果によると、答えはこれです。' },
  );
  const turn = await backend.startTurn(
    { model: MOCK_MODEL, system: [], messages: [{ role: 'user', content: '調べてください' }], tools: [], webSearch: true },
    testOwner(),
  );
  const events: StreamEvent[] = [];
  for await (const e of turn.events) events.push(e);

  assert.equal(events.filter((e) => e.type === 'message_start').length, 1);
  assert.equal(events.filter((e) => e.type === 'message_stop').length, 1);
  assert.equal(events.at(-1)?.type, 'message_stop');
  assert.ok(!events.some((e) => e.type === 'content_block_start' && e.content_block.type === 'tool_use'));
  const starts = events.flatMap((e) => (e.type === 'content_block_start' ? [e.index] : []));
  assert.deepEqual(starts, [0, 1]);
  const text = events
    .map((e) => (e.type === 'content_block_delta' && e.delta.type === 'text_delta' ? e.delta.text : ''))
    .join('');
  assert.equal(text, '検索します。検索結果によると、答えはこれです。');

  // 検索の中のやり取りは、Anthropic 側で動く web_search のツールを使う、別のリクエストになる
  const inner = mock.messageRequests[1]?.body as { tools?: { type?: string }[] };
  assert.ok(inner.tools?.some((t) => t.type?.startsWith('web_search_')));
  assert.deepEqual(await listSessions({ dir: workdir.cwd }), []);
});

// 設計書11章のテスト7（Web 検索を許可したとき）
test('API に送られるツールの一覧に、WebSearch と、中身のない置き場所のほかに、実行できるツールが含まれない', () => {
  const outer = mock.messageRequests.filter((r) => !JSON.stringify((r.body as { tools?: unknown }).tools ?? []).includes('web_search_'));
  assert.ok(outer.length > 0);
  for (const r of outer) {
    const names = ((r.body as { tools?: { name: string }[] }).tools ?? []).map((t) => t.name).sort();
    // DeferredToolPlaceholder は「呼んではいけない」と説明された、CLI に実体のないツール（設計書12章）
    assert.deepEqual(names, ['DeferredToolPlaceholder', 'WebSearch']);
  }
});
