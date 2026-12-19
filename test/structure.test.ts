// 型だけでは守りきれない、コードの構造の約束を検査する。

import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';

const SRC = join(import.meta.dirname, '..', 'src');

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await sourceFiles(p)));
    else if (e.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

// 設計書11章「模擬の API への接続」：本番のコードでは、模擬の API への接続を作らない
test('src/ で模擬の API への接続を作るのは、接続先の定義と環境変数の組み立てだけ', async () => {
  const allowed = new Set(['backends/claude-cli/upstream.ts', 'backends/claude-cli/env.ts']);
  for (const file of await sourceFiles(SRC)) {
    const rel = relative(SRC, file);
    if (allowed.has(rel)) continue;
    const text = await readFile(file, 'utf8');
    assert.ok(!/kind\s*:\s*['"]mock['"]/.test(text), `${rel} creates a mock upstream`);
    assert.ok(!/MOCK_API_KEY/.test(text), `${rel} uses the mock API key`);
  }
});
