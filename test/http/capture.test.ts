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

test('本文の base64 の画像を、出てくる順に別のファイルにも書き出す。URL の画像と知らない種類は決まりどおりに扱う', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'llm-gateway-capture-'));
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const jpg = Buffer.from([0xff, 0xd8, 0xff]);
    const image = (mediaType: string, bytes: Buffer): unknown => ({ type: 'image', source: { type: 'base64', media_type: mediaType, data: bytes.toString('base64') } });
    const request = {
      messages: [
        { role: 'user', content: [image('image/jpeg', jpg), { type: 'text', text: 'x' }, { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [image('image/png', png), image('image/x-unknown', jpg)] }] },
      ],
    };
    const sink = fileCaptureSink(join(dir, 'capture'), () => {});
    sink({ time: '2026-01-01T00:00:00.000Z', keyName: 'phone', status: 200, result: 'ok', durationMs: 1, request });
    const folder = join(dir, 'capture', 'phone');
    for (let i = 0; i < 100 && (await readdir(folder).catch(() => [])).length < 4; i++) await new Promise((r) => setTimeout(r, 10));
    const files = (await readdir(folder)).sort();
    const stem = files.find((f) => f.endsWith('.json'))!.slice(0, -'.json'.length);
    assert.deepEqual(files, [`${stem}-image-1.jpg`, `${stem}-image-2.png`, `${stem}-image-3.bin`, `${stem}.json`]);
    assert.deepEqual(await readFile(join(folder, `${stem}-image-1.jpg`)), jpg);
    assert.deepEqual(await readFile(join(folder, `${stem}-image-2.png`)), png);
    assert.equal((await stat(join(folder, `${stem}-image-1.jpg`))).mode & 0o777, 0o600);
    // JSON の中身は変えない
    assert.deepEqual(JSON.parse(await readFile(join(folder, `${stem}.json`), 'utf8')).request, request);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
