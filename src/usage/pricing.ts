// トークン数を API の料金に換算する（設計書9章「使用量と上限」）。
// 料金表はコードに持たず、設定（config.toml の [[models]] の price）から受け取る。
// 定額プランの利用枠の計算式は公開されていないので、換算した金額は目安である。

/** 1回のモデルの呼び出しで使ったトークン数 */
export interface CallUsage {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite5m: number;
  readonly cacheWrite1h: number;
  readonly output: number;
}

/** 100万トークンあたりの USD */
export interface Price {
  readonly input: number;
  readonly cacheWrite5m: number;
  readonly cacheWrite1h: number;
  readonly cacheRead: number;
  readonly output: number;
}

export interface ModelPricing {
  readonly base: Price;
  /**
   * 入力（キャッシュの読み書きを含む）が thresholdTokens を超える呼び出しは、全体をこの料金にする。
   * 料金のページでは、Haiku 5.5 がこの形（10万トークン）になっている
   */
  readonly longContext?: { readonly thresholdTokens: number; readonly price: Price };
}

export function promptTokens(u: CallUsage): number {
  return u.input + u.cacheRead + u.cacheWrite5m + u.cacheWrite1h;
}

export function costUsd(pricing: ModelPricing, u: CallUsage): number {
  const lc = pricing.longContext;
  const p = lc !== undefined && promptTokens(u) > lc.thresholdTokens ? lc.price : pricing.base;
  const perToken =
    u.input * p.input +
    u.cacheRead * p.cacheRead +
    u.cacheWrite5m * p.cacheWrite5m +
    u.cacheWrite1h * p.cacheWrite1h +
    u.output * p.output;
  return perToken / 1_000_000;
}
