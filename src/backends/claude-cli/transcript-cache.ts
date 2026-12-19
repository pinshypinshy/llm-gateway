// 6章の控え：CLI が書いた記録を取っておき、次のリクエストで使い回す。
// CLI は API に送るとき、履歴に情報（環境、日付など）を書き添える。クライアントの履歴から組み立て直すと
// この書き添えがなくなり、プロンプトキャッシュが履歴の部分に効かない（設計書12章）。
//
// 控えは速くするためだけに使う。正しい履歴は、クライアントが送ってきた1つだけであり、
// 一致したメッセージまでしか控えを使わないので、外れても遅くなるだけで内容は変わらない。
// メモリだけに置き、ディスクには書かない。

import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import { buildTranscript, CLIENT_SYSTEM_ATTACHMENT, type NormalizedMessage, type TranscriptContext } from './transcript.ts';

/** CLI が API に頼むキャッシュの保持時間が1時間なので、それより長く取っておいても使い回せない */
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const DEFAULT_MAX_COPIES = 32;

interface Copy {
  /** CLI が書いた記録（読み込ませたものを含む） */
  readonly entries: readonly SessionStoreEntry[];
  /** 記録から取り出した会話のメッセージ。比べるための形 */
  readonly conversation: readonly string[];
  /** conversation の各メッセージの、最後の記録の entries での位置 */
  readonly ends: readonly number[];
  expiresAt: number;
}

export interface PreparedHistory {
  /** CLI に読み込ませる記録。セッション ID は、このターンのものに書き換えてある */
  readonly entries: SessionStoreEntry[];
  /** 控えから使ったメッセージの数（0 なら全部を組み立て直した） */
  readonly reusedMessages: number;
}

export class TranscriptCache {
  readonly #ttlMs: number;
  readonly #maxCopies: number;
  readonly #now: () => number;
  /** 古い順。使った控えは後ろに移す */
  #copies: Copy[] = [];

  constructor(options: { ttlMs?: number; maxCopies?: number; now?: () => number } = {}) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#maxCopies = options.maxCopies ?? DEFAULT_MAX_COPIES;
    this.#now = options.now ?? Date.now;
  }

  get size(): number {
    this.#expire();
    return this.#copies.length;
  }

  /**
   * 履歴（最後の入力を除いたもの）を、CLI に読み込ませる記録にする。
   * 控えのうち、頭からいちばん長く一致するものを使い、残りだけを組み立てる。
   */
  prepare(history: readonly NormalizedMessage[], ctx: TranscriptContext): PreparedHistory {
    this.#expire();
    const wanted = history.map(messageKey);
    let best: { copy: Copy; matched: number } | undefined;
    for (const copy of this.#copies) {
      const matched = commonPrefix(wanted, copy.conversation);
      // 同じ長さなら、新しいもの（後ろにあるもの）を選ぶ
      if (matched > 0 && (best === undefined || matched >= best.matched)) best = { copy, matched };
    }
    if (best === undefined) {
      return { entries: buildTranscript(history, ctx), reusedMessages: 0 };
    }

    const end = best.copy.ends[best.matched - 1] ?? -1;
    const reused = best.copy.entries.slice(0, end + 1).map((e) => withSession(e, ctx.sessionId));
    const lastUuid = [...reused].reverse().find((e) => typeof e.uuid === 'string')?.uuid ?? null;
    const rest = buildTranscript(history.slice(best.matched), { ...ctx, parentUuid: lastUuid });
    best.copy.expiresAt = this.#now() + this.#ttlMs;
    return { entries: [...reused, ...rest], reusedMessages: best.matched };
  }

  /**
   * ターンが正常に終わったら、読み込ませた記録と、CLI が書き足した記録を控えにする。
   * 前の控えを全部含むものなら、前の控えは要らなくなるので消す。
   *
   * `afterInput` は、読み込ませた記録の末尾のうち、入力より後ろにある system のメッセージの数。
   * CLI は、記録の末尾の attachment を、入力のあとに置いて API に送る（設計書6章）。控えでは、実際の順に並べ直す。
   */
  remember(loaded: readonly SessionStoreEntry[], appended: readonly SessionStoreEntry[], afterInput = 0): void {
    this.#expire();
    const seen = new Set(loaded.map((e) => e.uuid).filter((u) => u !== undefined));
    const added = appended.filter((e) => e.uuid === undefined || !seen.has(e.uuid));
    const entries = afterInput === 0 ? [...loaded, ...added] : moveAfterInput(loaded, added, afterInput);
    if (entries === undefined) return;
    const { conversation, ends } = extractConversation(entries);
    if (conversation.length === 0) return;

    this.#copies = this.#copies.filter((c) => commonPrefix(c.conversation, conversation) < c.conversation.length);
    this.#copies.push({ entries, conversation, ends, expiresAt: this.#now() + this.#ttlMs });
    while (this.#copies.length > this.#maxCopies) this.#copies.shift();
  }

  #expire(): void {
    const now = this.#now();
    this.#copies = this.#copies.filter((c) => c.expiresAt > now);
  }
}

/**
 * 読み込ませた記録の末尾の `count` 個を、CLI が書いた入力の記録のすぐ後ろに移し、つなぎ（parentUuid）を直す。
 * 入力の記録が見つからなければ undefined（控えにしない）
 */
function moveAfterInput(
  loaded: readonly SessionStoreEntry[],
  added: readonly SessionStoreEntry[],
  count: number,
): SessionStoreEntry[] | undefined {
  const moved = loaded.slice(-count);
  const base = loaded.slice(0, -count);
  const at = added.findIndex((e) => e.type === 'user' && e['isMeta'] !== true);
  const input = added[at];
  const first = moved[0];
  if (input === undefined || first === undefined || input.uuid === undefined) return undefined;
  const relinked: SessionStoreEntry[] = [{ ...input, parentUuid: first['parentUuid'] ?? null }];
  let parent = input.uuid;
  for (const e of moved) {
    relinked.push({ ...e, parentUuid: parent });
    parent = e.uuid ?? parent;
  }
  const rest = added.slice(at + 1).map((e) => (e['parentUuid'] === input.uuid ? { ...e, parentUuid: parent } : e));
  return [...base, ...added.slice(0, at), ...relinked, ...rest];
}

function withSession(entry: SessionStoreEntry, sessionId: string): SessionStoreEntry {
  return 'sessionId' in entry ? { ...entry, sessionId } : entry;
}

function commonPrefix(a: readonly string[], b: readonly string[]): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

/**
 * 記録から、会話のメッセージだけを取り出す。
 * - CLI が書き添えた記録（attachment など）と、本流でない記録（isSidechain）は除く
 * - 1つの応答が複数の記録に分かれていることがあるので、同じ役割が続いたらまとめる（normalizeHistory と同じ）
 */
export function extractConversation(entries: readonly SessionStoreEntry[]): { conversation: string[]; ends: number[] } {
  const messages: NormalizedMessage[] = [];
  const ends: number[] = [];
  entries.forEach((e, index) => {
    if (e['isSidechain'] === true) return;
    // クライアントの system のメッセージ（自分で書いた attachment）は、会話のメッセージとして扱う
    const attachment = e['attachment'] as { type?: unknown } | undefined;
    if (e.type === 'attachment' && attachment?.type === CLIENT_SYSTEM_ATTACHMENT) {
      const rendered = e['rendered'] as { content?: unknown }[] | undefined;
      const text = rendered?.[0]?.content;
      if (typeof text !== 'string') return;
      messages.push({ role: 'system', content: [{ type: 'text', text }] });
      ends.push(index);
      return;
    }
    if ((e.type !== 'user' && e.type !== 'assistant') || e['isMeta'] === true) return;
    const message = e['message'] as { role?: string; content?: unknown } | undefined;
    if (message === undefined) return;
    const role = e.type;
    const content = (typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : Array.isArray(message.content) ? message.content : []) as NormalizedMessage['content'];
    const prev = messages.at(-1);
    if (prev !== undefined && prev.role === role) {
      // role が同じなので、system ではない
      (prev.content as unknown[]).push(...content);
      ends[ends.length - 1] = index;
    } else {
      messages.push({ role, content: [...content] });
      ends.push(index);
    }
  });
  return { conversation: messages.map(messageKey), ends };
}

/** 比べるための形。cache_control と、値のない項目は、意味を変えないので除く */
function messageKey(m: NormalizedMessage): string {
  return JSON.stringify([m.role, m.content.map(canonical)]);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== 'object' || value === null) return value;
  const record = value as Record<string, unknown>;
  // ツールの結果：CLI は中身をテキストのブロックの配列で書き、is_error: false を書かない。
  // クライアントは文字列で送り、is_error: false を付けることがある。どちらも意味は同じなのでそろえる
  const isToolResult = record['type'] === 'tool_result';
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    let v = record[key];
    if (isToolResult && key === 'content' && typeof v === 'string') v = [{ type: 'text', text: v }];
    if (isToolResult && key === 'is_error' && v === false) continue;
    if (key === 'cache_control' || v === null || v === undefined) continue;
    if (key === 'citations' && Array.isArray(v) && v.length === 0) continue;
    out[key] = canonical(v);
  }
  return out;
}
