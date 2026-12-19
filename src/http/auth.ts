// HTTP での認証（設計書9章）：キーの取り出しと、接続元の判定。

import type { IncomingMessage } from 'node:http';

/** どちらのポートで受けたか。CF-Connecting-IP を信用するかは、これだけで決まる */
export type Listener = 'direct' | 'tunnel';

/**
 * `x-api-key` と `Authorization: Bearer` の両方を受け付ける。
 * 両方あって値が違うときは、どちらを使うべきか決められないので、キーがないものとして扱う。
 */
export function presentedKey(req: IncomingMessage): string | undefined {
  const apiKey = single(req.headers['x-api-key']);
  const auth = single(req.headers['authorization']);
  const token = auth !== undefined && /^Bearer /i.test(auth) ? auth.slice(7).trim() : undefined;
  const bearer = token === '' ? undefined : token;
  if (apiKey !== undefined && bearer !== undefined && apiKey !== bearer) return undefined;
  return apiKey ?? bearer;
}

/** 認証の失敗を数えるための接続元 */
export function clientId(req: IncomingMessage, listener: Listener): string {
  if (listener === 'tunnel') {
    const cf = single(req.headers['cf-connecting-ip']);
    if (cf !== undefined && cf !== '') return `cf:${cf}`;
  }
  return `socket:${req.socket.remoteAddress ?? 'unknown'}`;
}

/** 空の値は、送られていないものとして扱う */
function single(v: string | string[] | undefined): string | undefined {
  const value = Array.isArray(v) ? v[0] : v;
  return value === undefined || value.trim() === '' ? undefined : value;
}
