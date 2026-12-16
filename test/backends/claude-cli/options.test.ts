import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildOptions, toSdkThinking } from '../../../src/backends/claude-cli/options.ts';
import { BackendError } from '../../../src/core/errors.ts';
import type { ChatRequest } from '../../../src/core/types.ts';

const base: ChatRequest = {
  model: 'claude-mock-1',
  system: [{ type: 'text', text: 'example' }],
  messages: [{ role: 'user', content: 'hello' }],
  webSearch: false,
};
const ctx = { upstream: { kind: 'login' } as const, cwd: '/tmp/example', abortController: new AbortController() };

test('thinking を SDK の形に変える', () => {
  assert.deepEqual(toSdkThinking({ type: 'enabled', budget_tokens: 2048 }), { type: 'enabled', budgetTokens: 2048 });
  assert.deepEqual(toSdkThinking({ type: 'adaptive', display: 'omitted' }), { type: 'adaptive', display: 'omitted' });
  assert.deepEqual(toSdkThinking({ type: 'disabled' }), { type: 'disabled' });
});

test('SDK に対応する形がない thinking は invalid_request にする', () => {
  const invalid = (e: unknown) => e instanceof BackendError && e.kind === 'invalid_request';
  assert.throws(() => toSdkThinking({ type: 'between_tools' }), invalid);
  assert.throws(() => toSdkThinking({ type: 'adaptive', display: 'updates' }), invalid);
});

test('サーバー側で実行できるツールは、許可したときの WebSearch だけ', () => {
  const off = buildOptions(base, ctx);
  assert.deepEqual(off.tools, []);
  assert.deepEqual(off.allowedTools, []);
  assert.equal(off.mcpServers, undefined);
  assert.equal(off.strictMcpConfig, true);
  assert.deepEqual(off.settingSources, []);
  assert.deepEqual(off.skills, []);

  const on = buildOptions({ ...base, webSearch: true }, ctx);
  assert.deepEqual(on.tools, ['WebSearch']);
  assert.deepEqual(on.allowedTools, ['WebSearch']);
});
