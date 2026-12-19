import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseConfig } from '../src/config.ts';

const example = await readFile(join(import.meta.dirname, '..', 'config.example.toml'), 'utf8');

const minimal = `
[listen]
direct_port = 8787
tunnel_port = 8788
[claude_cli]
workdir = "/tmp/example"
[[models]]
id = "claude-example"
backend = "claude-cli"
model = "claude-example"
`;

test('config.example.toml を読める', () => {
  const c = parseConfig(example);
  assert.deepEqual(c.listen, { directPort: 8787, tunnelPort: 8788 });
  assert.equal(c.claudeCli.workdir, join(homedir(), '.local/state/llm-gateway/cli-workdir'));
  assert.equal(c.models.length, 1);
});

test('省略した上限には初期値が入る', () => {
  const c = parseConfig(minimal);
  assert.deepEqual(c.limits, { maxTurns: 4, maxBodyBytes: 32 * 1024 * 1024, toolWaitMs: 60 * 60_000 });
  assert.deepEqual(c.auth, { maxFailures: 10, failureWindowMs: 10 * 60_000 });
});

test('誤った設定を拒否する', () => {
  const cases: Record<string, string> = {
    '同じポート': minimal.replace('tunnel_port = 8788', 'tunnel_port = 8787'),
    '知らない項目': minimal + '\nunknown = 1\n',
    'claude を含まないモデル名': minimal.replace('id = "claude-example"', 'id = "example"'),
    '知らない裏側': minimal.replace('backend = "claude-cli"', 'backend = "mock"'),
    'モデルがない': minimal.slice(0, minimal.indexOf('[[models]]')),
  };
  for (const [name, text] of Object.entries(cases)) assert.throws(() => parseConfig(text), name);
});
