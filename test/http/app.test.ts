import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { addKey, setCapture } from '../../src/auth/keys.ts';
import { BackendError } from '../../src/core/errors.ts';
import type { RequestLog } from '../../src/core/log.ts';
import { parseSse, startTestApp, testKeys, textOf, type TestApp } from '../helpers/app.ts';
import { FakeBackend, textReply } from '../helpers/fake-backend.ts';

const keys = testKeys();
let backend: FakeBackend;
let app: TestApp;

async function start(options: Omit<Parameters<typeof startTestApp>[0], 'backend' | 'keys'> = {}): Promise<void> {
  await app?.close();
  app = await startTestApp({ backend, keys: keys.records, ...options });
}

beforeEach(async () => {
  backend = new FakeBackend();
  await start();
});
afterEach(async () => {
  await app.close();
});

const exampleTool = {
  name: 'Read',
  description: 'Read a file',
  input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};

const body = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ model: 'claude-example', max_tokens: 100, messages: [{ role: 'user', content: 'こんにちは' }], ...extra });

function post(path: string, payload: string, headers: Record<string, string> = {}, base = app.directUrl): Promise<Response> {
  return fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': keys.plainKey, ...headers },
    body: payload,
  });
}

const requestLogs = (): RequestLog[] => app.logs.filter((l): l is RequestLog => l.event === 'request');

describe('死活確認と窓口', () => {
  test('/healthz は認証なしで状態だけを返す', async () => {
    const res = await fetch(app.directUrl + '/healthz');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  });

  test('/v1/models はモデルの一覧を返す', async () => {
    const res = await fetch(app.directUrl + '/v1/models', { headers: { authorization: `Bearer ${keys.plainKey}` } });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { data: { id: string }[] };
    assert.deepEqual(json.data.map((m) => m.id), ['claude-example']);
  });

  test('count_tokens と知らないパスは 404', async () => {
    assert.equal((await post('/v1/messages/count_tokens', body())).status, 404);
    assert.equal((await post('/v1/unknown', body())).status, 404);
  });

  test('クエリ文字列が付いても、パスだけで判定する', async () => {
    backend.enqueue(...textReply('ok'));
    const res = await post('/v1/messages?beta=true', body());
    assert.equal(res.status, 200);
  });
});

describe('認証', () => {
  test('キーがない・違う・提供元のトークンなら 401', async () => {
    for (const headers of [{ 'x-api-key': '' }, { 'x-api-key': 'lgw-wrong' }, { 'x-api-key': 'sk-ant-oat01-example' }]) {
      const res = await post('/v1/messages', body(), headers);
      assert.equal(res.status, 401);
      assert.equal(((await res.json()) as { error: { type: string } }).error.type, 'authentication_error');
    }
    assert.equal(backend.requests.length, 0);
    // 届いた値は記録に残さない
    assert.ok(!JSON.stringify(app.logs).includes('sk-ant-oat01-example'));
  });

  test('Bearer でも x-api-key でも受け付ける。両方あって違えば拒否する', async () => {
    backend.enqueue(...textReply('a'));
    backend.enqueue(...textReply('b'));
    const bearer = await post('/v1/messages', body(), { 'x-api-key': '', authorization: `Bearer ${keys.plainKey}` });
    assert.equal(bearer.status, 200);
    const apiKey = await post('/v1/messages', body());
    assert.equal(apiKey.status, 200);
    const both = await post('/v1/messages', body(), { authorization: `Bearer ${keys.searchKey}` });
    assert.equal(both.status, 401);
  });

  test('キーを送ってこない要求は、認証の失敗に数えない', async () => {
    // Claude Code がつながるかを確かめる /api/hello は、キーを付けずに何度も届く
    for (let i = 0; i < 5; i++) {
      const res = await fetch(app.directUrl + '/api/hello');
      assert.equal(res.status, 401);
    }
    backend.enqueue(...textReply('ok'));
    const ok = await post('/v1/messages', body());
    assert.equal(ok.status, 200);
  });

  test('失敗が上限に達した接続元は 429。Tunnel のポートだけ CF-Connecting-IP で分ける', async () => {
    const wrong = { 'x-api-key': 'lgw-wrong' };
    // Tunnel のポート：接続元ごとに数える
    for (let i = 0; i < 3; i++) await post('/v1/messages', body(), { ...wrong, 'cf-connecting-ip': '203.0.113.1' }, app.tunnelUrl);
    const blocked = await post('/v1/messages', body(), { 'cf-connecting-ip': '203.0.113.1' }, app.tunnelUrl);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get('retry-after'), '60');
    backend.enqueue(...textReply('ok'));
    const other = await post('/v1/messages', body(), { 'cf-connecting-ip': '203.0.113.2' }, app.tunnelUrl);
    assert.equal(other.status, 200);

    // 直接のポート：ヘッダーを信用しないので、ヘッダーを変えても同じ接続元として数える
    for (let i = 0; i < 3; i++) await post('/v1/messages', body(), { ...wrong, 'cf-connecting-ip': `198.51.100.${i}` });
    const direct = await post('/v1/messages', body(), { 'cf-connecting-ip': '198.51.100.99' });
    assert.equal(direct.status, 429);
  });
});

describe('使用期限', () => {
  test('期限を過ぎたキーは 401 で期限切れと伝え、認証の失敗に数えない', async () => {
    const now = new Date('2026-06-01T00:00:00Z');
    const expired = addKey([], 'old', { webSearch: false, now: new Date('2026-01-01T00:00:00Z'), expires: new Date('2026-05-01T00:00:00Z') });
    const valid = addKey(expired.records, 'new', { webSearch: false, now: new Date('2026-01-01T00:00:00Z'), expires: new Date('2026-07-01T00:00:00Z') });
    await app.close();
    app = await startTestApp({ backend, keys: valid.records, now: () => now });

    // 失敗の上限（3回）を超えて送っても、締め出されない
    for (let i = 0; i < 5; i++) {
      const res = await post('/v1/messages', body(), { 'x-api-key': expired.key });
      assert.equal(res.status, 401);
      const json = (await res.json()) as { error: { type: string; message: string } };
      assert.equal(json.error.type, 'authentication_error');
      assert.equal(json.error.message, 'This API key expired at 2026-05-01T00:00:00.000Z.');
    }
    assert.equal(backend.requests.length, 0);
    const [log] = requestLogs();
    assert.equal(log?.keyName, 'old');
    assert.equal(log?.rejectReason, 'key_expired');

    backend.enqueue(...textReply('ok'));
    assert.equal((await post('/v1/messages', body(), { 'x-api-key': valid.key })).status, 200);
  });
});

describe('検証', () => {
  const cases: [string, string, number][] = [
    ['知らない項目', body({ unknown_field: 1 }), 400],
    ['Anthropic 側で動くツール', body({ tools: [{ type: 'web_search_20250305', name: 'web_search' }] }), 400],
    ['ツールの strict', body({ tools: [{ ...exampleTool, strict: true }] }), 400],
    ['ツールの defer_loading', body({ tools: [{ ...exampleTool, defer_loading: true }] }), 400],
    ['ツール名の重複', body({ tools: [exampleTool, exampleTool] }), 400],
    ['ツール名に使えない文字', body({ tools: [{ ...exampleTool, name: 'a.b' }] }), 400],
    ['tool_choice の強制', body({ tool_choice: { type: 'any' } }), 400],
    ['ツールがあるときの tool_choice none', body({ tools: [exampleTool], tool_choice: { type: 'none' } }), 400],
    ['古いツールの結果を消す context_management', body({ context_management: { edits: [{ type: 'clear_tool_uses_20250919' }] } }), 400],
    ['思考ブロックを減らす context_management', body({ context_management: { edits: [{ type: 'clear_thinking_20251015', keep: { type: 'thinking_turns', value: 1 } }] } }), 400],
    ['並列の呼び出しの禁止', body({ tools: [exampleTool], tool_choice: { type: 'auto', disable_parallel_tool_use: true } }), 400],
    ['出力形式の指定', body({ output_config: { format: { type: 'json_schema' } } }), 400],
    ['JSON でない本文', '{', 400],
    ['messages がない', JSON.stringify({ model: 'claude-example' }), 400],
    ['知らないモデル', body({ model: 'claude-unknown' }), 404],
    ['大きすぎる本文', body({ metadata: { x: 'a'.repeat(1024 * 1024) } }), 413],
  ];
  for (const [name, payload, status] of cases) {
    test(`${name}は ${status}`, async () => {
      const res = await post('/v1/messages', payload);
      assert.equal(res.status, status);
      const json = (await res.json()) as { type: string; error: { type: string; message: string } };
      assert.equal(json.type, 'error');
      assert.equal(backend.requests.length, 0);
    });
  }

  test('本文の検査で断った理由は記録に残り、会話の中身は残らない', async () => {
    const payload = JSON.parse(body({ unknown_field: 1 })) as { messages: unknown };
    payload.messages = [{ role: 'user', content: 'secret-conversation-text' }];
    await post('/v1/messages', JSON.stringify(payload));
    const entry = app.logs.findLast((e): e is RequestLog => e.event === 'request');
    assert.equal(entry?.rejectReason, "Field 'unknown_field' is not supported.");
    assert.ok(!JSON.stringify(app.logs).includes('secret-conversation-text'));
  });

  test('要求の大きさの内訳は数だけが記録に残る', async () => {
    const tool = { ...exampleTool, name: 'secret_tool_name' };
    const payload = JSON.parse(body({ system: 'secret-system-text', tools: [tool] })) as Record<string, unknown>;
    backend.enqueue(...textReply('ok'));
    await post('/v1/messages', JSON.stringify(payload));
    const entry = app.logs.findLast((e): e is RequestLog => e.event === 'request');
    assert.deepEqual(entry?.size, {
      bodyChars: JSON.stringify(payload).length,
      messages: (payload['messages'] as unknown[]).length,
      messageChars: JSON.stringify(payload['messages']).length,
      systemChars: JSON.stringify('secret-system-text').length,
      tools: 1,
      toolChars: JSON.stringify([tool]).length,
    });
    const text = JSON.stringify(app.logs);
    assert.ok(!text.includes('secret-system-text'));
    assert.ok(!text.includes('secret_tool_name'));
  });

  test('キャッシュの区切りの位置と、最後のメッセージの形が、数と決まった名前だけで記録に残る', async () => {
    const system = [
      { type: 'text', text: 'secret-system-a' },
      { type: 'text', text: 'secret-system-b', cache_control: { type: 'ephemeral', ttl: '1h' } },
    ];
    const first = { type: 'text', text: 'secret-old-part', cache_control: { type: 'ephemeral' } };
    const second = { type: 'text', text: 'secret-new-part' };
    const unknown = { type: 'secret_block_type', x: 1 };
    const payload = JSON.parse(body({ system, messages: [{ role: 'user', content: [first, second, unknown] }] })) as Record<string, unknown>;
    backend.enqueue(...textReply('ok'));
    await post('/v1/messages', JSON.stringify(payload));
    const entry = app.logs.findLast((e): e is RequestLog => e.event === 'request');
    const len = (v: unknown): number => JSON.stringify(v).length;
    assert.deepEqual(entry?.layout, {
      breakpoints: [
        { part: 'system', block: 1, ttl: '1h', prefixChars: len(system) - 1 },
        { part: 'messages', message: 0, block: 0, ttl: '5m', prefixChars: 2 + len(first) },
      ],
      lastMessage: {
        role: 'user',
        blocks: [
          { type: 'text', chars: len(first), cache: '5m' },
          { type: 'text', chars: len(second) },
          { type: 'other', chars: len(unknown) },
        ],
      },
    });
    const text = JSON.stringify(app.logs);
    for (const secret of ['secret-system', 'secret-old-part', 'secret-new-part', 'secret_block_type']) assert.ok(!text.includes(secret), secret);
  });

  test('CLI に渡せない項目は無視し、モデル名を対応表で変え、system をブロックにそろえる', async () => {
    backend.enqueue(...textReply('ok'));
    const res = await post('/v1/messages', body({ temperature: 0.5, top_k: 3, system: '例の指示', output_config: { effort: 'low' } }));
    assert.equal(res.status, 200);
    const r = backend.requests[0]?.request;
    assert.equal(r?.model, 'claude-mock-1');
    assert.deepEqual(r?.system, [{ type: 'text', text: '例の指示' }]);
    assert.equal(r?.effort, 'low');
  });

  test('Web 検索は、許可したキーの、ツールのないリクエストのときだけ有効にする', async () => {
    backend.enqueue(...textReply('a'));
    backend.enqueue(...textReply('b'));
    backend.enqueue(...textReply('c'));
    await post('/v1/messages', body(), { 'x-api-key': keys.searchKey });
    await post('/v1/messages', body());
    await post('/v1/messages', body({ tools: [exampleTool] }), { 'x-api-key': keys.searchKey });
    assert.deepEqual(
      backend.requests.map((r) => [r.keyName, r.request.webSearch]),
      [['search', true], ['plain', false], ['search', false]],
    );
  });

  test('思考ブロックをすべて残す context_management は、意味が変わらないので受け付ける', async () => {
    backend.enqueue(...textReply('ok'));
    const res = await post('/v1/messages', body({ context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] } }));
    assert.equal(res.status, 200);
  });

  test('ツールの名前・説明・入力スキーマを、裏側に渡す', async () => {
    backend.enqueue(...textReply('ok'));
    const res = await post('/v1/messages', body({
      tools: [{ ...exampleTool, cache_control: { type: 'ephemeral' } }, { type: 'custom', name: 'Other', input_schema: { type: 'object' } }],
      tool_choice: { type: 'auto' },
    }));
    assert.equal(res.status, 200);
    assert.deepEqual(backend.requests[0]?.request.tools, [
      { name: 'Read', description: 'Read a file', inputSchema: exampleTool.input_schema },
      { name: 'Other', inputSchema: { type: 'object' } },
    ]);
  });
});

describe('応答', () => {
  test('stream: true なら、SSE でイベントを順に流す', async () => {
    backend.enqueue(...textReply('ストリームの答え'));
    const res = await post('/v1/messages', body({ stream: true }));
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
    const events = parseSse(await res.text());
    assert.deepEqual(events.map((e) => e.event), [
      'message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop',
    ]);
    assert.equal(textOf(events), 'ストリームの答え');
  });

  test('stream: false なら、1つのメッセージにまとめて返す', async () => {
    backend.enqueue(...textReply('まとめた答え'));
    const res = await post('/v1/messages', body());
    assert.equal(res.status, 200);
    const msg = (await res.json()) as { content: { type: string; text: string }[]; stop_reason: string; usage: { output_tokens: number } };
    assert.deepEqual(msg.content.map((c) => c.text), ['まとめた答え']);
    assert.equal(msg.stop_reason, 'end_turn');
    assert.equal(msg.usage.output_tokens, 5);
  });

  test('イベントが途切れたら ping を送る', async () => {
    await start({ pingIntervalMs: 50 });
    backend.enqueue({ kind: 'wait', ms: 300 }, ...textReply('遅い答え'));
    const events = parseSse(await (await post('/v1/messages', body({ stream: true }))).text());
    assert.equal(events[0]?.event, 'ping');
    assert.equal(textOf(events), '遅い答え');
  });

  test('始まる前の失敗は、状態コード付きで返す（ログイン切れは 503）', async () => {
    backend.enqueue({ kind: 'fail', error: new BackendError('not_logged_in', 'internal detail /path/example') });
    const res = await post('/v1/messages', body({ stream: true }));
    assert.equal(res.status, 503);
    const text = await res.text();
    assert.ok(!text.includes('/path/example'), '内部の情報を返さない');
  });

  test('ストリームが始まった後の失敗は、error イベントで送る', async () => {
    const reply = textReply('途中まで');
    backend.enqueue(...reply.slice(0, 3), { kind: 'fail', error: new BackendError('internal', 'detail /path/example') });
    const res = await post('/v1/messages', body({ stream: true }));
    assert.equal(res.status, 200);
    const text = await res.text();
    const events = parseSse(text);
    assert.equal(events.at(-1)?.event, 'error');
    assert.deepEqual(events.at(-1)?.data, { type: 'error', error: { type: 'api_error', message: 'Internal server error.' } });
    assert.ok(!text.includes('/path/example'));
  });

  test('応答を流している途中にクライアントが切断したら、ターンを中断する', async () => {
    backend.enqueue(...textReply('x').slice(0, 2), { kind: 'hang' });
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(app.directUrl + '/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': keys.plainKey },
      });
      req.on('response', (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', () => {});
      req.end(body({ stream: true }));
      setTimeout(() => reject(new Error('no data')), 5_000);
    });
    for (let i = 0; i < 50 && backend.aborts === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(backend.aborts, 1);
  });

  test('同時ターン数の上限を超えたら 429 と retry-after', async () => {
    await start({ config: { limits: { maxTurns: 1, maxBodyBytes: 1024 * 1024, toolWaitMs: 60_000 } } });
    backend.enqueue({ kind: 'wait', ms: 300 }, ...textReply('1つ目'));
    const first = post('/v1/messages', body());
    await new Promise((r) => setTimeout(r, 100));
    const second = await post('/v1/messages', body());
    assert.equal(second.status, 429);
    assert.equal(second.headers.get('retry-after'), '5');
    assert.equal((await first).status, 200);

    // 終わったら枠が戻る
    backend.enqueue(...textReply('3つ目'));
    assert.equal((await post('/v1/messages', body())).status, 200);
  });
});

describe('記録', () => {
  test('キーの名前・モデル・トークン数を残し、会話の中身とキーは残さない', async () => {
    backend.enqueue(...textReply('秘密の答え', { input: 100, output: 20, cacheRead: 80 }));
    await post('/v1/messages', body({ messages: [{ role: 'user', content: '秘密の質問' }] }));
    const log = requestLogs().at(-1);
    assert.equal(log?.keyName, 'plain');
    assert.equal(log?.model, 'claude-example');
    assert.equal(log?.status, 200);
    assert.equal(log?.result, 'ok');
    assert.deepEqual(log?.usage, { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 80, cacheCreationInputTokens: 0 });
    const all = JSON.stringify(app.logs);
    for (const secret of ['秘密の質問', '秘密の答え', keys.plainKey]) assert.ok(!all.includes(secret), secret);
  });
});

describe('中身の記録', () => {
  test('印を付けたキーは、届いた本文と返したメッセージを残す。ストリームでもまとめた形で残す', async () => {
    await app.close();
    app = await startTestApp({ backend, keys: setCapture(keys.records, 'plain', true) });
    backend.enqueue(...textReply('ストリームの答え'));
    const streamed = await post('/v1/messages', body({ stream: true, system: '例の指示' }));
    await streamed.text();
    backend.enqueue(...textReply('まとめた答え'));
    await (await post('/v1/messages', body())).json();

    assert.equal(app.captures.length, 2);
    const [first, second] = app.captures as unknown as [Record<string, any>, Record<string, any>];
    assert.equal(first['keyName'], 'plain');
    assert.equal(first['status'], 200);
    assert.equal(first['request'].system, '例の指示');
    assert.equal(first['request'].messages[0].content, 'こんにちは');
    assert.equal(first['response'].content[0].text, 'ストリームの答え');
    assert.equal(second['response'].content[0].text, 'まとめた答え');
    // ふだんの記録には、中身を残さない
    assert.ok(!JSON.stringify(app.logs).includes('ストリームの答え'));
  });

  test('断った要求は、本文とエラーを残す', async () => {
    await app.close();
    app = await startTestApp({ backend, keys: setCapture(keys.records, 'plain', true) });
    const res = await post('/v1/messages', body({ model: 'claude-unknown' }));
    assert.equal(res.status, 404);
    await res.text();
    const [record] = app.captures as unknown as [Record<string, any>];
    assert.equal(record['status'], 404);
    assert.equal(record['request'].model, 'claude-unknown');
    assert.equal(record['error'].error.type, 'not_found_error');
    assert.equal(record['response'], undefined);
  });

  test('印のないキーと、/v1/messages 以外は残さない', async () => {
    backend.enqueue(...textReply('ok'));
    await (await post('/v1/messages', body())).json();
    await app.close();
    app = await startTestApp({ backend, keys: setCapture(keys.records, 'plain', true) });
    await (await fetch(app.directUrl + '/v1/models', { headers: { 'x-api-key': keys.plainKey } })).text();
    backend.enqueue(...textReply('ok'));
    await (await post('/v1/messages', body(), { 'x-api-key': keys.searchKey })).text();
    assert.equal(app.captures.length, 0);
  });
});
