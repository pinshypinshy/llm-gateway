import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildOptions, toSdkThinking } from '../../../src/backends/claude-cli/options.ts';
import { BackendError } from '../../../src/core/errors.ts';
import type { ChatRequest } from '../../../src/core/types.ts';
import { windowServer } from '../../../src/backends/claude-cli/window-tools.ts';

const base: ChatRequest = {
  model: 'claude-mock-1',
  system: [{ type: 'text', text: 'example' }],
  messages: [{ role: 'user', content: 'hello' }],
  tools: [],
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

test('クライアントのツールは、窓口ツールの MCP サーバーとしてだけ渡し、CLI のツールは増やさない', () => {
  const tools = [{ name: 'Read', inputSchema: { type: 'object' } }];
  const window = windowServer(tools, async () => ({ content: [] }));
  const opts = buildOptions({ ...base, tools }, { ...ctx, window });
  assert.deepEqual(opts.tools, []);
  assert.deepEqual(opts.allowedTools, ['mcp__client__*']);
  assert.deepEqual(Object.keys(opts.mcpServers ?? {}), ['client']);
  assert.equal(opts.strictMcpConfig, true);
});

test('窓口ツールの名前が128文字を超えるツールは拒否する（CLI が何も言わずに外すため）', async () => {
  const { checkToolNames } = await import('../../../src/backends/claude-cli/window-tools.ts');
  const invalid = (e: unknown) => e instanceof BackendError && e.kind === 'invalid_request';
  assert.doesNotThrow(() => checkToolNames([{ name: 'x'.repeat(115), inputSchema: { type: 'object' } }]));
  assert.throws(() => checkToolNames([{ name: 'x'.repeat(116), inputSchema: { type: 'object' } }]), invalid);
});
