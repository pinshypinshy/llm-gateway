// 同時に動かすターンの数の上限（設計書9章「負荷の制限」）。
// 段階2では、上限に達したときにいちばん古い待機中のターンを閉じる処理を、ここに足す（設計書4章）。

export class TurnLimiter {
  readonly #max: number;
  #active = 0;

  constructor(max: number) {
    this.#max = max;
  }

  get active(): number {
    return this.#active;
  }

  /** 枠が取れたら、返す関数を1回だけ呼ぶと枠を返せる。取れなければ undefined */
  tryAcquire(): (() => void) | undefined {
    if (this.#active >= this.#max) return undefined;
    this.#active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#active--;
    };
  }
}
