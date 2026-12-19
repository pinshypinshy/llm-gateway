// 管理の窓口（設計書9章「管理画面からの操作」）。
// Unix ドメインソケット（admin.sock）の上で HTTP を話す。TCP のポートではないので、Tunnel からは届かない。
// ソケットとフォルダは本人だけが使える権限にする。管理画面（server-console）が問い合わせる。
//
//   GET    /keys                  キーの一覧
//   POST   /keys                  発行 { name, webSearch }。キーそのものは、この応答に一度だけ入る
//   DELETE /keys/<名前>            失効
//   PUT    /keys/<名前>/limits     上限の変更 { fiveHourUsd?, weeklyUsd? }（null で上限なし。省略した枠は変えない）
//   GET    /usage                 使用量（サーバーがメモリに持っている最新の値）
//
// 応答の形は、コマンドの --json と同じ（admin/json.ts）。

import { chmod, mkdir, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import { z } from 'zod';
import { addKey, KeyError, readKeyFile, revokeKey, setLimits, writeKeyFile, type KeyErrorCode } from '../auth/keys.ts';
import type { UsageLedger } from '../usage/ledger.ts';
import { keySummary, keyUsageJson, SCHEMA_VERSION, type ErrorCode, type JsonOutput } from './json.ts';

export interface AdminDeps {
  readonly keysPath: string;
  readonly usage: Pick<UsageLedger, 'view'>;
  readonly now?: () => Date;
}

/** 本文の上限。管理の操作は小さいので、大きいものは受け付けない */
const MAX_BODY_BYTES = 16 * 1024;

const AddBody = z.strictObject({ name: z.string(), webSearch: z.boolean().default(false) });
const limit = z.number().nullable().optional();
const LimitsBody = z.strictObject({ fiveHourUsd: limit, weeklyUsd: limit });

const STATUS: Record<KeyErrorCode, number> = { invalid_name: 400, invalid_limit: 400, already_exists: 409, not_found: 404 };

class RequestError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  constructor(status: number, code: ErrorCode, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function createAdminHandler(deps: AdminDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const now = deps.now ?? (() => new Date());
  // キーのファイルを書き換える操作は、1つずつ順に行う（読んでから書くまでの間に、別の操作が割り込まないように）
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  };

  async function route(req: IncomingMessage): Promise<{ status: number; body: JsonOutput }> {
    const path = new URL(req.url ?? '/', 'http://admin').pathname;
    const keyPath = /^\/keys\/([^/]+)(\/limits)?$/.exec(path);
    if (req.method === 'GET' && path === '/keys') {
      const records = await readKeyFile(deps.keysPath);
      return { status: 200, body: { schemaVersion: SCHEMA_VERSION, keys: records.map(keySummary) } };
    }
    if (req.method === 'GET' && path === '/usage') {
      const records = await readKeyFile(deps.keysPath);
      const at = now();
      const usage = records.map((r) => keyUsageJson(r, deps.usage.view({ name: r.name, created: r.created, limits: r.limits }, at)));
      return { status: 200, body: { schemaVersion: SCHEMA_VERSION, now: at.toISOString(), usage } };
    }
    if (req.method === 'POST' && path === '/keys') {
      const body = parse(AddBody, await readBody(req));
      return serial(async () => {
        const result = addKey(await readKeyFile(deps.keysPath), body.name, { webSearch: body.webSearch });
        await writeKeyFile(deps.keysPath, result.records);
        const record = result.records.find((r) => r.name === body.name)!;
        return { status: 201, body: { schemaVersion: SCHEMA_VERSION, key: keySummary(record), secret: result.key } };
      });
    }
    if (req.method === 'DELETE' && keyPath !== null && keyPath[2] === undefined) {
      const name = decodeURIComponent(keyPath[1]!);
      return serial(async () => {
        await writeKeyFile(deps.keysPath, revokeKey(await readKeyFile(deps.keysPath), name));
        return { status: 200, body: { schemaVersion: SCHEMA_VERSION, revoked: name } };
      });
    }
    if (req.method === 'PUT' && keyPath !== null && keyPath[2] === '/limits') {
      const name = decodeURIComponent(keyPath[1]!);
      const body = parse(LimitsBody, await readBody(req));
      return serial(async () => {
        const updated = setLimits(await readKeyFile(deps.keysPath), name, {
          ...(body.fiveHourUsd === undefined ? {} : { fiveHourUsd: body.fiveHourUsd }),
          ...(body.weeklyUsd === undefined ? {} : { weeklyUsd: body.weeklyUsd }),
        });
        await writeKeyFile(deps.keysPath, updated);
        return { status: 200, body: { schemaVersion: SCHEMA_VERSION, key: keySummary(updated.find((r) => r.name === name)!) } };
      });
    }
    throw new RequestError(404, 'usage', 'Not found.');
  }

  return (req, res) => {
    route(req).then(
      ({ status, body }) => send(res, status, body),
      (e: unknown) => {
        const error = e instanceof RequestError ? e
          : e instanceof KeyError ? new RequestError(STATUS[e.code], e.code, e.message)
          : new RequestError(500, 'failed', e instanceof Error ? e.message : String(e));
        send(res, error.status, { schemaVersion: SCHEMA_VERSION, error: { code: error.code, message: error.message } });
      },
    );
  };
}

function send(res: ServerResponse, status: number, body: JsonOutput): void {
  // 発行の応答にはキーそのものが入るので、どこにも保存させない
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function parse<T extends z.ZodType>(schema: T, text: string): z.infer<T> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new RequestError(400, 'usage', 'The body is not valid JSON.');
  }
  const r = schema.safeParse(value);
  if (!r.success) throw new RequestError(400, 'usage', z.prettifyError(r.error));
  return r.data;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new RequestError(413, 'usage', 'The body is too large.');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * ソケットで待ち受ける。フォルダは本人だけが開け、ソケットは本人だけが読み書きできる権限にする。
 * 前に落ちたときのソケットのファイルが残っていれば消してから始める（LaunchAgent が同時に2つ起動することはない）
 */
export async function listenAdmin(socketPath: string, handler: ReturnType<typeof createAdminHandler>): Promise<Server> {
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
  await chmod(dirname(socketPath), 0o700);
  await rm(socketPath, { force: true });
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  await chmod(socketPath, 0o600);
  return server;
}
