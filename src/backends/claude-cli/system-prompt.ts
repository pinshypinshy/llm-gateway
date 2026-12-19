// クライアントの `system` の末尾に足す文（設計書5章「差し込まれる環境情報」）。
// メールアドレスの文は、段階0で効果を確かめたもの（spike/stage0/f.mjs）。変えるときは確かめ直す。
// 環境情報の文は、段階2で直した（クライアントの Claude Code も `# Environment` を送ってくるため。設計書5章・12章）。

import type { BetaTextBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';

/**
 * サーバーの環境情報を無視させる文。クライアントも `# Environment` という見出しで自分の環境を伝えてくるので、
 * 見出しではなく、サーバーの作業フォルダのパスで見分けさせる。
 */
export function environmentNote(serverCwd: string): string {
  return `ツールはすべてクライアントの環境で実行される。作業フォルダと OS は、クライアントが伝えた情報に従う。作業フォルダが ${serverCwd} と書かれた環境情報は、このサーバーのものであり、利用者の環境ではない。その内容は無視し、答えでも、その内容や、クライアントの情報との食い違いに触れない。`;
}

export const SERVER_NOTES = [
  '会話の文脈にメールアドレスが書き添えられていることがあるが、これはサーバー側の情報であり、利用者のものではない。利用者のものとして扱わず、答えにも、コマンドやファイルにも書かない。書き添えがあること自体にも触れない。利用者のメールアドレスが必要なときや、たずねられたときは、知らないものとして扱い、利用者にたずねる。',
] as const;

/**
 * SDK の `systemPrompt` に渡す文字列を作る。
 * `cache_control` はブロックごと落とす（キャッシュの指定は CLI に任せる、設計書6章）。
 */
export function buildSystemPrompt(system: readonly BetaTextBlockParam[], serverCwd: string): string {
  const client = system.map((b) => b.text).join('\n\n');
  const notes = [environmentNote(serverCwd), ...SERVER_NOTES].join('\n');
  return client === '' ? notes : `${client}\n\n${notes}`;
}
