// claude CLI の裏側（設計書8章）。
// 利用者本人のキーで来たリクエストだけを受け付けるよう、Backend<Owner> として実装する。

import type { Owner } from '../../auth/owner.ts';
import type { Logger } from '../../core/log.ts';
import type { Backend, ChatRequest, Turn } from '../../core/types.ts';
import { TranscriptCache } from './transcript-cache.ts';
import { startClaudeCliTurn } from './turn.ts';
import type { Upstream } from './upstream.ts';

export interface ClaudeCliBackendOptions {
  readonly upstream: Upstream;
  /** CLI の作業フォルダ（サーバー専用の空フォルダ） */
  readonly cwd: string;
  readonly logger?: Logger;
}

export class ClaudeCliBackend implements Backend<Owner> {
  readonly #options: ClaudeCliBackendOptions;
  /** 6章の控え。テストで中身を確かめられるように公開する */
  readonly cache: TranscriptCache;

  constructor(options: ClaudeCliBackendOptions & { readonly cache?: TranscriptCache }) {
    this.#options = options;
    this.cache = options.cache ?? new TranscriptCache();
  }

  async startTurn(request: ChatRequest, _caller: Owner): Promise<Turn> {
    return startClaudeCliTurn(request, { ...this.#options, cache: this.cache });
  }
}
