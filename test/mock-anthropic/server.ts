// 台本どおりに返す、模擬の Messages API（設計書11章）。
// CLI を ANTHROPIC_BASE_URL でここにつなぎ、モデルの利用枠を使わずにテストする。

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MOCK_API_KEY } from '../../src/backends/claude-cli/upstream.ts';

/** 応答の1つのブロック */
export type ScriptedBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'tool_use'; readonly id: string; readonly name: string; readonly input: unknown };

/** 1回の応答の台本。`text` だけなら、テキストのブロック1つの応答になる */
export type ScriptedReply = { readonly text: string } | { readonly blocks: readonly ScriptedBlock[] };

function blocksOf(reply: ScriptedReply): readonly ScriptedBlock[] {
  return 'blocks' in reply ? reply.blocks : [{ type: 'text', text: reply.text }];
}

/** 受け取ったリクエストの記録。認証のヘッダーの値は残さない */
export interface ReceivedRequest {
  readonly method: string;
  readonly path: string;
  /** JSON として読めた本文。`/v1/messages` 以外では残さない */
  readonly body: unknown;
  /** ダミーのキーが届いたか（届いたキーの値そのものは残さない） */
  readonly usedMockKey: boolean;
}

export interface MockAnthropic {
  readonly baseUrl: string;
  readonly requests: readonly ReceivedRequest[];
  /** `/v1/messages` へのリクエストだけ */
  readonly messageRequests: readonly ReceivedRequest[];
  enqueue(...replies: ScriptedReply[]): void;
  close(): Promise<void>;
}

export const MOCK_MODEL = 'claude-mock-1';

export async function startMockAnthropic(): Promise<MockAnthropic> {
  const requests: ReceivedRequest[] = [];
  const queue: ScriptedReply[] = [];

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: String(e) } }));
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const raw = await readBody(req);
    const usedMockKey =
      req.headers['x-api-key'] === MOCK_API_KEY ||
      req.headers['authorization'] === `Bearer ${MOCK_API_KEY}`;

    if (req.method !== 'POST' || path !== '/v1/messages') {
      requests.push({ method: req.method ?? '', path, body: undefined, usedMockKey });
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } }));
      return;
    }

    const body = JSON.parse(raw) as { stream?: boolean };
    requests.push({ method: 'POST', path, body, usedMockKey });

    const reply = queue.shift();
    if (reply === undefined) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'mock: no scripted reply left' } }));
      return;
    }

    const id = `msg_mock_${requests.length}`;
    const blocks = blocksOf(reply);
    const stopReason = blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
    if (body.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id, type: 'message', role: 'assistant', model: MOCK_MODEL,
        content: blocks,
        stop_reason: stopReason, stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 5 },
      }));
      return;
    }

    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const send = (type: string, data: object): void => {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    };
    send('message_start', {
      message: {
        id, type: 'message', role: 'assistant', model: MOCK_MODEL, content: [],
        stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    });
    blocks.forEach((block, index) => {
      if (block.type === 'text') {
        send('content_block_start', { index, content_block: { type: 'text', text: '' } });
        for (const chunk of splitInTwo(block.text)) {
          send('content_block_delta', { index, delta: { type: 'text_delta', text: chunk } });
        }
      } else {
        send('content_block_start', { index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
        send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
      }
      send('content_block_stop', { index });
    });
    send('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } });
    send('message_stop', {});
    res.end();
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    get messageRequests() {
      return requests.filter((r) => r.path === '/v1/messages');
    },
    enqueue(...replies) {
      queue.push(...replies);
    },
    close() {
      server.closeAllConnections();
      return new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    },
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** 少しずつ届く形を作るため、文を2つに分ける */
function splitInTwo(text: string): string[] {
  const chars = [...text];
  const mid = Math.ceil(chars.length / 2);
  return [chars.slice(0, mid).join(''), chars.slice(mid).join('')].filter((s) => s !== '');
}
