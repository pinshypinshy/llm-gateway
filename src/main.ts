// 起動と終了。
//   node src/main.ts
// 設定は ~/.config/llm-gateway/config.toml、キーは ~/.config/llm-gateway/keys.toml から読む。
// 2つのポートで、127.0.0.1 だけで待ち受ける（設計書9章）。

import { mkdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { fileKeySource } from './auth/key-source.ts';
import { ClaudeCliBackend } from './backends/claude-cli/backend.ts';
import { KEYS_PATH, loadConfig } from './config.ts';
import { createApp } from './http/app.ts';
import { fileCaptureSink } from './http/capture.ts';
import { CLIENT_DIR, loadClientFiles } from './http/client-files.ts';
import type { Listener } from './http/auth.ts';
import { stdoutLogger } from './http/log.ts';
import { openUsageStore } from './usage/store.ts';
import { createAdminHandler, listenAdmin } from './admin/server.ts';

const HOST = '127.0.0.1';

async function main(): Promise<void> {
  const config = await loadConfig();
  // キーのファイルの変更は、リクエストのたびに確かめて反映する（設計書9章）
  const keys = await fileKeySource(KEYS_PATH, stdoutLogger);
  // 使用量の帳簿。壊れていたら起動を止める（設計書9章「使用量と上限」）
  const usage = await openUsageStore(config.usage.file, config.usage.weeklyReset, () =>
    stdoutLogger({ event: 'warning', code: 'usage_save_failed' }));
  await mkdir(config.claudeCli.workdir, { recursive: true, mode: 0o700 });

  const backend = new ClaudeCliBackend({
    // 本番は必ず、CLI にログイン済みのプランを使う（設計書5章）
    upstream: { kind: 'login' },
    cwd: config.claudeCli.workdir,
    logger: stdoutLogger,
  });
  const clientFiles = config.client.publicUrl === undefined ? undefined : await loadClientFiles(CLIENT_DIR, config.client.publicUrl);
  const capture = fileCaptureSink(config.capture.dir, stdoutLogger);
  const app = createApp({ config, keys, backend, logger: stdoutLogger, usage, capture, ...(clientFiles === undefined ? {} : { clientFiles }) });

  const servers: Server[] = [];
  const ports: Record<Listener, number> = { direct: config.listen.directPort, tunnel: config.listen.tunnelPort };
  for (const listener of ['direct', 'tunnel'] as const) {
    const server = createServer(app.handler(listener));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(ports[listener], HOST, resolve);
    });
    stdoutLogger({ event: 'listening', listener, port: ports[listener] });
    servers.push(server);
  }

  // 管理の窓口。Unix ドメインソケットなので、Tunnel からは届かない（設計書9章「管理画面からの操作」）
  const admin = await listenAdmin(config.admin.socket, createAdminHandler({ keysPath: KEYS_PATH, usage }));
  stdoutLogger({ event: 'listening', listener: 'admin' });
  servers.push(admin);

  const stop = (): void => {
    stdoutLogger({ event: 'stopping' });
    for (const s of servers) {
      s.close();
      s.closeAllConnections();
    }
    // 動いている CLI のプロセスは、接続が閉じたときの中断で止まる
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

main().catch((e: unknown) => {
  process.stderr.write(`failed to start: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
