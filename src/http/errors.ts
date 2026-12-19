// クライアントに返すエラー（設計書10章）。Messages API と同じ形にする。
// 内部のパスやスタックトレースは返さない。返す文は、ここで決めた固定の文だけにする。

import type { BackendErrorKind } from '../core/errors.ts';

export type ApiErrorType =
  | 'invalid_request_error'
  | 'authentication_error'
  | 'not_found_error'
  | 'request_too_large'
  | 'rate_limit_error'
  | 'api_error';

export class ApiError extends Error {
  readonly status: number;
  readonly type: ApiErrorType;
  /** 秒の整数。429 のときに retry-after で返す */
  readonly retryAfter: number | undefined;
  /** 記録に残してよい、断った理由。本文の検査（request.ts）で作ったものだけに付ける */
  readonly rejectReason: string | undefined;

  constructor(status: number, type: ApiErrorType, message: string, retryAfter?: number, rejectReason?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.type = type;
    this.retryAfter = retryAfter;
    this.rejectReason = rejectReason;
  }

  toBody(): { type: 'error'; error: { type: ApiErrorType; message: string } } {
    return { type: 'error', error: { type: this.type, message: this.message } };
  }
}

export function fromBackendError(kind: BackendErrorKind, detail?: string): ApiError {
  switch (kind) {
    case 'rate_limited':
      return new ApiError(429, 'rate_limit_error', 'The server has reached the usage limit of its plan.');
    case 'not_logged_in':
      return new ApiError(503, 'api_error', 'The server is not logged in to its model provider.');
    case 'invalid_request':
      // detail は裏側が決めた固定の文で、会話の中身や内部のパスを含まない
      return new ApiError(400, 'invalid_request_error', detail ?? 'The request is not supported.');
    case 'internal':
      return new ApiError(500, 'api_error', 'Internal server error.');
  }
}

export const internalError = (): ApiError => new ApiError(500, 'api_error', 'Internal server error.');
