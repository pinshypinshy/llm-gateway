// 認証の失敗を、接続元ごとに数えて制限する（設計書9章）。
// 直近の一定時間に失敗が上限に達した接続元は、その時間が過ぎるまで受け付けない。
// 接続元をどう判定するか（CF-Connecting-IP を信用するか）は、HTTP の窓口が決める。

export interface FailureLimiterOptions {
  readonly maxFailures: number;
  readonly windowMs: number;
  /** 覚えておく接続元の数の上限。超えたら、いちばん古いものから忘れる */
  readonly maxClients?: number;
  readonly now?: () => number;
}

export class FailureLimiter {
  readonly #maxFailures: number;
  readonly #windowMs: number;
  readonly #maxClients: number;
  readonly #now: () => number;
  /** 接続元ごとの失敗の時刻。Map の順番を、最後に失敗した順として使う */
  readonly #failures = new Map<string, number[]>();

  constructor(options: FailureLimiterOptions) {
    this.#maxFailures = options.maxFailures;
    this.#windowMs = options.windowMs;
    this.#maxClients = options.maxClients ?? 10_000;
    this.#now = options.now ?? Date.now;
  }

  isBlocked(client: string): boolean {
    return this.#recent(client).length >= this.#maxFailures;
  }

  recordFailure(client: string): void {
    const recent = this.#recent(client);
    recent.push(this.#now());
    this.#failures.delete(client);
    this.#failures.set(client, recent);
    while (this.#failures.size > this.#maxClients) {
      const oldest = this.#failures.keys().next().value;
      if (oldest === undefined) break;
      this.#failures.delete(oldest);
    }
  }

  #recent(client: string): number[] {
    const since = this.#now() - this.#windowMs;
    const recent = (this.#failures.get(client) ?? []).filter((t) => t > since);
    if (recent.length === 0) this.#failures.delete(client);
    else this.#failures.set(client, recent);
    return recent;
  }
}
