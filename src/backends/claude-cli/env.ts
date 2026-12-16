// CLI に渡す環境変数（設計書5章）。
// サーバーの環境変数は引き継がず、許可したものだけを渡す。
// ANTHROPIC_API_KEY・ANTHROPIC_AUTH_TOKEN・ANTHROPIC_BASE_URL は、`login` のときには決して渡さない。

import { MOCK_API_KEY, type Upstream } from './upstream.ts';

/** サーバーの環境から引き継ぐ名前 */
const INHERITED = ['HOME', 'PATH', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'SHELL'] as const;

export function buildEnv(
  upstream: Upstream,
  source: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of INHERITED) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  // 履歴の要約はクライアントに任せる
  env['DISABLE_AUTO_COMPACT'] = '1';

  if (upstream.kind === 'mock') {
    env['ANTHROPIC_BASE_URL'] = upstream.baseUrl;
    env['ANTHROPIC_API_KEY'] = MOCK_API_KEY;
    // テスト中に、模擬の API 以外へ通信させない
    env['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'] = '1';
  }
  return env;
}
