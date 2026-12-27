// HTTP の窓口（設計書3章・9章・10章）。

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { KeySource } from '../auth/key-source.ts';
import { FailureLimiter } from '../auth/failure-limiter.ts';
import { Owner, type AuthFailure } from '../auth/owner.ts';
import type { Config } from '../config.ts';
import { BackendError } from '../core/errors.ts';
import { TurnPool, type ActiveTurn } from '../core/turn-pool.ts';
import type { Backend, ChatRequest, StreamEvent } from '../core/types.ts';
import { MessageAccumulator } from './accumulate.ts';
import type { CaptureSink } from './capture.ts';
import type { ClientFiles } from './client-files.ts';
import { clientId, presentedKey, type Listener } from './auth.ts';
import { ApiError, fromBackendError, internalError } from './errors.ts';
import { UsageCollector, type Logger, type RequestLog } from './log.ts';
import { measureLayout, measureRequest, parseMessagesRequest, readJsonBody } from './request.ts';
import type { Admission, UsageLedger } from '../usage/ledger.ts';

/** 同時ターン数の上限を超えたときの retry-after（秒） */
const TURN_LIMIT_RETRY_AFTER = 5;
/** イベントが途切れたときに ping を送る間隔（設計書9章） */
const DEFAULT_PING_INTERVAL_MS = 15_000;

export interface AppDeps {
  readonly config: Pick<Config, 'limits' | 'auth' | 'models'>;
  /** リクエストのたびに呼ぶ。キーのファイルの変更は、これを通して反映される */
  readonly keys: KeySource;
  readonly backend: Backend<Owner>;
  readonly logger: Logger;
  /** キーごとの使用量と上限（設計書9章「使用量と上限」）。省略できないので、上限を確かめない窓口は作れない */
  readonly usage: Pick<UsageLedger, 'admit' | 'record'>;
  /** 印を付けたキーの要求と応答の書き出し先（設計書10章「中身の記録」）。省略できないので、印を黙って無視する窓口は作れない */
  readonly capture: CaptureSink;
  /** キーなしで配るセットアップ用のファイル（パス → 中身）。設定に public_url がなければ省略 */
  readonly clientFiles?: ClientFiles;
  readonly pingIntervalMs?: number;
  /** テストで時刻を決めるため */
  readonly now?: () => Date;
}

export type Handler = (req: IncomingMessage, res: ServerResponse) => void;

export interface App {
  /** 受けたポートごとの処理。CF-Connecting-IP を信用するかは、どちらを使うかで決まる */
  handler(listener: Listener): Handler;
}

export function createApp(deps: AppDeps): App {
  const failures = new FailureLimiter({
    maxFailures: deps.config.auth.maxFailures,
    windowMs: deps.config.auth.failureWindowMs,
  });
  const turns = new TurnPool({
    maxTurns: deps.config.limits.maxTurns,
    waitMs: deps.config.limits.toolWaitMs,
    schedule(fn, ms) {
      const timer = setTimeout(fn, ms);
      // 待機中のターンのために、プロセスの終了を止めない
      timer.unref();
      return () => clearTimeout(timer);
    },
    onClose: (reason) => deps.logger({ event: 'warning', code: `waiting_turn_closed_${reason}` }),
  });
  const pingIntervalMs = deps.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
  const now = deps.now ?? (() => new Date());

  async function handle(req: IncomingMessage, res: ServerResponse, listener: Listener): Promise<void> {
    const started = performance.now();
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    // クエリ文字列（?beta=true など）は見ない（設計書3章）
    if (req.method === 'GET' && path === '/healthz') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }
    const clientFile = req.method === 'GET' ? deps.clientFiles?.get(path) : undefined;
    if (clientFile !== undefined) {
      // セットアップの案内とスクリプト。キーなしで返す（設計書10章「クライアントのセットアップ」）
      res.writeHead(200, clientFile.headers);
      res.end(clientFile.body);
      return;
    }

    const log: { -readonly [K in keyof RequestLog]?: RequestLog[K] } = { event: 'request', path };
    let owner: Owner | undefined;
    const captured: Captured = {};
    try {
      owner = await authenticate(req, listener, log);
      log.keyName = owner.keyName;

      if (req.method === 'GET' && path === '/v1/models') {
        sendJson(res, 200, listModels(deps.config.models));
        log.status = 200;
        log.result = 'ok';
      } else if (req.method === 'POST' && path === '/v1/messages') {
        await handleMessages(req, res, owner, log, owner.capture ? captured : undefined);
      } else {
        // /v1/messages/count_tokens もここに来る。Claude Code は文字数での概算に切り替わる（設計書3章）
        throw new ApiError(404, 'not_found_error', 'Not found.');
      }
    } catch (e) {
      const error = toApiError(e, deps.logger);
      log.status = error.status;
      log.result = error.type;
      if (error.rejectReason !== undefined) log.rejectReason = error.rejectReason;
      captured.error = error.toBody();
      if (!res.headersSent) sendError(res, error);
      else res.end();
    } finally {
      const entry: RequestLog = {
        ...(log as RequestLog),
        event: 'request',
        path,
        status: log.status ?? 500,
        result: log.result ?? 'api_error',
        durationMs: Math.round(performance.now() - started),
      };
      deps.logger(entry);
      if (owner?.capture === true && req.method === 'POST' && path === '/v1/messages') {
        deps.capture({
          time: new Date().toISOString(),
          keyName: owner.keyName,
          status: entry.status,
          result: entry.result,
          durationMs: entry.durationMs,
          ...(captured.request === undefined ? {} : { request: captured.request }),
          ...(captured.response === undefined ? {} : { response: partialResult(captured.response) }),
          ...(captured.error === undefined ? {} : { error: captured.error }),
        });
      }
    }
  }

  async function authenticate(req: IncomingMessage, listener: Listener, log: { keyName?: string }): Promise<Owner> {
    const client = clientId(req, listener);
    if (failures.isBlocked(client)) {
      throw new ApiError(429, 'rate_limit_error', 'Too many authentication failures.', Math.ceil(deps.config.auth.failureWindowMs / 1000));
    }
    const result = Owner.authenticate(presentedKey(req), await deps.keys(), now());
    if (result.ok) return result.owner;
    if (result.reason === 'expired') {
      // 期限切れは数えない。期限に気づかずに使い続ける本人のクライアントが、接続元ごと締め出されないようにするため。
      // 発行したキーと一致しているので、キーを当てようとする試みではない
      log.keyName = result.keyName;
      throw new ApiError(401, 'authentication_error', `This API key expired at ${result.expires}.`, undefined, 'key_expired');
    }
    // キーを送ってこなかった要求は数えない。Claude Code は、つながるかを確かめるために、キーなしで /api/hello を何度も呼ぶ。
    // これを数えると、普通に使っているだけで上限に達して締め出される。キーを当てようとする者は必ずキーを送るので、守りは弱まらない
    if (result.reason !== 'missing') failures.recordFailure(client);
    throw new ApiError(401, 'authentication_error', AUTH_MESSAGES[result.reason]);
  }

  async function handleMessages(
    req: IncomingMessage,
    res: ServerResponse,
    owner: Owner,
    log: { -readonly [K in keyof RequestLog]?: RequestLog[K] },
    captured: Captured | undefined,
  ): Promise<void> {
    const raw = await readJsonBody(req, deps.config.limits.maxBodyBytes);
    if (captured !== undefined) {
      captured.request = raw;
      captured.response = new MessageAccumulator();
    }
    // 断る要求でも大きさは残すので、検査の前に数える
    const size = measureRequest(raw);
    if (size !== undefined) log.size = size;
    const layout = measureLayout(raw);
    if (layout !== undefined) log.layout = layout;
    const parsed = parseMessagesRequest(raw);
    log.model = parsed.model;
    log.stream = parsed.stream;
    const route = deps.config.models.find((m) => m.id === parsed.model);
    if (route === undefined) throw new ApiError(404, 'not_found_error', `Model '${parsed.model}' is not available.`);

    // 上限は、作業の途中の続き（ツールの結果）も含めて、どのリクエストでも確かめる（設計書9章「使用量と上限」）
    const usageKey = { name: owner.keyName, created: owner.keyCreated, limits: owner.limits };
    const admission = deps.usage.admit(usageKey, now());
    if (!admission.ok) throw limitError(admission, now());

    const chat: ChatRequest = {
      ...parsed.chat,
      model: route.model,
      // Web 検索は、許可したキーからの、tools のないリクエストにだけ有効にする（設計書7章）
      webSearch: owner.webSearch && !parsed.hasTools,
    };
    // ツールの結果を待っているターンの続きなら、そのターンに結果を渡して続ける（設計書4章）
    const resumed = await turns.resume(chat, owner.keyName);
    log.resumed = resumed !== undefined;
    const turn = resumed ?? (await turns.start(chat, owner.keyName, () => deps.backend.startTurn(chat, owner)));
    if (turn === undefined) {
      throw new ApiError(429, 'rate_limit_error', 'Too many requests are running.', TURN_LIMIT_RETRY_AFTER);
    }
    const usage = new UsageCollector();
    let outcome: Outcome;
    try {
      outcome = parsed.stream
        ? await streamTurn(res, turn, usage, pingIntervalMs, captured?.response)
        : await respondWhole(res, turn, usage, captured?.response);
    } finally {
      // 失敗や切断で終わったリクエストも、そこまでに使った分を数える
      deps.usage.record(usageKey, now(), route.pricing, usage.calls);
    }
    log.usage = usage.usage;
    log.toolUses = usage.toolUses;
    log.status = outcome === 'aborted' ? 499 : 200;
    log.result = outcome;
  }

  return {
    handler(listener) {
      return (req, res) => {
        handle(req, res, listener).catch(() => {
          // handle の中ですべて処理している。ここに来るのは応答を書けなかったときだけ
          res.destroy();
        });
      };
    },
  };
}

function limitError(admission: Extract<Admission, { ok: false }>, at: Date): ApiError {
  const window = admission.window === 'five_hour' ? '5-hour' : 'weekly';
  const retryAfter = Math.max(1, Math.ceil((admission.resetsAt.getTime() - at.getTime()) / 1000));
  return new ApiError(
    429,
    'rate_limit_error',
    `This key has reached its ${window} usage limit. It resets at ${admission.resetsAt.toISOString()}.`,
    retryAfter,
  );
}

const AUTH_MESSAGES: Record<AuthFailure, string> = {
  missing: 'An API key is required.',
  provider_credential: 'Use a key issued by this server, not a credential of the model provider.',
  invalid: 'The API key is not valid.',
};

type Outcome = 'ok' | 'aborted';

/** 中身の記録のために、1つの要求の間だけ持っておくもの */
interface Captured {
  request?: unknown;
  response?: MessageAccumulator;
  error?: unknown;
}

/** 始まる前に終わったときは、まとめるものがない */
function partialResult(acc: MessageAccumulator): unknown {
  try {
    return acc.result();
  } catch {
    return undefined;
  }
}

/**
 * ストリームで返す。ヘッダーは最初のイベントか ping まで送らない。
 * 始まる前の失敗（ログイン切れなど）を、状態コード付きで返せるようにするため。
 */
async function streamTurn(
  res: ServerResponse,
  turn: ActiveTurn,
  usage: UsageCollector,
  pingIntervalMs: number,
  acc: MessageAccumulator | undefined,
): Promise<Outcome> {
  let aborted = false;
  const onClose = (): void => {
    if (res.writableEnded) return;
    // 応答を流している途中の切断は、ターンを中断する（設計書4章）
    aborted = true;
    void turn.abort();
  };
  res.on('close', onClose);

  let lastWrite = performance.now();
  const ensureHeaders = (): void => {
    if (res.headersSent) return;
    // Tunnel は text/event-stream でない応答をまとめてから送るので、必ず付ける（設計書9章）
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
  };
  const write = (type: string, data: unknown): void => {
    ensureHeaders();
    res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    lastWrite = performance.now();
  };
  const ping = setInterval(() => {
    if (performance.now() - lastWrite >= pingIntervalMs) write('ping', { type: 'ping' });
  }, Math.max(10, Math.floor(pingIntervalMs / 3)));

  try {
    for await (const event of turn.response()) {
      usage.push(event);
      acc?.push(event);
      write(event.type, event);
    }
    res.end();
    return 'ok';
  } catch (e) {
    if (aborted) return 'aborted';
    if (!res.headersSent) throw e;
    // ストリームが始まった後は error イベントで送る（設計書10章）
    const error = toApiError(e);
    write('error', error.toBody());
    res.end();
    throw error;
  } finally {
    clearInterval(ping);
    res.off('close', onClose);
  }
}

async function respondWhole(
  res: ServerResponse,
  turn: ActiveTurn,
  usage: UsageCollector,
  captureAcc: MessageAccumulator | undefined,
): Promise<Outcome> {
  let aborted = false;
  const onClose = (): void => {
    if (res.writableEnded) return;
    aborted = true;
    void turn.abort();
  };
  res.on('close', onClose);
  const acc = captureAcc ?? new MessageAccumulator();
  try {
    for await (const event of turn.response() as AsyncIterable<StreamEvent>) {
      usage.push(event);
      acc.push(event);
    }
    sendJson(res, 200, acc.result());
    return 'ok';
  } catch (e) {
    if (aborted) return 'aborted';
    throw e;
  } finally {
    res.off('close', onClose);
  }
}

function listModels(models: Config['models']): unknown {
  const data = models.map((m) => ({
    type: 'model',
    id: m.id,
    display_name: m.id,
    created_at: '1970-01-01T00:00:00Z',
  }));
  return { data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null };
}

function toApiError(e: unknown, logger?: Logger): ApiError {
  if (e instanceof ApiError) return e;
  if (e instanceof BackendError) return fromBackendError(e.kind, e.kind === 'invalid_request' ? e.message : undefined);
  // 思いがけない失敗。中身（パスなどを含みうる）は記録にもクライアントにも出さない
  logger?.({ event: 'warning', code: 'unexpected_error' });
  return internalError();
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function sendError(res: ServerResponse, error: ApiError): void {
  if (error.retryAfter !== undefined) res.setHeader('retry-after', String(error.retryAfter));
  sendJson(res, error.status, error.toBody());
}
