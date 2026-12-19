// 窓口での使用量の記録と上限（設計書9章「使用量と上限」）。
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { setLimits } from '../../src/auth/keys.ts';
import { startTestApp, testKeys, type TestApp } from '../helpers/app.ts';
import { FakeBackend, textReply, toolUseReply } from '../helpers/fake-backend.ts';

let app: TestApp | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const exampleTool = { name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: {} } };
const question = { role: 'user', content: 'a.txt を読んで' };

function post(key: string, messages: unknown[], extra: Record<string, unknown> = {}): Promise<Response> {
  return fetch(app!.directUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({ model: 'claude-example', max_tokens: 100, stream: true, messages, ...extra }),
  });
}

test('使った分を、キーごとに帳簿に入れる', async () => {
  const keys = testKeys();
  const backend = new FakeBackend();
  app = await startTestApp({ backend, keys: keys.records });
  backend.enqueue(...textReply('はい', { input: 10, output: 5, cacheRead: 100 }));
  await (await post(keys.plainKey, [question])).text();
  const plain = keys.records.find((r) => r.name === 'plain')!;
  const v = app.usage.view({ name: 'plain', created: plain.created, limits: plain.limits }, new Date());
  assert.deepEqual(v.weekly.totals, {
    // テストの料金表は、どの種類も 100万トークンあたり 1 USD
    costUsd: 115 / 1e6, input: 10, cacheRead: 100, cacheWrite5m: 0, cacheWrite1h: 0, output: 5, requests: 1,
  });
});

test('上限に達したキーは 429 と retry-after。ほかのキーは使える', async () => {
  const keys = testKeys();
  const records = setLimits(keys.records, 'plain', { fiveHourUsd: 0.0001 });
  const backend = new FakeBackend();
  let now = new Date('2026-12-17T01:00:00Z');
  app = await startTestApp({ backend, keys: records, now: () => now });
  backend.enqueue(...textReply('はい', { input: 200, output: 5, cacheRead: 0 }));
  assert.equal((await post(keys.plainKey, [question])).status, 200);

  now = new Date('2026-12-17T02:00:00Z');
  const refused = await post(keys.plainKey, [question]);
  assert.equal(refused.status, 429);
  // 5時間の枠は 01:00 に始まったので、06:00 に戻る
  assert.equal(refused.headers.get('retry-after'), String(4 * 60 * 60));
  const body = (await refused.json()) as { error: { type: string; message: string } };
  assert.equal(body.error.type, 'rate_limit_error');
  assert.match(body.error.message, /5-hour usage limit.*2026-12-17T06:00:00\.000Z/);
  assert.equal(backend.requests.length, 1);

  backend.enqueue(...textReply('はい'));
  assert.equal((await post(keys.searchKey, [question])).status, 200);
});

test('上限に達したら、作業の途中の続き（ツールの結果）も止める', async () => {
  const keys = testKeys();
  const records = setLimits(keys.records, 'plain', { weeklyUsd: 0.00001 });
  const backend = new FakeBackend();
  app = await startTestApp({ backend, keys: records });
  backend.enqueue(...toolUseReply([{ id: 'toolu_example_1', name: 'Read' }]), ...textReply('読みました'));
  assert.equal((await post(keys.plainKey, [question], { tools: [exampleTool] }).then(async (r) => (await r.text(), r))).status, 200);

  const second = await post(keys.plainKey, [
    question,
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_example_1', name: 'Read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_example_1', content: 'hello' }] },
  ], { tools: [exampleTool] });
  assert.equal(second.status, 429);
  assert.match(((await second.json()) as { error: { message: string } }).error.message, /weekly usage limit/);
  // 待っていたターンに結果を渡していない
  assert.deepEqual(backend.resumed, []);
});
