// claude CLI の裏側（設計書8章）。
// Backend<Owner> として実装する予定。Owner は区切り4で auth/ に作り、そのときに型を絞る。

import type { Backend, Caller, ChatRequest, Turn } from '../../core/types.ts';
import { startClaudeCliTurn } from './turn.ts';
import type { Upstream } from './upstream.ts';

export interface ClaudeCliBackendOptions {
  readonly upstream: Upstream;
  /** CLI の作業フォルダ（サーバー専用の空フォルダ） */
  readonly cwd: string;
}

export class ClaudeCliBackend implements Backend<Caller> {
  readonly #options: ClaudeCliBackendOptions;

  constructor(options: ClaudeCliBackendOptions) {
    this.#options = options;
  }

  async startTurn(request: ChatRequest, _caller: Caller): Promise<Turn> {
    return startClaudeCliTurn(request, this.#options);
  }
}
