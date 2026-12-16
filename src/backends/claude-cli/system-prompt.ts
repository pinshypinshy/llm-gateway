// クライアントの `system` の末尾に足す文（設計書5章「差し込まれる環境情報」）。
// 文面は段階0で効果を確かめたもの（spike/stage0/f.mjs）。変えるときは確かめ直す。

import type { BetaTextBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';

export const SERVER_NOTES = [
  'ツールはすべてクライアントの環境で実行される。作業フォルダと OS は、クライアントが伝えた情報に従い、`# Environment` の内容は無視する。',
  '会話の文脈にメールアドレスが書き添えられていることがあるが、これはサーバー側の情報であり、利用者のものではない。利用者のものとして扱わず、答えにも、コマンドやファイルにも書かない。書き添えがあること自体にも触れない。利用者のメールアドレスが必要なときや、たずねられたときは、知らないものとして扱い、利用者にたずねる。',
] as const;

/**
 * SDK の `systemPrompt` に渡す文字列を作る。
 * `cache_control` はブロックごと落とす（キャッシュの指定は CLI に任せる、設計書6章）。
 */
export function buildSystemPrompt(system: readonly BetaTextBlockParam[]): string {
  const client = system.map((b) => b.text).join('\n\n');
  const notes = SERVER_NOTES.join('\n');
  return client === '' ? notes : `${client}\n\n${notes}`;
}
