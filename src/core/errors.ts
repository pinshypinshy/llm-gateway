// 裏側が返すエラーの種類（設計書10章）。
// HTTP の状態コードとクライアントに返す文は、HTTP の窓口が種類から決める。

export type BackendErrorKind =
  /** プランの利用上限に達した（429） */
  | 'rate_limited'
  /** 裏側のログインが切れている（503） */
  | 'not_logged_in'
  /** リクエストの内容を裏側が受け付けなかった（400） */
  | 'invalid_request'
  /** それ以外（500） */
  | 'internal';

export class BackendError extends Error {
  readonly kind: BackendErrorKind;

  /**
   * `message` はサーバーの記録用。内部のパスなどを含みうるので、クライアントには返さない。
   * ただし `invalid_request` のときだけは、何が受け付けられなかったかを伝えるため、クライアントに返す。
   * そのため `invalid_request` の文には、内部の情報を入れない。どの種類でも、会話の中身は入れない。
   */
  constructor(kind: BackendErrorKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'BackendError';
    this.kind = kind;
  }
}
