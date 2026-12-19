// コマンドの入口。
//   node src/cli.ts keys add <名前> [--web-search]   キーを発行し、一度だけ表示する
//   node src/cli.ts keys revoke <名前>               キーを失効させる
//   node src/cli.ts keys list                        キーの一覧（ハッシュは表示しない）
// キーのファイルの変更は、サーバーの再起動で反映する（設計書9章）。

import { parseArgs } from 'node:util';
import { addKey, readKeyFile, revokeKey, writeKeyFile } from './auth/keys.ts';
import { KEYS_PATH } from './config.ts';

const USAGE = `usage:
  llm-gateway keys add <name> [--web-search]
  llm-gateway keys revoke <name>
  llm-gateway keys list`;

async function main(argv: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { 'web-search': { type: 'boolean', default: false } },
  });
  const [group, command, name, ...rest] = positionals;
  if (group !== 'keys' || rest.length > 0) return usage();

  const records = await readKeyFile(KEYS_PATH);
  switch (command) {
    case 'add': {
      if (name === undefined) return usage();
      const result = addKey(records, name, { webSearch: values['web-search'] });
      await writeKeyFile(KEYS_PATH, result.records);
      process.stderr.write(`key "${name}" created. it is shown only once:\n`);
      process.stdout.write(`${result.key}\n`);
      process.stderr.write('restart the server to apply.\n');
      return 0;
    }
    case 'revoke': {
      if (name === undefined) return usage();
      await writeKeyFile(KEYS_PATH, revokeKey(records, name));
      process.stderr.write(`key "${name}" revoked. restart the server to apply.\n`);
      return 0;
    }
    case 'list': {
      if (name !== undefined) return usage();
      for (const r of records) {
        process.stdout.write(`${r.name}\tcreated=${r.created}\tweb_search=${r.webSearch}\n`);
      }
      return 0;
    }
    default:
      return usage();
  }
}

function usage(): number {
  process.stderr.write(`${USAGE}\n`);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
