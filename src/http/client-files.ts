// クライアントのセットアップ用スクリプトと切り替えのコマンドを、キーなしで配る（設計書10章「クライアントのセットアップ」）。
//
//   GET /install                Mac 用のセットアップ（curl -fsSL <URL>/install | sh）
//   GET /install.ps1            Windows 用のセットアップ（irm <URL>/install.ps1 | iex）
//   GET /client/llm-gateway     Mac 用の切り替えのコマンド
//   GET /client/llm-gateway.ps1 Windows 用の切り替えのコマンド
//
// 中身はリポジトリの client/ にあり、起動時に読んでおく。秘密の情報は入っていないので、公開してよい。
// セットアップ用スクリプトの __LLM_GATEWAY_URL__ を、設定の public_url に置き換える。

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export type ClientFiles = ReadonlyMap<string, string>;

const FILES: readonly { path: string; file: string; withUrl: boolean }[] = [
  { path: '/install', file: 'install.sh', withUrl: true },
  { path: '/install.ps1', file: 'install.ps1', withUrl: true },
  { path: '/client/llm-gateway', file: 'llm-gateway', withUrl: false },
  { path: '/client/llm-gateway.ps1', file: 'llm-gateway.ps1', withUrl: false },
];

const PLACEHOLDER = '__LLM_GATEWAY_URL__';

export async function loadClientFiles(clientDir: string, publicUrl: string): Promise<ClientFiles> {
  const files = new Map<string, string>();
  for (const f of FILES) {
    const text = await readFile(join(clientDir, f.file), 'utf8');
    if (f.withUrl && !text.includes(PLACEHOLDER)) throw new Error(`${f.file} has no ${PLACEHOLDER}`);
    files.set(f.path, f.withUrl ? text.replaceAll(PLACEHOLDER, publicUrl) : text);
  }
  return files;
}

export const CLIENT_DIR = join(import.meta.dirname, '../../client');
