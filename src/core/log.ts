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
