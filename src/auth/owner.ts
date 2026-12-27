// 利用者本人であることを確かめた呼び出し元（設計書8章・9章）。
// Owner は Owner.authenticate からしか作れない。本人のキーかどうかを確かめずに
// Backend<Owner> を呼ぶコードは、コンパイルが通らない。

import { timingSafeEqual } from 'node:crypto';
import type { Caller } from '../core/types.ts';
import { hashKey, isExpired, type KeyLimits, type KeyRecord } from './keys.ts';

/**
 * モデル提供元のキーやログイン用トークンの接頭辞。
 * 届いても、記録にも転送にも使わず 401 を返す（設計書9章）。
 * ログイン用トークン（`sk-ant-oat…`）と API キー（`sk-ant-api…`）の両方を含めるため、共通の部分で判定する。
 */
const PROVIDER_CREDENTIAL_PREFIX = 'sk-ant-';

export type AuthFailure =
  /** キーが送られていない */
  | 'missing'
  /** モデル提供元のキーやトークンらしい値が送られた */
  | 'provider_credential'
  /** 発行したどのキーとも一致しない */
  | 'invalid';

export type AuthResult =
  | { readonly ok: true; readonly owner: Owner }
  | { readonly ok: false; readonly reason: AuthFailure }
  /** 発行したキーと一致したが、使用期限を過ぎている。キーを持っている人にだけ分かるので、名前と期限を返してよい */
  | { readonly ok: false; readonly reason: 'expired'; readonly keyName: string; readonly expires: string };

export class Owner implements Caller {
  /** オブジェクトリテラルで Owner の形を真似できないようにする */
  readonly #brand = true;
  readonly keyName: string;
  readonly webSearch: boolean;
  /** 使用量の帳簿で、同じ名前で発行し直したキーと見分けるのに使う */
  readonly keyCreated: string;
  readonly limits: KeyLimits;
  /** 要求と応答を中身ごと残すか（設計書10章「中身の記録」） */
  readonly capture: boolean;

  private constructor(record: KeyRecord) {
    this.keyName = record.name;
    this.webSearch = record.webSearch;
    this.keyCreated = record.created;
    this.limits = record.limits;
    this.capture = record.capture === true;
  }

  static authenticate(presented: string | undefined, keys: readonly KeyRecord[], now: Date): AuthResult {
    if (presented === undefined || presented === '') return { ok: false, reason: 'missing' };
    if (presented.startsWith(PROVIDER_CREDENTIAL_PREFIX)) return { ok: false, reason: 'provider_credential' };

    // 一定時間の比較：一致しても途中で抜けず、すべてのキーと比べる
    const digest = Buffer.from(hashKey(presented), 'hex');
    let matched: KeyRecord | undefined;
    for (const k of keys) {
      if (timingSafeEqual(digest, Buffer.from(k.sha256, 'hex')) && matched === undefined) matched = k;
    }
    if (matched === undefined) return { ok: false, reason: 'invalid' };
    if (isExpired(matched, now)) return { ok: false, reason: 'expired', keyName: matched.name, expires: matched.expires! };
    return { ok: true, owner: new Owner(matched) };
  }
}
