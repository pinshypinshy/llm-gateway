// E: CLAUDE_CONFIG_DIR を専用の空フォルダにしても、ログインしたプランで動くか
import { query } from '@anthropic-ai/claude-agent-sdk';
import { readdirSync } from 'node:fs';
import { baseOptions, baseEnv, workDir, save } from './common.mjs';

const cfg = workDir('config-dir');
let init, r, err;
try {
  for await (const m of query({ prompt: '「こんにちは」とだけ答えてください。', options: baseOptions({ systemPrompt: '簡潔に答える。', env: baseEnv({ CLAUDE_CONFIG_DIR: cfg }) }) })) {
    if (m.type === 'system' && m.subtype === 'init') init = m;
    if (m.type === 'result') r = m;
  }
} catch (e) { err = String(e).slice(0, 500); }
const ls = (d, depth = 0) => readdirSync(d, { withFileTypes: true }).flatMap((x) => [`${'  '.repeat(depth)}${x.name}${x.isDirectory() ? '/' : ''}`, ...(x.isDirectory() && depth < 2 ? ls(`${d}/${x.name}`, depth + 1) : [])]);
const out = { apiKeySource: init?.apiKeySource, result: r && { subtype: r.subtype, is_error: r.is_error, result: String(r.result).slice(0, 300) }, err, configDirFiles: ls(cfg) };
save('e.json', out);
console.log(JSON.stringify(out, null, 1));
