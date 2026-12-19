// 裏側（Backend）と HTTP の窓口の間で受け渡す型（設計書8章）。
// HTTP のことも、個々の裏側のことも知らない。

// Messages API の型は Beta 版を使う。SDK が流すイベントが Beta 版の型であり、
// クライアントの Claude Code も `?beta=true` で送ってくるため。
import type {
  BetaMessageParam,
  BetaOutputConfig,
  BetaRawMessageStreamEvent,
  BetaTextBlockParam,
  BetaThinkingConfigParam,
  BetaToolResultBlockParam,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';

/** 呼び出し元。どのキーで来たかを表す */
export interface Caller {
  readonly keyName: string;
}

/**
 * Messages API のストリームイベント。
 * `ping` と `error` は HTTP の窓口が足すので、ここには含めない。
 */
export type StreamEvent = BetaRawMessageStreamEvent;

export type Effort = NonNullable<BetaOutputConfig['effort']>;

/**
 * クライアントが定義したツール。クライアント側で実行される（設計書5章「窓口ツールの定義」）。
 * 名前・説明・入力スキーマだけを持ち、Anthropic 側で動くツールは含めない。
 */
export interface ClientTool {
  readonly name: string;
  readonly description?: string;
  /** JSON Schema。裏側はそのまま写して使う */
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** クライアントが送ってきた、ツールの結果 */
export type ToolResult = BetaToolResultBlockParam;

/**
 * HTTP の検証を通った後の、整えたリクエスト。裏側はこれだけを見る。
 * `stream` は HTTP の窓口だけが扱うので含めない。
 */
export interface ChatRequest {
  /** 裏側での実際のモデル名（設定の対応表で変換した後のもの） */
  readonly model: string;
  readonly system: readonly BetaTextBlockParam[];
  /** 会話の全履歴。最後のメッセージが今回の入力になる */
  readonly messages: readonly BetaMessageParam[];
  /** Messages API の形のまま持つ。裏側の形への変換は、それぞれの裏側が行う */
  readonly thinking?: BetaThinkingConfigParam;
  readonly effort?: Effort;
  /** クライアントのツール。空なら、モデルはツールを呼べない */
  readonly tools: readonly ClientTool[];
  /** Web 検索を有効にするか（キーの許可と `tools` の有無から、HTTP の窓口が決める） */
  readonly webSearch: boolean;
}

/** 裏側が1つのターンを処理する。HTTP のことは知らない */
export interface Turn {
  /**
   * Messages API のストリームイベント。ツールの結果待ちに入っても終わらない。
   * 失敗したときは、繰り返しの途中で `BackendError` を投げる。
   */
  readonly events: AsyncIterable<StreamEvent>;
  /**
   * ツールの結果を待っている窓口ツールに、クライアントが送ってきた結果を渡し、続きを始めさせる。
   * 渡せない形（変換できないブロックなど）なら何もせず false を返す。呼び出し元はこのターンを閉じ、履歴から作り直す
   */
  resume(results: readonly ToolResult[]): boolean;
  /** ターンを閉じる。読み手が events を最後まで読まなくても、裏側の後始末まで終えてから返る */
  abort(): Promise<void>;
}

export interface Backend<C extends Caller> {
  startTurn(request: ChatRequest, caller: C): Promise<Turn>;
}
