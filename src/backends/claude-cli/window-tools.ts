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
import type { ClientTool } from '../../core/types.ts';

/** 窓口ツールの MCP サーバーの名前。モデルから見える名前は `mcp__client__<元の名前>` になる */
export const WINDOW_SERVER = 'client';
const MODEL_PREFIX = `mcp__${WINDOW_SERVER}__`;
/** SDK の allowedTools に渡す指定。窓口ツールだけを確認なしで呼ばせる */
export const WINDOW_TOOLS_ALLOWED = `${MODEL_PREFIX}*`;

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
