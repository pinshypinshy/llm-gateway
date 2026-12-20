// クライアントのセットアップ用スクリプト（client/install.sh・install.ps1）と、それを配る経路のテスト（設計書10章「クライアントのセットアップ」）。
// Mac 用は、疑似端末（script コマンド）の中で実際に動かし、テスト用に立てたサーバーと話させる。
// Windows 用は Windows でしか動かないので、ここでは PowerShell 7 で構文と決まりごとを確かめ、動作は実際の Windows で確かめる。
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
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

/**
 * 疑似端末の中で install.sh を動かす。lines は、問い（キー、つなぐかの y/n）が出るたびに、出た順に打ち込む行。
 * downloads を渡さなければ、claude は入っている扱いにする（ダウンロードしない）。
 * 渡せば、claude がない状態で、その URL から Claude Code を入れさせる
 */
async function runInstall(lines: readonly string[], downloads?: string): Promise<{ ok: boolean; out: string }> {
  const script = join(home, 'install.sh');
  await writeFile(script, await (await fetch(`${app.directUrl}/install`)).text());
  const fakeBin = join(home, 'fake-bin');
  await mkdir(fakeBin, { recursive: true });
  if (downloads === undefined) {
    await writeFile(join(fakeBin, 'claude'), '#!/bin/sh\nexit 0\n');
    await chmod(join(fakeBin, 'claude'), 0o755);
  }
  const helper = join(import.meta.dirname, '../helpers/pty-run.py');
  return new Promise((resolve) => {
    execFile('python3', [helper, 'Key for llm-gateway|\\(y/n\\)', JSON.stringify(lines), '/bin/sh', script], {
      env: {
        HOME: home, SHELL: '/bin/zsh', PATH: `${fakeBin}:/usr/bin:/bin:/usr/sbin`,
        ...(downloads === undefined ? {} : { LLM_GATEWAY_CLAUDE_DOWNLOADS: downloads }),
      },
    }, (error, stdout) => resolve({ ok: error === null, out: stdout }));
  });
}

/**
 * Claude Code の配布元の代わり。最新版の番号、チェックサムの一覧、本体（install で ~/.local/bin/claude に自分を写すだけのスクリプト）を返す。
 * IPv4 でだけ待つので、IPv6 での試しは失敗し、IPv4 が選ばれる
 */
async function startReleases(options: { badChecksum?: boolean } = {}): Promise<{ url: string; server: Server }> {
  const binary = '#!/bin/sh\n[ "$1" = install ] && mkdir -p "$HOME/.local/bin" && cp "$0" "$HOME/.local/bin/claude"\n';
  const sum = createHash('sha256').update(options.badChecksum ? 'other' : binary).digest('hex');
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const server = createServer((req, res) => {
    if (req.url === '/latest') return void res.end('9.9.9\n');
    if (req.url === '/9.9.9/manifest.json') {
      const entry = { checksum: sum, size: binary.length };
      return void res.end(JSON.stringify({ version: '9.9.9', platforms: { [`darwin-${arch}`]: entry, 'win32-x64': entry } }));
    }
    if (req.url === `/9.9.9/darwin-${arch}/claude` || req.url === '/9.9.9/win32-x64/claude.exe') return void res.end(binary);
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  // 名前で呼ぶ。IPv6 では ::1 を探して断られ、IPv4 の 127.0.0.1 だけがつながる
  return { url: `http://localhost:${port}`, server };
}

test('Mac：Claude Code がなければ、速い方の経路でダウンロードし、確かめてから入れる', async () => {
  const releases = await startReleases();
  try {
    const r = await runInstall([keys.plainKey, 'y'], releases.url);
    assert.equal(r.ok, true, r.out);
    assert.match(r.out, /\[1\/4\] Claude Code/);
    assert.match(r.out, /Using IPv4/);
    assert.match(r.out, /Downloading Claude Code 9\.9\.9/);
    assert.match(r.out, /Installed\./);
    assert.equal((await stat(join(home, '.local/bin/claude'))).mode & 0o111, 0o111);
    // ダウンロードしたファイルは消す
    assert.deepEqual(await readdir(join(home, '.claude/downloads')), []);
  } finally {
    releases.server.close();
  }
});

test('Mac：チェックサムが合わなければ、何も入れずに止まる', async () => {
  const releases = await startReleases({ badChecksum: true });
  try {
    const r = await runInstall([keys.plainKey], releases.url);
    assert.equal(r.ok, false);
    assert.match(r.out, /checksum mismatch/);
    await assert.rejects(stat(join(home, '.local/bin/claude')));
    await assert.rejects(stat(join(home, '.claude/settings.json')));
  } finally {
    releases.server.close();
  }
});

test('Mac：キーを聞いて確かめ、保存し、切り替えのコマンドを置いて経由にする。もう一度動かしても壊れない', async () => {
  const conf = join(home, '.config/llm-gateway');
  await mkdir(conf, { recursive: true });
  await writeFile(join(conf, 'old.key'), 'lgw-old\n');

  // 形の違う入力と、サーバーが断るキーのあとで、正しいキーを入れる
  // つなぐかは、y か n を入れるまで聞き直す
  const first = await runInstall(['not-a-key', 'lgw-wrong', keys.plainKey, '', 'maybe', 'y']);
  assert.equal(first.ok, true, first.out);
  assert.equal(first.out.match(/Type y or n/g)?.length, 2);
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
  // 2回目は n：つないだまま変えない
  const second = await runInstall([keys.plainKey, 'n']);
  assert.equal(second.ok, true, second.out);
  assert.match(second.out, /Nothing was switched: Claude Code still goes through llm-gateway/);
  assert.equal(JSON.parse(await readFile(join(home, '.claude/settings.json'), 'utf8')).env['ANTHROPIC_BASE_URL'], app.directUrl);
  assert.equal((await readFile(join(home, '.zshrc'), 'utf8')).match(/\.local\/bin/g)?.length, 1);
  await promisify(execFile)('osascript', ['-l', 'JavaScript', join(home, '.local/bin/llm-gateway'), 'off'], { env: { HOME: home } });
  assert.deepEqual(JSON.parse(await readFile(join(home, '.claude/settings.json'), 'utf8')), {});
});

test('Mac：つながないと答えたら、設定は変えずに、あとで llm-gateway on だけでつなげるようにしておく', async () => {
  const r = await runInstall([keys.plainKey, 'n']);
  assert.equal(r.ok, true, r.out);
  assert.match(r.out, /keeps using your own Claude subscription/);
  await assert.rejects(stat(join(home, '.claude/settings.json')));
  assert.equal(await readFile(join(home, '.config/llm-gateway/gateway.key'), 'utf8'), `${keys.plainKey}\n`);
  // URL は覚えてあるので、引数なしの on でつながる
  await promisify(execFile)('osascript', ['-l', 'JavaScript', join(home, '.local/bin/llm-gateway'), 'on'], { env: { HOME: home } });
  const settings = JSON.parse(await readFile(join(home, '.claude/settings.json'), 'utf8')) as { env: Record<string, string> };
  assert.equal(settings.env['ANTHROPIC_BASE_URL'], app.directUrl);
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

/**
 * install.ps1 の Install-Claude を、PowerShell 7 の中で取り出して動かす（Windows でしか動かない部分を、できるだけ確かめるため）。
 * curl.exe の代わりに、NUL を /dev/null に読み替えて本物の curl を呼ぶスクリプトを使う。
 * ダウンロードした本体（スクリプト）は実行できるようにしておく（Windows では .exe なので要らない）
 */
async function runInstallClaudePs1(downloads: string): Promise<{ ok: boolean; out: string; result: string }> {
  const fakeBin = join(home, 'fake-curl');
  await mkdir(fakeBin, { recursive: true });
  const curlExe = join(fakeBin, 'curl.exe');
  await writeFile(curlExe, `#!/bin/bash
args=(); out=''; prev=''
for a in "$@"; do
  [ "$prev" = -o ] && out="$a"
  prev="$a"
  [ "$a" = NUL ] && a=/dev/null
  args+=("$a")
done
/usr/bin/curl "\${args[@]}"; code=$?
[ -n "$out" ] && [ "$out" != NUL ] && [ -f "$out" ] && chmod +x "$out"
exit $code
`);
  await chmod(curlExe, 0o755);
  const script = join(CLIENT_DIR, 'install.ps1');
  const command = `
    $ErrorActionPreference = 'Stop'
    $env:USERPROFILE = '${home}'
    $env:PROCESSOR_ARCHITECTURE = 'AMD64'
    $downloads = '${downloads}'
    $curl = Get-Command '${curlExe}'
    $ast = [System.Management.Automation.Language.Parser]::ParseFile('${script}', [ref]$null, [ref]$null)
    foreach ($f in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)) {
      . ([scriptblock]::Create($f.Extent.Text))
    }
    $r = Install-Claude
    "RESULT=$r"`;
  return new Promise((resolve) => {
    execFile(pwsh, ['-NoProfile', '-NonInteractive', '-Command', command], { env: { HOME: home, PATH: '/usr/bin:/bin' } }, (error, stdout, stderr) => {
      const out = stdout + stderr;
      resolve({ ok: error === null, out, result: /RESULT=(\S+)/.exec(stdout)?.[1] ?? '' });
    });
  });
}

test('Windows：Install-Claude は速い方の経路でダウンロードし、確かめてから入れる。合わなければ入れない', { skip: hasPwsh ? false : 'pwsh が見つからない' }, async () => {
  const good = await startReleases();
  try {
    const r = await runInstallClaudePs1(good.url);
    assert.equal(r.result, 'True', r.out);
    assert.match(r.out, /Using IPv4/);
    assert.match(r.out, /Downloading Claude Code 9\.9\.9/);
    assert.equal((await stat(join(home, '.local/bin/claude'))).isFile(), true);
    assert.deepEqual(await readdir(join(home, '.claude/downloads')), []);
  } finally {
    good.server.close();
  }
  await rm(join(home, '.local'), { recursive: true, force: true });
  const bad = await startReleases({ badChecksum: true });
  try {
    const r = await runInstallClaudePs1(bad.url);
    assert.equal(r.result, 'False', r.out);
    assert.match(r.out, /checksum mismatch/);
    await assert.rejects(stat(join(home, '.local/bin/claude')));
  } finally {
    bad.server.close();
  }
});

/** 切り替えのコマンド（Mac 用か Windows 用）を、テスト用の HOME で動かす。script を省くと、リポジトリのものを動かす */
function runSwitch(kind: 'jxa' | 'ps1', args: readonly string[], extraPath: string, script?: string): Promise<{ code: number; out: string }> {
  const [cmd, pre] = kind === 'jxa'
    ? ['osascript', ['-l', 'JavaScript', script ?? join(CLIENT_DIR, 'llm-gateway')]]
    : [pwsh, ['-NoProfile', '-NonInteractive', '-File', script ?? join(CLIENT_DIR, 'llm-gateway.ps1')]];
  return new Promise((resolve) => {
    execFile(cmd, [...pre, ...args], {
      env: { HOME: home, USERPROFILE: home, PATH: `${extraPath}:${join(home, '.local/bin')}:/usr/bin:/bin` },
    }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : (error.code as number), out: stdout + stderr }));
  });
}

for (const kind of ['jxa', 'ps1'] as const) {
  const name = kind === 'jxa' ? 'Mac' : 'Windows';
  test(`${name}：doctor は各段階を確かめ、問題がなければ終了コード 0。キーが通らなければ NG と直し方を出す。キーは表示しない`, { skip: kind === 'ps1' && !hasPwsh ? 'pwsh が見つからない' : false }, async () => {
    const fakeBin = join(home, 'fake-bin');
    await mkdir(fakeBin, { recursive: true });
    for (const n of ['claude', 'claude.exe']) {
      await writeFile(join(fakeBin, n), '#!/bin/sh\necho 9.9.9\n');
      await chmod(join(fakeBin, n), 0o755);
    }
    const conf = join(home, '.config/llm-gateway');
    await mkdir(conf, { recursive: true });
    await writeFile(join(conf, 'gateway.key'), `${keys.plainKey}\n`);
    assert.equal((await runSwitch(kind, ['on', app.directUrl], fakeBin)).code, 0);

    const good = await runSwitch(kind, ['doctor'], fakeBin);
    assert.equal(good.code, 0, good.out);
    assert.match(good.out, /OK {2}Claude Code: .*\(9\.9\.9\)/);
    assert.match(good.out, /OK {2}Switch: on/);
    assert.match(good.out, /OK {2}Gateway reachable/);
    assert.match(good.out, /OK {2}Key: accepted/);
    assert.match(good.out, /Everything looks fine/);
    assert.ok(!good.out.includes(keys.plainKey));

    await writeFile(join(conf, 'gateway.key'), 'lgw-revoked\n');
    const bad = await runSwitch(kind, ['doctor'], fakeBin);
    assert.equal(bad.code, 1, bad.out);
    assert.match(bad.out, /NG {2}Key: not accepted/);
    assert.match(bad.out, /-> the key may have been revoked/);
    assert.ok(!bad.out.includes('lgw-revoked'));
  });
}

for (const kind of ['jxa', 'ps1'] as const) {
  const name = kind === 'jxa' ? 'Mac' : 'Windows';
  test(`${name}：update はコマンド自身を最新版に置き換え、キーと設定には触れない。取れなければ置き換えない`, { skip: kind === 'ps1' && !hasPwsh ? 'pwsh が見つからない' : false }, async () => {
    const conf = join(home, '.config/llm-gateway');
    await mkdir(conf, { recursive: true });
    await writeFile(join(conf, 'gateway.key'), `${keys.plainKey}\n`);
    const [served, target] = kind === 'jxa'
      ? ['/client/llm-gateway', join(home, '.local/bin/llm-gateway')]
      : ['/client/llm-gateway.ps1', join(conf, 'llm-gateway.ps1')];
    const latest = await (await fetch(app.directUrl + served)).text();
    await mkdir(join(target, '..'), { recursive: true });
    // 古い版：最新版に1行足したもの
    const old = latest.replace('\n', '\n// old version\n'.replace('//', kind === 'jxa' ? '//' : '#'));
    await writeFile(target, old);
    await chmod(target, 0o755);
    assert.equal((await runSwitch(kind, ['on', app.directUrl], '', target)).code, 0);
    const settingsPath = join(home, '.claude/settings.json');
    const settings = await readFile(settingsPath, 'utf8');

    const first = await runSwitch(kind, ['update'], '', target);
    assert.equal(first.code, 0, first.out);
    assert.match(first.out, /now the latest version/);
    assert.equal(await readFile(target, 'utf8'), latest);
    assert.equal(await readFile(settingsPath, 'utf8'), settings);
    assert.equal(await readFile(join(conf, 'gateway.key'), 'utf8'), `${keys.plainKey}\n`);

    const again = await runSwitch(kind, ['update'], '', target);
    assert.match(again.out, /already the latest/);

    // サーバーにつながらなければ、置き換えない
    await writeFile(target, old);
    await writeFile(join(conf, 'url'), 'http://127.0.0.1:9\n');
    const failed = await runSwitch(kind, ['update'], '', target);
    assert.equal(failed.code, 1, failed.out);
    assert.match(failed.out, /could not download/);
    assert.equal(await readFile(target, 'utf8'), old);
    assert.deepEqual((await readdir(join(target, '..'))).filter((n) => n.endsWith('.tmp')), []);
  });
}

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
