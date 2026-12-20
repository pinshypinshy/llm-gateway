// クライアントのセットアップ用スクリプト（client/install.sh・install.ps1）と、それを配る経路のテスト（設計書10章「クライアントのセットアップ」）。
// Mac 用は、疑似端末（script コマンド）の中で実際に動かし、テスト用に立てたサーバーと話させる。
// Windows 用は Windows でしか動かないので、ここでは PowerShell 7 で構文と決まりごとを確かめ、動作は実際の Windows で確かめる。
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { promisify } from 'node:util';
import { CLIENT_DIR, loadClientFiles, type ClientFile } from '../../src/http/client-files.ts';
import { startTestApp, testKeys, type TestApp } from '../helpers/app.ts';

const noBackend = {
  async *stream(): AsyncIterable<never> {
    throw new Error('not used');
  },
};

let app: TestApp;
let files: Map<string, ClientFile>;
let keys: ReturnType<typeof testKeys>;
let home: string;

beforeEach(async () => {
  keys = testKeys();
  files = new Map();
  app = await startTestApp({ backend: noBackend as never, keys: keys.records, clientFiles: files });
  // 配る中身に、立てたサーバーの URL を埋め込む（本番では設定の public_url）
  for (const [path, file] of await loadClientFiles(CLIENT_DIR, app.directUrl)) files.set(path, file);
  home = await mkdtemp(join(tmpdir(), 'lgw-install-'));
});
afterEach(async () => {
  await app.close();
  await rm(home, { recursive: true, force: true });
});

test('配るファイルはキーなしで取れ、セットアップ用には URL が埋め込まれている', async () => {
  const res = await fetch(`${app.directUrl}/install`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /^text\/plain/);
  const text = await res.text();
  assert.ok(text.includes(`URL='${app.directUrl}'`));
  assert.ok(!text.includes('__LLM_GATEWAY_URL__'));
  assert.ok((await (await fetch(`${app.directUrl}/install.ps1`)).text()).includes(`$Url = '${app.directUrl}'`));
  assert.equal((await fetch(`${app.directUrl}/client/llm-gateway`)).status, 200);
  assert.equal((await fetch(`${app.directUrl}/client/llm-gateway.ps1`)).status, 200);
  const page = await fetch(`${app.directUrl}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /^text\/html/);
  assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  const html = await page.text();
  assert.ok(html.includes(`curl -fsSL ${app.directUrl}/install | sh`));
  assert.ok(html.includes(`irm ${app.directUrl}/install.ps1 | iex`));
  assert.ok(!html.includes('__LLM_GATEWAY_URL__'));
  // デスクトップアプリに入れる接続先も、埋め込んだ URL になっている
  assert.ok(html.includes(`<code>${app.directUrl}</code>`));
  // 配るのは決まったパスだけ
  assert.equal((await fetch(`${app.directUrl}/client/install.sh`)).status, 401);
});

test('public_url を設定していなければ、配らない', async () => {
  const bare = await startTestApp({ backend: noBackend as never, keys: keys.records });
  try {
    assert.equal((await fetch(`${bare.directUrl}/install`)).status, 401);
  } finally {
    await bare.close();
  }
});

/** 疑似端末の中で install.sh を動かす。lines は、キーを聞かれるたびに打ち込む行 */
async function runInstall(lines: readonly string[]): Promise<{ ok: boolean; out: string }> {
  const script = join(home, 'install.sh');
  await writeFile(script, await (await fetch(`${app.directUrl}/install`)).text());
  // claude は入っている扱いにする（本物のインストーラは呼ばない）
  const fakeBin = join(home, 'fake-bin');
  await mkdir(fakeBin, { recursive: true });
  await writeFile(join(fakeBin, 'claude'), '#!/bin/sh\nexit 0\n');
  await chmod(join(fakeBin, 'claude'), 0o755);
  const helper = join(import.meta.dirname, '../helpers/pty-run.py');
  return new Promise((resolve) => {
    execFile('python3', [helper, 'Key for llm-gateway', JSON.stringify(lines), '/bin/sh', script], {
      env: { HOME: home, SHELL: '/bin/zsh', PATH: `${fakeBin}:/usr/bin:/bin` },
    }, (error, stdout) => resolve({ ok: error === null, out: stdout }));
  });
}

test('Mac：キーを聞いて確かめ、保存し、切り替えのコマンドを置いて経由にする。もう一度動かしても壊れない', async () => {
  const conf = join(home, '.config/llm-gateway');
  await mkdir(conf, { recursive: true });
  await writeFile(join(conf, 'old.key'), 'lgw-old\n');

  // 形の違う入力と、サーバーが断るキーのあとで、正しいキーを入れる
  const first = await runInstall(['not-a-key', 'lgw-wrong', keys.plainKey]);
  assert.equal(first.ok, true, first.out);
  assert.match(first.out, /does not look like a key/);
  assert.match(first.out, /did not accept this key/);
  assert.match(first.out, /The key works/);
  // 打ち込んだキーは画面に出ない
  assert.ok(!first.out.includes(keys.plainKey));

  assert.equal(await readFile(join(conf, 'gateway.key'), 'utf8'), `${keys.plainKey}\n`);
  assert.equal((await stat(join(conf, 'gateway.key'))).mode & 0o777, 0o600);
  assert.equal((await stat(conf)).mode & 0o777, 0o700);
  assert.ok((await readdir(conf)).some((n) => n.startsWith('old.key.bak-')));
  assert.equal((await stat(join(home, '.local/bin/llm-gateway'))).mode & 0o111, 0o111);
  assert.match(await readFile(join(home, '.zshrc'), 'utf8'), /export PATH="\$HOME\/\.local\/bin:\$PATH"/);

  const settings = JSON.parse(await readFile(join(home, '.claude/settings.json'), 'utf8')) as { env: Record<string, string>; apiKeyHelper: string };
  assert.equal(settings.env['ANTHROPIC_BASE_URL'], app.directUrl);
  assert.equal(settings.apiKeyHelper, `cat '${join(conf, 'gateway.key')}'`);

  // 2回目：PATH の行を重ねて足さず、off で最初の状態（設定なし）に戻る
  const second = await runInstall([keys.plainKey]);
  assert.equal(second.ok, true, second.out);
  assert.equal((await readFile(join(home, '.zshrc'), 'utf8')).match(/\.local\/bin/g)?.length, 1);
  await promisify(execFile)('osascript', ['-l', 'JavaScript', join(home, '.local/bin/llm-gateway'), 'off'], { env: { HOME: home } });
  assert.deepEqual(JSON.parse(await readFile(join(home, '.claude/settings.json'), 'utf8')), {});
});

test('Mac：キーを入れなければ、何も書かずに終わる', async () => {
  const r = await runInstall(['']);
  assert.equal(r.ok, false);
  assert.match(r.out, /no key was entered/);
  await assert.rejects(stat(join(home, '.claude/settings.json')));
});

test('install.sh は sh の構文として正しい', () => {
  execFileSync('/bin/sh', ['-n', join(CLIENT_DIR, 'install.sh')]);
});

const pwsh = join(homedir(), '.local/bin/pwsh');
const hasPwsh = (() => {
  try {
    execFileSync(pwsh, ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

test('Windows 用のファイルは ASCII だけで書く（5.1 は BOM のない .ps1 をシステムの文字コードで読む）', async () => {
  for (const name of ['install.ps1', 'llm-gateway.ps1']) {
    const bytes = await readFile(join(CLIENT_DIR, name));
    assert.ok(bytes.every((b) => b < 0x80), `${name} に ASCII でない文字がある`);
  }
});

test('Windows 用のファイルは PowerShell の構文として正しく、install.ps1 は exit を使わない（iex で動くので、利用者の窓を閉じてしまう）', { skip: hasPwsh ? false : 'pwsh が見つからない' }, () => {
  for (const name of ['install.ps1', 'llm-gateway.ps1']) {
    const out = execFileSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', `
      $errors = $null; $tokens = $null
      $ast = [System.Management.Automation.Language.Parser]::ParseFile('${join(CLIENT_DIR, name)}', [ref]$tokens, [ref]$errors)
      $exits = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.ExitStatementAst] }, $true).Count
      "$($errors.Count) $exits"`]).toString().trim();
    const [errors, exits] = out.split(' ');
    assert.equal(errors, '0', `${name} に構文の誤りがある`);
    if (name === 'install.ps1') assert.equal(exits, '0');
  }
});
