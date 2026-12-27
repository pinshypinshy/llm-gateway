// コマンドの入口。
//   node src/cli.ts keys add <名前> [--web-search] [--expires <日時> | --expires-in <期間>] [--json]
//                                                             キーを発行し、一度だけ表示する
//   node src/cli.ts keys revoke <名前> [--json]               キーを失効させる
//   node src/cli.ts keys list [--json]                        キーの一覧（ハッシュは表示しない）
//   node src/cli.ts keys set-limit <名前> [--five-hour-usd <金額|none>] [--weekly-usd <金額|none>] [--json]
//                                                             使用量の上限を変える（none で上限なし）
//   node src/cli.ts keys set-expiry <名前> (--expires <日時|none> | --expires-in <期間>) [--json]
//                                                             使用期限を変える（none で無期限）
//   node src/cli.ts keys set-capture <名前> <on|off> [--json]
//                                                             要求と応答を中身ごと残すかを変える（設計書10章「中身の記録」）
//   node src/cli.ts usage [--json]                            キーごとの使用量（設定と帳簿を読むだけ）
// 日時はオフセット付きの ISO 8601（2027-01-31T00:00+09:00）、期間は今からの時間数か日数（12h、30d）。
// キーのファイルの変更は、動いているサーバーが次のリクエストで読み直す（設計書9章）。
// 帳簿（使用量）を書くのはサーバーだけで、このコマンドは読むだけにする。
//
// --json を付けると、結果を1つの JSON として標準出力に書く。管理画面（server-console）が読む形で、
// 形を変えるときは schemaVersion を上げる（設計書9章「管理画面からの操作」）。

import { parseArgs } from 'node:util';
import { keySummary as summary, keyUsageJson, SCHEMA_VERSION, type JsonOutput, type KeyUsageJson, type WindowJson } from './admin/json.ts';
import { addKey, isExpired, KeyError, parseExpiry, readKeyFile, revokeKey, setCapture, setExpiry, setLimits, writeKeyFile } from './auth/keys.ts';
import { KEYS_PATH, loadConfig } from './config.ts';
import { readUsageFile, UsageLedger } from './usage/ledger.ts';

const USAGE = `usage:
  llm-gateway keys add <name> [--web-search] [--expires <datetime> | --expires-in <duration>] [--json]
  llm-gateway keys revoke <name> [--json]
  llm-gateway keys list [--json]
  llm-gateway keys set-limit <name> [--five-hour-usd <usd|none>] [--weekly-usd <usd|none>] [--json]
  llm-gateway keys set-expiry <name> (--expires <datetime|none> | --expires-in <duration>) [--json]
  llm-gateway keys set-capture <name> <on|off> [--json]
  llm-gateway usage [--json]
<datetime> is ISO 8601 with an offset (2027-01-31T00:00+09:00). <duration> is hours or days from now (12h, 30d).`;

class UsageError extends Error {}

async function main(argv: string[], json: boolean): Promise<void> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'web-search': { type: 'boolean', default: false },
      'five-hour-usd': { type: 'string' },
      'weekly-usd': { type: 'string' },
      expires: { type: 'string' },
      'expires-in': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  const [group, command, name, ...more] = positionals;
  // set-capture だけは、名前の後ろに on か off を取る
  const [state, ...rest] = command === 'set-capture' ? more : [undefined, ...more];
  const limitFlags = values['five-hour-usd'] !== undefined || values['weekly-usd'] !== undefined;
  const expiryFlags = values.expires !== undefined || values['expires-in'] !== undefined;
  if (rest.length > 0) throw new UsageError();
  if (values.expires !== undefined && values['expires-in'] !== undefined) throw new UsageError();
  if (group === 'usage') {
    if (command !== undefined || values['web-search'] || limitFlags || expiryFlags) throw new UsageError();
    return showUsage(json);
  }
  if (group !== 'keys') throw new UsageError();
  if (command !== 'set-limit' && limitFlags) throw new UsageError();
  if (command !== 'add' && values['web-search']) throw new UsageError();
  if (command !== 'add' && command !== 'set-expiry' && expiryFlags) throw new UsageError();

  const now = new Date();
  // none（無期限）は、変えるときだけ受け付ける。発行で無期限にするなら、指定しなければよい
  const expiry = (allowNone: boolean): Date | null | undefined =>
    values['expires-in'] !== undefined ? parseExpiry(values['expires-in'], 'in', now)
    : values.expires === undefined ? undefined
    : values.expires === 'none' && allowNone ? null
    : parseExpiry(values.expires, 'at', now);

  const records = await readKeyFile(KEYS_PATH);
  switch (command) {
    case 'add': {
      if (name === undefined) throw new UsageError();
      const expires = expiry(false);
      const result = addKey(records, name, { webSearch: values['web-search'], now, ...(expires == null ? {} : { expires }) });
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
        const expires = r.expires === undefined ? 'none' : isExpired(r, now) ? `${r.expires}(expired)` : r.expires;
        process.stdout.write(
          `${r.name}\tcreated=${r.created}\tweb_search=${r.webSearch}\tfive_hour_usd=${l.fiveHourUsd ?? 'none'}\tweekly_usd=${l.weeklyUsd ?? 'none'}\texpires=${expires}${r.capture === true ? '\tcapture=on' : ''}\n`,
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
    case 'set-expiry': {
      const expires = expiry(true);
      if (name === undefined || expires === undefined) throw new UsageError();
      const updated = setExpiry(records, name, expires, now);
      await writeKeyFile(KEYS_PATH, updated);
      const record = updated.find((r) => r.name === name)!;
      if (json) return output({ schemaVersion: SCHEMA_VERSION, key: summary(record) });
      process.stderr.write(`expiry of key "${name}" ${record.expires === undefined ? 'removed' : `set to ${record.expires}`}.\n`);
      return;
    }
    case 'set-capture': {
      if (name === undefined || (state !== 'on' && state !== 'off')) throw new UsageError();
      const updated = setCapture(records, name, state === 'on');
      await writeKeyFile(KEYS_PATH, updated);
      const record = updated.find((r) => r.name === name)!;
      if (json) return output({ schemaVersion: SCHEMA_VERSION, key: summary(record) });
      process.stderr.write(`capture of key "${name}" turned ${state}.\n`);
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
  const usage = records.map((r): KeyUsageJson => keyUsageJson(r, ledger.view({ name: r.name, created: r.created, limits: r.limits }, now)));
  if (json) return output({ schemaVersion: SCHEMA_VERSION, now: now.toISOString(), usage });
  for (const u of usage) {
    process.stdout.write(`${u.name}\n  5-hour: ${windowText(u.fiveHour)}\n  weekly: ${windowText(u.weekly)}\n`);
  }
}

function windowText(w: WindowJson): string {
  const limit = w.limitUsd === null ? 'no limit' : `limit $${w.limitUsd}`;
  const resets = w.resetsAt === null ? 'not started' : `resets ${w.resetsAt}`;
  return `$${w.totals.costUsd.toFixed(4)} (${limit}, ${resets}, ${w.totals.requests} requests)`;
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
