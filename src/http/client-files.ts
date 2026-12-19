// クライアントのセットアップ用スクリプトと切り替えのコマンドを、キーなしで配る（設計書10章「クライアントのセットアップ」）。
//
//   GET /                       セットアップの案内のページ（HTML）
//   GET /install                Mac 用のセットアップ（curl -fsSL <URL>/install | sh）
//   GET /install.ps1            Windows 用のセットアップ（irm <URL>/install.ps1 | iex）
//   GET /client/llm-gateway     Mac 用の切り替えのコマンド
//   GET /client/llm-gateway.ps1 Windows 用の切り替えのコマンド
//
// 中身はリポジトリの client/ にあり、起動時に読んでおく。秘密の情報は入っていないので、公開してよい。
// 案内のページとセットアップ用スクリプトの __LLM_GATEWAY_URL__ を、設定の public_url に置き換える。

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface ClientFile {
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}
export type ClientFiles = ReadonlyMap<string, ClientFile>;

const TEXT = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' };
const HTML = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-cache',
  // ページの中に書いたスタイルとスクリプトだけを使う。ほかのサイトの枠の中には出させない
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

const FILES: readonly { path: string; file: string; withUrl: boolean; headers: Readonly<Record<string, string>> }[] = [
  { path: '/', file: 'setup.html', withUrl: true, headers: HTML },
  { path: '/install', file: 'install.sh', withUrl: true, headers: TEXT },
  { path: '/install.ps1', file: 'install.ps1', withUrl: true, headers: TEXT },
  { path: '/client/llm-gateway', file: 'llm-gateway', withUrl: false, headers: TEXT },
  { path: '/client/llm-gateway.ps1', file: 'llm-gateway.ps1', withUrl: false, headers: TEXT },
];

const PLACEHOLDER = '__LLM_GATEWAY_URL__';

export async function loadClientFiles(clientDir: string, publicUrl: string): Promise<ClientFiles> {
  const files = new Map<string, ClientFile>();
  for (const f of FILES) {
    const text = await readFile(join(clientDir, f.file), 'utf8');
    if (f.withUrl && !text.includes(PLACEHOLDER)) throw new Error(`${f.file} has no ${PLACEHOLDER}`);
    files.set(f.path, { body: f.withUrl ? text.replaceAll(PLACEHOLDER, publicUrl) : text, headers: f.headers });
  }
  return files;
}

export const CLIENT_DIR = join(import.meta.dirname, '../../client');
