// ChatRequest から SDK の起動設定を作る（設計書5章）。

import type { Options, ThinkingConfig } from '@anthropic-ai/claude-agent-sdk';
import type { BetaThinkingConfigParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { BackendError } from '../../core/errors.ts';
import type { ChatRequest } from '../../core/types.ts';
import { buildEnv } from './env.ts';
import { buildSystemPrompt } from './system-prompt.ts';
import type { Upstream } from './upstream.ts';

/** 題名を作るための、別のモデルの呼び出しをさせないための固定の題名 */
const TITLE = 'llm-gateway';

export interface LaunchContext {
  readonly upstream: Upstream;
  /** CLI の作業フォルダ（サーバー専用の空フォルダ） */
  readonly cwd: string;
  readonly abortController: AbortController;
}

export function buildOptions(request: ChatRequest, ctx: LaunchContext): Options {
  // サーバー側で実行できるツールは、許可したときの WebSearch だけ。
  // 段階1には窓口ツールがないので、mcpServers は渡さない。
  const tools = request.webSearch ? ['WebSearch'] : [];
  const options: Options = {
    model: request.model,
    systemPrompt: buildSystemPrompt(request.system),
    tools,
    allowedTools: tools,
    strictMcpConfig: true,
    settingSources: [],
    skills: [],
    permissionPrompts: 'none',
    verbatimPrompts: true,
    includePartialMessages: true,
    title: TITLE,
    cwd: ctx.cwd,
    env: buildEnv(ctx.upstream),
    abortController: ctx.abortController,
  };
  if (request.thinking !== undefined) options.thinking = toSdkThinking(request.thinking);
  if (request.effort !== undefined) options.effort = request.effort;
  return options;
}

/**
 * Messages API の `thinking` を SDK の形に変える。
 * SDK に対応する形がない指定は、無視すると意味が変わるので拒否する（設計書3章）。
 */
export function toSdkThinking(thinking: BetaThinkingConfigParam): ThinkingConfig {
  if (thinking.type === 'disabled') return { type: 'disabled' };
  if (thinking.type === 'between_tools') {
    throw new BackendError('invalid_request', "thinking.type 'between_tools' is not supported");
  }
  if (thinking.block_binding != null && Object.keys(thinking.block_binding).length > 0) {
    throw new BackendError('invalid_request', 'thinking.block_binding is not supported');
  }
  if (thinking.display === 'updates') {
    throw new BackendError('invalid_request', "thinking.display 'updates' is not supported");
  }
  const display = thinking.display ?? undefined;
  if (thinking.type === 'adaptive') {
    return display === undefined ? { type: 'adaptive' } : { type: 'adaptive', display };
  }
  return display === undefined
    ? { type: 'enabled', budgetTokens: thinking.budget_tokens }
    : { type: 'enabled', budgetTokens: thinking.budget_tokens, display };
}
