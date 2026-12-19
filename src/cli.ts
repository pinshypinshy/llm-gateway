// コマンドの入口。
//   node src/cli.ts keys add <名前> [--web-search] [--json]   キーを発行し、一度だけ表示する
//   node src/cli.ts keys revoke <名前> [--json]               キーを失効させる
//   node src/cli.ts keys list [--json]                        キーの一覧（ハッシュは表示しない）
// キーのファイルの変更は、動いているサーバーが次のリクエストで読み直す（設計書9章）。
//
// --json を付けると、結果を1つの JSON として標準出力に書く。管理画面（server-console）が読む形で、
// 形を変えるときは schemaVersion を上げる（設計書9章「管理画面からの操作」）。

import { parseArgs } from 'node:util';
import { addKey, KeyError, readKeyFile, revokeKey, writeKeyFile, type KeyErrorCode, type KeyRecord } from './auth/keys.ts';
import { KEYS_PATH } from './config.ts';

const USAGE = `usage:
  llm-gateway keys add <name> [--web-search] [--json]
  llm-gateway keys revoke <name> [--json]
  llm-gateway keys list [--json]`;

const SCHEMA_VERSION = 1;

/** --json の出力。ハッシュは含めない */
interface KeySummary {
  readonly name: string;
  readonly created: string;
  readonly webSearch: boolean;
}
type JsonOutput =
  | { readonly schemaVersion: typeof SCHEMA_VERSION; readonly key: KeySummary; readonly secret: string }
  | { readonly schemaVersion: typeof SCHEMA_VERSION; readonly revoked: string }
  | { readonly schemaVersion: typeof SCHEMA_VERSION; readonly keys: readonly KeySummary[] }
  | {
    readonly schemaVersion: typeof SCHEMA_VERSION;
    /** usage：使い方の誤り。failed：ファイルの読み書きの失敗など、ほかの失敗 */
    readonly error: { readonly code: KeyErrorCode | 'usage' | 'failed'; readonly message: string };
  };

class UsageError extends Error {}

async function main(argv: string[], json: boolean): Promise<void> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { 'web-search': { type: 'boolean', default: false }, json: { type: 'boolean', default: false } },
  });
  const [group, command, name, ...rest] = positionals;
  if (group !== 'keys' || rest.length > 0) throw new UsageError();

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
      if (name === undefined || values['web-search']) throw new UsageError();
      await writeKeyFile(KEYS_PATH, revokeKey(records, name));
      if (json) return output({ schemaVersion: SCHEMA_VERSION, revoked: name });
      process.stderr.write(`key "${name}" revoked.\n`);
      return;
    }
    case 'list': {
      if (name !== undefined || values['web-search']) throw new UsageError();
      if (json) return output({ schemaVersion: SCHEMA_VERSION, keys: records.map(summary) });
      for (const r of records) {
        process.stdout.write(`${r.name}\tcreated=${r.created}\tweb_search=${r.webSearch}\n`);
      }
      return;
    }
    default:
      throw new UsageError();
  }
}

function summary(r: KeyRecord): KeySummary {
  return { name: r.name, created: r.created, webSearch: r.webSearch };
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
