import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileCaptureSink } from '../../src/http/capture.ts';

test('キーごとのフォルダに1要求1ファイルで書き、フォルダは 700、ファイルは 600 にする', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'llm-gateway-capture-'));
  try {
    const warnings: unknown[] = [];
    const sink = fileCaptureSink(join(dir, 'capture'), (e) => warnings.push(e));
    const record = { time: '2026-01-01T00:00:00.000Z', keyName: 'phone', status: 200, result: 'ok', durationMs: 1, request: { a: 1 } };
    sink(record);
    sink(record);
    const folder = join(dir, 'capture', 'phone');
    for (let i = 0; i < 100 && (await readdir(folder).catch(() => [])).length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    const files = await readdir(folder);
    assert.equal(files.length, 2);
    assert.equal((await stat(folder)).mode & 0o777, 0o700);
    assert.equal((await stat(join(folder, files[0]!))).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(join(folder, files[0]!), 'utf8')), record);
    assert.deepEqual(warnings, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
