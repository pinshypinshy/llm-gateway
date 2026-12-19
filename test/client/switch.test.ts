// client/llm-gateway（クライアントの切り替えのコマンド）のテスト。一時的な HOME で動かす。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { promisify } from 'node:util';

const script = join(import.meta.dirname, '../../client/llm-gateway');
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'llm-gateway-client-test-'));
  await mkdir(join(home, '.claude'));
  await mkdir(join(home, '.config/llm-gateway'), { recursive: true });
  await writeFile(join(home, '.config/llm-gateway/example.key'), 'lgw_example\n');
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function cli(...args: string[]): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout } = await promisify(execFile)('osascript', ['-l', 'JavaScript', script, ...args], { env: { HOME: home, PATH: '/usr/bin:/bin' } });
    return { ok: true, out: stdout };
  } catch (e) {
    return { ok: false, out: String((e as { stderr?: unknown }).stderr) };
  }
}
const settingsPath = () => join(home, '.claude/settings.json');
const settings = async (): Promise<Record<string, unknown>> => JSON.parse(await readFile(settingsPath(), 'utf8'));

test('on で経由の項目を足し、off で元の設定に戻す。ほかの設定には触れない', async () => {
  const original = {
    model: 'opus',
    env: { OTHER: 'x', CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '0' },
    permissions: { allow: ['Bash(ls:*)'], deny: ['Read(./secret)'] },
  };
  await writeFile(settingsPath(), JSON.stringify(original));

  assert.equal((await cli('on', 'https://llm.example.com/')).ok, true);
  const on = await settings();
  assert.deepEqual(on['env'], {
    OTHER: 'x',
    ANTHROPIC_BASE_URL: 'https://llm.example.com',
    CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
  });
  assert.equal(on['apiKeyHelper'], `cat '${join(home, '.config/llm-gateway/example.key')}'`);
  assert.deepEqual(on['permissions'], { allow: ['Bash(ls:*)'], deny: ['Read(./secret)', 'WebSearch'] });
  assert.equal(on['model'], 'opus');
  assert.match((await cli('status')).out, /^on: going through https:\/\/llm\.example\.com/);

  // 2回目の on は、URL を覚えているので省略でき、off で戻す先も最初の状態のまま
  assert.equal((await cli('on')).ok, true);
  assert.equal((await cli('off')).ok, true);
  assert.deepEqual(await settings(), original);
  assert.match((await cli('status')).out, /^off/);
  assert.match((await cli('off')).out, /already/);
});

test('もともと無い項目は off で消し、空になった入れ物も消す。もともと禁止していた WebSearch は残す', async () => {
  await writeFile(settingsPath(), JSON.stringify({ theme: 'dark' }));
  await cli('on', 'https://llm.example.com');
  await cli('off');
  assert.deepEqual(await settings(), { theme: 'dark' });

  await writeFile(settingsPath(), JSON.stringify({ permissions: { deny: ['WebSearch'] } }));
  await cli('on', 'https://llm.example.com');
  await cli('off');
  assert.deepEqual(await settings(), { permissions: { deny: ['WebSearch'] } });
});

test('settings.json がなくても on と off ができる', async () => {
  await cli('on', 'https://llm.example.com');
  assert.equal((await settings())['apiKeyHelper'] !== undefined, true);
  await cli('off');
  assert.deepEqual(await settings(), {});
});

test('URL を知らない、キーのファイルが1つでない、settings.json が壊れているときは、何も書き換えない', async () => {
  assert.equal((await cli('on')).ok, false);
  await writeFile(join(home, '.config/llm-gateway/second.key'), 'lgw_other\n');
  const twoKeys = await cli('on', 'https://llm.example.com');
  assert.equal(twoKeys.ok, false);
  assert.match(twoKeys.out, /exactly one \.key/);
  await rm(join(home, '.config/llm-gateway/second.key'));

  await writeFile(settingsPath(), '{ broken');
  assert.equal((await cli('on', 'https://llm.example.com')).ok, false);
  assert.equal(await readFile(settingsPath(), 'utf8'), '{ broken');
  assert.equal((await cli('on', 'not a url')).ok, false);
});

test('知らないサブコマンドには、osascript のエラーの形ではなく、使い方だけを標準エラー出力に書いて終了コード 1 で終わる', async () => {
  const typo = await cli('satus');
  assert.equal(typo.ok, false);
  assert.equal(typo.out, 'llm-gateway: usage: llm-gateway on [URL] | off | status\n');
});
