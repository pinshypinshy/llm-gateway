// 段階0の検証で共通に使う設定（設計書5章に合わせる）
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const ROOT = new URL('.', import.meta.url).pathname;
export const MODEL = 'claude-sonnet-5-5';

export function workDir(name) {
  const d = join(ROOT, 'work', name);
  mkdirSync(d, { recursive: true });
  return d;
}

// サーバーの環境変数を引き継がず、許可したものだけを渡す
export function baseEnv(extra = {}) {
  const env = {};
  for (const k of ['HOME', 'PATH', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'SHELL']) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  env.DISABLE_AUTO_COMPACT = '1';
  return { ...env, ...extra };
}

export function baseOptions(o = {}) {
  return {
    model: MODEL,
    tools: [],
    strictMcpConfig: true,
    settingSources: [],
    skills: [],
    allowedTools: ['mcp__client__*'],
    permissionPrompts: 'none',
    verbatimPrompts: true,
    includePartialMessages: true,
    cwd: workDir('cwd'),
    env: baseEnv(),
    ...o,
  };
}

// 記録の写しを受け取る sessionStore（メモリ上）
export function memoryStore() {
  const data = new Map();
  const k = (key) => JSON.stringify(key);
  return {
    data,
    async append(key, entries) {
      const a = data.get(k(key)) ?? [];
      a.push(...entries);
      data.set(k(key), a);
    },
    async load(key) {
      return data.get(k(key)) ?? null;
    },
  };
}

export function save(name, obj) {
  writeFileSync(join(ROOT, 'out', name), JSON.stringify(obj, null, 2));
}
mkdirSync(join(ROOT, 'out'), { recursive: true });
