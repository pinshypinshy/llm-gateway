// 窓口ツール：クライアントのツールを、CLI の中では実行せずに受け渡すための MCP サーバー（設計書5章）。
//
// SDK の tool() は zod の形しか受け取らないので、MCP の McpServer に、ツールの一覧と呼び出しの処理を
// 直接付ける。クライアントの JSON Schema を変換せずにそのまま返せる。SDK は instance.connect() だけを呼ぶ
// （SDK 0.3.337 の実装で確かめた）。

import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { BetaToolResultBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { BackendError } from '../../core/errors.ts';
import type { ClientTool } from '../../core/types.ts';

/** 窓口ツールの MCP サーバーの名前。モデルから見える名前は `mcp__client__<元の名前>` になる */
export const WINDOW_SERVER = 'client';
const MODEL_PREFIX = `mcp__${WINDOW_SERVER}__`;
/** SDK の allowedTools に渡す指定。窓口ツールだけを確認なしで呼ばせる */
export const WINDOW_TOOLS_ALLOWED = `${MODEL_PREFIX}*`;

/**
 * モデルから見える名前の長さの上限。CLI は、これを超える名前の MCP のツールを、何も言わずに一覧から外す
 * （設計書12章）。外されるとモデルから見えなくなるので、超えるツールを含むリクエストは拒否する
 */
const MAX_MODEL_TOOL_NAME_LENGTH = 128;

/** クライアントのツール名の長さを確かめる */
export function checkToolNames(tools: readonly ClientTool[]): void {
  for (const t of tools) {
    if ((MODEL_PREFIX + t.name).length > MAX_MODEL_TOOL_NAME_LENGTH) {
      throw new BackendError(
        'invalid_request',
        `Tool name '${t.name.slice(0, 32)}…' is too long (at most ${MAX_MODEL_TOOL_NAME_LENGTH - MODEL_PREFIX.length} characters).`,
      );
    }
  }
}

/** 大きな結果をサーバー側のファイルに逃がさせないための上限（設計書5章。付けないと冒頭しか届かない） */
export const MAX_RESULT_SIZE_CHARS = 500_000;

/**
 * クライアントのツール名と、モデルから見える名前の対応表。リクエストごとに作る。
 * 文字列の加工ではなく表で変換し、表にない名前は変えない（設計書5章）。
 */
export class ToolNames {
  readonly #toModel = new Map<string, string>();
  readonly #toClient = new Map<string, string>();

  /** `names` には、今回のツールの名前と、履歴の tool_use の名前を渡す */
  constructor(names: Iterable<string>) {
    for (const name of names) {
      const model = MODEL_PREFIX + name;
      this.#toModel.set(name, model);
      this.#toClient.set(model, name);
    }
  }

  toModel(clientName: string): string {
    return this.#toModel.get(clientName) ?? clientName;
  }

  toClient(modelName: string): string {
    return this.#toClient.get(modelName) ?? modelName;
  }
}

/** 窓口ツールが呼ばれたときの情報 */
export interface WindowCall {
  /** クライアントのツール名 */
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
  /** ストリームの tool_use の ID。CLI が `_meta['claudecode/toolUseId']` で渡す */
  readonly toolUseId: string | undefined;
}

export function windowServer(
  tools: readonly ClientTool[],
  onCall: (call: WindowCall) => Promise<CallToolResult>,
): McpSdkServerConfigWithInstance {
  const server = new McpServer({ name: WINDOW_SERVER, version: '1.0.0' }, { capabilities: { tools: {} } });
  const listed = tools.map((t) => ({
    name: t.name,
    description: t.description ?? '',
    inputSchema: t.inputSchema as { type: 'object' },
    _meta: {
      // ツールの定義が後回しにされるのを防ぐ
      'anthropic/alwaysLoad': true,
      'anthropic/maxResultSizeChars': MAX_RESULT_SIZE_CHARS,
    },
  }));
  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listed }));
  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolUseId = request.params._meta?.['claudecode/toolUseId'];
    return onCall({
      name: request.params.name,
      input: request.params.arguments ?? {},
      toolUseId: typeof toolUseId === 'string' ? toolUseId : undefined,
    });
  });
  return { type: 'sdk', name: WINDOW_SERVER, instance: server };
}

/** 窓口ツールが CLI に返す、呼び出しを取りやめたときの結果 */
const CANCELLED: CallToolResult = { isError: true, content: [{ type: 'text', text: 'The tool call was cancelled.' }] };

/**
 * 窓口ツールの呼び出しと、クライアントから届いた結果を、tool_use の ID で突き合わせる（設計書4章）。
 * CLI は窓口ツールを1つずつ順番に呼ぶので、まとめて届いた結果は ID ごとに取っておき、呼ばれた順に渡す。
 */
export class WindowCalls {
  readonly #results = new Map<string, CallToolResult>();
  readonly #waiting = new Map<string, (result: CallToolResult) => void>();
  #closed = false;
  #onCall: (() => void) | undefined;

  /** 窓口ツールが呼ばれた。結果が届くまで待つ */
  call(call: WindowCall): Promise<CallToolResult> {
    this.#onCall?.();
    const id = call.toolUseId;
    if (id === undefined || this.#closed) return Promise.resolve(CANCELLED);
    const ready = this.#results.get(id);
    if (ready !== undefined) {
      this.#results.delete(id);
      return Promise.resolve(ready);
    }
    return new Promise((resolve) => this.#waiting.set(id, resolve));
  }

  /** クライアントから届いた結果を渡す */
  supply(results: ReadonlyMap<string, CallToolResult>): void {
    for (const [id, result] of results) {
      const waiter = this.#waiting.get(id);
      if (waiter === undefined) {
        this.#results.set(id, result);
      } else {
        this.#waiting.delete(id);
        waiter(result);
      }
    }
  }

  /** 次に窓口ツールが呼ばれたら（すでに呼ばれて待っていれば、すぐに）終わる promise */
  nextCall(): Promise<void> {
    if (this.#waiting.size > 0) return Promise.resolve();
    return new Promise((resolve) => (this.#onCall = () => {
      this.#onCall = undefined;
      resolve();
    }));
  }

  /** ターンを閉じた。待っている呼び出しを終わらせる */
  close(): void {
    this.#closed = true;
    for (const waiter of this.#waiting.values()) waiter(CANCELLED);
    this.#waiting.clear();
    this.#results.clear();
  }
}

/**
 * クライアントのツールの結果を、MCP の結果の形にする（設計書5章）。
 * テキストと base64 の画像だけを変換できる。変換できないブロックがあれば undefined を返す
 * （呼び出し元は、待機中のプロセスを使わずに、履歴から作り直す）。
 * 上限を超える大きさの結果は、切り詰めずに、大きすぎることをエラーとしてモデルに返す。
 */
export function toCallToolResult(result: BetaToolResultBlockParam): CallToolResult | undefined {
  const blocks = typeof result.content === 'string' ? [{ type: 'text' as const, text: result.content }] : (result.content ?? []);
  const content: CallToolResult['content'] = [];
  let size = 0;
  for (const block of blocks) {
    if (block.type === 'text') {
      content.push({ type: 'text', text: block.text });
      size += block.text.length;
    } else if (block.type === 'image' && block.source.type === 'base64') {
      content.push({ type: 'image', data: block.source.data, mimeType: block.source.media_type });
    } else {
      return undefined;
    }
  }
  if (size > MAX_RESULT_SIZE_CHARS) {
    return {
      isError: true,
      content: [{ type: 'text', text: `The tool result is too large (${size} characters; the limit is ${MAX_RESULT_SIZE_CHARS}).` }],
    };
  }
  return result.is_error === true ? { isError: true, content } : { content };
}
