// コマンドの入口。
//   node src/cli.ts keys add <名前> [--web-search] [--json]   キーを発行し、一度だけ表示する
//   node src/cli.ts keys revoke <名前> [--json]               キーを失効させる
//   node src/cli.ts keys list [--json]                        キーの一覧（ハッシュは表示しない）
//   node src/cli.ts keys set-limit <名前> [--five-hour-usd <金額|none>] [--weekly-usd <金額|none>] [--json]
//                                                             使用量の上限を変える（none で上限なし）
//   node src/cli.ts usage [--json]                            キーごとの使用量（設定と帳簿を読むだけ）
// キーのファイルの変更は、動いているサーバーが次のリクエストで読み直す（設計書9章）。
// 帳簿（使用量）を書くのはサーバーだけで、このコマンドは読むだけにする。
//
// --json を付けると、結果を1つの JSON として標準出力に書く。管理画面（server-console）が読む形で、
// 形を変えるときは schemaVersion を上げる（設計書9章「管理画面からの操作」）。

import { parseArgs } from 'node:util';
import {
  addKey, KeyError, readKeyFile, revokeKey, setLimits, writeKeyFile, type KeyErrorCode, type KeyRecord,
} from './auth/keys.ts';
import { KEYS_PATH, loadConfig } from './config.ts';
import { readUsageFile, UsageLedger, type Totals, type WindowView } from './usage/ledger.ts';

const USAGE = `usage:
  llm-gateway keys add <name> [--web-search] [--json]
  llm-gateway keys revoke <name> [--json]
  llm-gateway keys list [--json]
  llm-gateway keys set-limit <name> [--five-hour-usd <usd|none>] [--weekly-usd <usd|none>] [--json]
  llm-gateway usage [--json]`;

const SCHEMA_VERSION = 1;

/** --json の出力。ハッシュは含めない */
interface KeySummary {
  readonly name: string;
  readonly created: string;
  readonly webSearch: boolean;
  /** USD に換算した金額。null は上限なし */
  readonly limits: { readonly fiveHourUsd: number | null; readonly weeklyUsd: number | null };
}
interface WindowJson {
  /** 5時間の枠が始まっていなければ null */
  readonly start: string | null;
  readonly resetsAt: string | null;
  readonly limitUsd: number | null;
  readonly totals: Totals;
}
interface KeyUsageJson {
  readonly name: string;
  readonly created: string;
  readonly fiveHour: WindowJson;
  readonly weekly: WindowJson;
  /** 1時間ごと（古い順。使った時間だけ）。直近35日分 */
  readonly hourly: readonly ({ readonly hour: string } & Totals)[];
}
type Envelope<T> = { readonly schemaVersion: typeof SCHEMA_VERSION } & T;
type JsonOutput =
  | Envelope<{ readonly key: KeySummary; readonly secret: string }>
  | Envelope<{ readonly key: KeySummary }>
  | Envelope<{ readonly revoked: string }>
  | Envelope<{ readonly keys: readonly KeySummary[] }>
  | Envelope<{ readonly now: string; readonly usage: readonly KeyUsageJson[] }>
  | Envelope<{
    /** usage：使い方の誤り。failed：ファイルの読み書きの失敗など、ほかの失敗 */
    readonly error: { readonly code: KeyErrorCode | 'usage' | 'failed'; readonly message: string };
  }>;

class UsageError extends Error {}

async function main(argv: string[], json: boolean): Promise<void> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'web-search': { type: 'boolean', default: false },
      'five-hour-usd': { type: 'string' },
      'weekly-usd': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  const [group, command, name, ...rest] = positionals;
  const limitFlags = values['five-hour-usd'] !== undefined || values['weekly-usd'] !== undefined;
  if (rest.length > 0) throw new UsageError();
  if (group === 'usage') {
    if (command !== undefined || values['web-search'] || limitFlags) throw new UsageError();
    return showUsage(json);
  }
  if (group !== 'keys') throw new UsageError();
  if (command !== 'set-limit' && limitFlags) throw new UsageError();
  if (command !== 'add' && values['web-search']) throw new UsageError();

  const records = await readKeyFile(KEYS_PATH);
  switch (command) {
    case 'add': {
      if (name === undefined) throw new UsageError();
      const result = addKey(records, name, { webSearch: values['web-search'] });
      await writeKeyFile(KEYS_PATH, result.records);
      const record = result.records.find((r) => r.name === name)!;
      if (json) return output({ schemaVersion: SCHEMA_VERSION, key: summary(record), secret: result.key });
      process.stderr.write(`key "${name}" created. it is shown only once:\n`);
      process.stdout.write(`${result.key}\n`);
      return;
    }
    case 'revoke': {
      if (name === undefined) throw new UsageError();
      await writeKeyFile(KEYS_PATH, revokeKey(records, name));
      if (json) return output({ schemaVersion: SCHEMA_VERSION, revoked: name });
      process.stderr.write(`key "${name}" revoked.\n`);
      return;
    }
    case 'list': {
      if (name !== undefined) throw new UsageError();
      if (json) return output({ schemaVersion: SCHEMA_VERSION, keys: records.map(summary) });
      for (const r of records) {
        const l = summary(r).limits;
        process.stdout.write(
          `${r.name}\tcreated=${r.created}\tweb_search=${r.webSearch}\tfive_hour_usd=${l.fiveHourUsd ?? 'none'}\tweekly_usd=${l.weeklyUsd ?? 'none'}\n`,
        );
      }
      return;
    }
    case 'set-limit': {
      if (name === undefined || !limitFlags) throw new UsageError();
      const updated = setLimits(records, name, {
        ...(values['five-hour-usd'] === undefined ? {} : { fiveHourUsd: limitValue(values['five-hour-usd']) }),
        ...(values['weekly-usd'] === undefined ? {} : { weeklyUsd: limitValue(values['weekly-usd']) }),
      });
      await writeKeyFile(KEYS_PATH, updated);
      const record = updated.find((r) => r.name === name)!;
      if (json) return output({ schemaVersion: SCHEMA_VERSION, key: summary(record) });
      process.stderr.write(`limits of key "${name}" updated.\n`);
      return;
    }
    default:
      throw new UsageError();
  }
}

/** `none` は上限なし。数として読めないものは、setLimits が断る */
function limitValue(v: string): number | null {
  if (v === 'none') return null;
  return v.trim() === '' ? Number.NaN : Number(v);
}

async function showUsage(json: boolean): Promise<void> {
  const config = await loadConfig();
  const records = await readKeyFile(KEYS_PATH);
  const ledger = new UsageLedger(config.usage.weeklyReset, await readUsageFile(config.usage.file));
  const now = new Date();
  const usage = records.map((r): KeyUsageJson => {
    const v = ledger.view({ name: r.name, created: r.created, limits: r.limits }, now);
    return {
      name: r.name,
      created: r.created,
      fiveHour: windowJson(v.fiveHour),
      weekly: windowJson(v.weekly),
      hourly: v.hourly.map((h) => ({ hour: h.hour.toISOString(), ...h.totals })),
    };
  });
  if (json) return output({ schemaVersion: SCHEMA_VERSION, now: now.toISOString(), usage });
  for (const u of usage) {
    process.stdout.write(`${u.name}\n  5-hour: ${windowText(u.fiveHour)}\n  weekly: ${windowText(u.weekly)}\n`);
  }
}

function windowJson(w: WindowView): WindowJson {
  return {
    start: w.start?.toISOString() ?? null,
    resetsAt: w.resetsAt?.toISOString() ?? null,
    limitUsd: w.limitUsd,
    totals: w.totals,
  };
}

function windowText(w: WindowJson): string {
  const limit = w.limitUsd === null ? 'no limit' : `limit $${w.limitUsd}`;
  const resets = w.resetsAt === null ? 'not started' : `resets ${w.resetsAt}`;
  return `$${w.totals.costUsd.toFixed(4)} (${limit}, ${resets}, ${w.totals.requests} requests)`;
}

function summary(r: KeyRecord): KeySummary {
  return {
    name: r.name,
    created: r.created,
    webSearch: r.webSearch,
    limits: { fiveHourUsd: r.limits.fiveHourUsd ?? null, weeklyUsd: r.limits.weeklyUsd ?? null },
  };
}

function output(value: JsonOutput): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

/** 失敗のときの終了コード。使い方の誤りは 2、ほかは 1 */
function fail(e: unknown, json: boolean): number {
  const usage = e instanceof UsageError || (e instanceof TypeError && 'code' in e && String(e.code).startsWith('ERR_PARSE_ARGS'));
  const message = usage ? USAGE : e instanceof Error ? e.message : String(e);
  if (json) {
    const code = usage ? 'usage' : e instanceof KeyError ? e.code : 'failed';
    output({ schemaVersion: SCHEMA_VERSION, error: { code, message } });
  } else {
    process.stderr.write(usage ? `${USAGE}\n` : `error: ${message}\n`);
  }
  return usage ? 2 : 1;
}

const args = process.argv.slice(2);
// 引数の解析に失敗したときも、--json の形で答える
const json = args.includes('--json');
// process.exit は使わない。POSIX（macOS を含む）ではパイプへの書き込みが非同期で、終わる前に出力が切れるおそれがあるため（Node.js の文書の process の「A note on process I/O」）
main(args, json).then(
  () => {
    process.exitCode = 0;
  },
  (e: unknown) => {
    process.exitCode = fail(e, json);
  },
);
