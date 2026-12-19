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
[usage]
weekly_reset = "wed 09:00"
utc_offset = "+09:00"
[[models]]
id = "claude-example"
backend = "claude-cli"
model = "claude-example"
[models.price]
input = 1
cache_write_5m = 1.25
cache_write_1h = 2
cache_read = 0.1
output = 5
`;

test('config.example.toml を読める', () => {
  const c = parseConfig(example);
  assert.deepEqual(c.listen, { directPort: 8787, tunnelPort: 8788 });
  assert.equal(c.claudeCli.workdir, join(homedir(), '.local/state/llm-gateway/cli-workdir'));
  assert.equal(c.models.length, 1);
  assert.deepEqual(c.models[0]?.pricing.base, { input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.1, output: 10 });
  assert.equal(c.usage.file, join(homedir(), '.local/state/llm-gateway/usage.json'));
  assert.deepEqual(c.usage.weeklyReset, { weekday: 3, minuteOfDay: 9 * 60, utcOffsetMinutes: 540 });
});

test('入力が長い呼び出しの料金を書ける', () => {
  const c = parseConfig(minimal + `[models.long_context]
threshold_tokens = 100000
[models.long_context.price]
input = 5
cache_write_5m = 6.25
cache_write_1h = 10
cache_read = 0.5
output = 25
`);
  assert.deepEqual(c.models[0]?.pricing.longContext, {
    thresholdTokens: 100000,
    price: { input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25 },
  });
});

test('セットアップ用スクリプトに埋め込む URL は省略でき、書けば読める', () => {
  assert.deepEqual(parseConfig(minimal).client, {});
  assert.deepEqual(parseConfig(minimal + '[client]\npublic_url = "https://llm.example.com:8443"\n').client, { publicUrl: 'https://llm.example.com:8443' });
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
    '料金表がない': minimal.slice(0, minimal.indexOf('[models.price]')),
    '使用量の設定がない': minimal.replace(/\[usage\][^[]*/, ''),
    '週の区切りの書き方が違う': minimal.replace('weekly_reset = "wed 09:00"', 'weekly_reset = "Wednesday 9:00"'),
    '時差の書き方が違う': minimal.replace('utc_offset = "+09:00"', 'utc_offset = "JST"'),
    '配る URL が http': minimal + '[client]\npublic_url = "http://llm.example.com"\n',
    '配る URL にパスがある': minimal + '[client]\npublic_url = "https://llm.example.com/x"\n',
    '配る URL に引用符': minimal + `[client]\npublic_url = "https://llm.example.com'"\n`,
  };
  for (const [name, text] of Object.entries(cases)) assert.throws(() => parseConfig(text), name);
});
