// 設計書11章のテスト6：CLI に渡る環境変数に、API キーと接続先の指定が含まれない

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildEnv } from '../../../src/backends/claude-cli/env.ts';

const FORBIDDEN = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'];

// サーバーの環境に、渡してはいけないものや無関係なものが入っている状況を作る
const pollutedEnv = {
  HOME: '/home/example',
  PATH: '/usr/bin:/bin',
  LANG: 'ja_JP.UTF-8',
  ANTHROPIC_API_KEY: 'sk-ant-api-example',
  ANTHROPIC_AUTH_TOKEN: 'example-token',
  ANTHROPIC_BASE_URL: 'https://gateway.example.com',
  CLAUDE_CONFIG_DIR: '/tmp/example',
  SOME_SECRET: 'example',
};

test('login のときは、API キーと接続先の指定を渡さない', () => {
  const env = buildEnv({ kind: 'login' }, pollutedEnv);
  for (const name of FORBIDDEN) assert.equal(env[name], undefined, name);
});

test('login のときは、許可した名前しか渡さない', () => {
  const env = buildEnv({ kind: 'login' }, pollutedEnv);
  assert.deepEqual(Object.keys(env).sort(), ['DISABLE_AUTO_COMPACT', 'HOME', 'LANG', 'PATH']);
  assert.equal(env['DISABLE_AUTO_COMPACT'], '1');
});

test('mock のときは、サーバーの環境の値ではなく、模擬の API の接続先とダミーのキーを渡す', () => {
  const env = buildEnv({ kind: 'mock', baseUrl: 'http://127.0.0.1:9' }, pollutedEnv);
  assert.equal(env['ANTHROPIC_BASE_URL'], 'http://127.0.0.1:9');
  assert.notEqual(env['ANTHROPIC_API_KEY'], pollutedEnv.ANTHROPIC_API_KEY);
  assert.equal(env['ANTHROPIC_AUTH_TOKEN'], undefined);
});
