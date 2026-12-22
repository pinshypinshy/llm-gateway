// 記録の型（設計書10章）。
// 残すもの：日時、キーの名前、モデル、所要時間、トークン数（キャッシュから読んだ数を含む）、ツールの回数、結果。
// 残さないもの：会話の中身、ツールの入力と結果、キー。
// この型にない項目は書けないので、中身を誤って書くことを型で防ぐ。
// 書き出し先（標準出力など）は、core の外で決める。

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

export interface RequestLog {
  readonly event: 'request';
  readonly path: string;
  readonly status: number;
  readonly keyName?: string;
  readonly model?: string;
  readonly stream?: boolean;
  readonly durationMs: number;
  readonly usage?: Usage;
  readonly toolUses?: number;
  /** ツールの結果を待っていたターンの続きとして処理したか */
  readonly resumed?: boolean;
  /** ok、エラーの種類、aborted（クライアントの切断）のどれか */
  readonly result: string;
  /**
   * 本文の検査で断ったときの理由（「Field 'x' is not supported.」など）。llm-gateway の検査が作る文だけで、
   * 会話の中身は入らない。クライアントが何を送ってきて断られたかを、あとから調べるため（設計書10章「記録」）
   */
  readonly rejectReason?: string;
  /** 要求の大きさの内訳。数だけで、中身や名前は入らない */
  readonly size?: RequestSize;
  /** キャッシュの区切りの位置と、最後のメッセージの形。数と決まった名前だけで、中身は入らない */
  readonly layout?: RequestLayout;
}

/**
 * クライアントが付けたキャッシュの区切り（cache_control）の位置と、最後のメッセージのブロックの形（設計書10章「記録」）。
 * llm-gateway は cache_control を CLI に渡さないので、クライアントがどこに区切りを置いているかを、あとから比べるため
 */
export interface RequestLayout {
  /** 区切りのある場所。part の中での位置と、そこまでの文字数（part の始めから、JSON にしたときの長さ） */
  readonly breakpoints: readonly CacheBreakpoint[];
  /** 最後のメッセージのブロック。種類と文字数だけ */
  readonly lastMessage?: { readonly role: 'user' | 'assistant' | 'other'; readonly blocks: readonly BlockShape[] };
}

export interface CacheBreakpoint {
  readonly part: 'system' | 'tools' | 'messages';
  /** messages のときの、メッセージの番号（0から） */
  readonly message?: number;
  /** ブロック（tools では、ツール）の番号（0から） */
  readonly block: number;
  /** ttl を書いていない区切りは 5m（API の既定） */
  readonly ttl: '5m' | '1h' | 'other';
  /** part の始めから、この区切りのブロックの終わりまでの文字数 */
  readonly prefixChars: number;
}

export interface BlockShape {
  /** 知らない種類は other にする（クライアントが送る値をそのまま書かない） */
  readonly type: 'text' | 'image' | 'document' | 'thinking' | 'redacted_thinking' | 'tool_use' | 'tool_result' | 'other';
  readonly chars: number;
  readonly cache?: '5m' | '1h' | 'other';
}

/**
 * 要求の大きさの内訳。どの部分（会話・指示・ツール）が大きいかを、あとから調べるため（設計書10章「記録」）。
 * 文字数は、その部分を JSON にしたときの長さ
 */
export interface RequestSize {
  readonly bodyChars: number;
  readonly messages: number;
  readonly messageChars: number;
  readonly systemChars: number;
  readonly tools: number;
  readonly toolChars: number;
}

export interface WarningLog {
  readonly event: 'warning';
  /** 何が起きたかを表す、決まった短い名前 */
  readonly code: string;
}

export interface LifecycleLog {
  readonly event: 'listening' | 'stopping';
  readonly listener?: string;
  readonly port?: number;
}

/** キーのファイルを読み直した。キーの名前は書かない */
export interface KeysLog {
  readonly event: 'keys_reloaded';
  readonly keyCount: number;
}

export type LogEntry = RequestLog | WarningLog | LifecycleLog | KeysLog;

export type Logger = (entry: LogEntry) => void;
