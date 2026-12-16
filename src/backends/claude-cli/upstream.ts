// CLI の接続先（設計書11章「模擬の API への接続」）。
// 本番は `login`（CLI にログイン済みのプラン）だけを使う。
// `mock` はテストで模擬の API につなぐためのもので、設定ファイルの型からは作れないようにする（区切り4）。

export type Upstream =
  | { readonly kind: 'login' }
  | { readonly kind: 'mock'; readonly baseUrl: string };

/** `mock` のときに CLI に渡すダミーのキー。本物のキーではない */
export const MOCK_API_KEY = 'mock-api-key-not-a-real-key';
