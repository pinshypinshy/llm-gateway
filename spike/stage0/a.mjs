// A: このマシンで、定額プランのログインで動くか。起動時間とメモリ
import { query } from '@anthropic-ai/claude-agent-sdk';
import { execSync } from 'node:child_process';
import { baseOptions, memoryStore, save } from './common.mjs';

const store = memoryStore();
const t0 = performance.now();
const marks = {};
let init, result, pids = '';

const q = query({
  prompt: '「こんにちは」とだけ答えてください。',
  options: baseOptions({ systemPrompt: 'あなたは簡潔に答えるアシスタントです。', sessionStore: store }),
});

for await (const m of q) {
  const t = Math.round(performance.now() - t0);
  if (m.type === 'system' && m.subtype === 'init') {
    marks.init = t;
    init = m;
    try {
      pids = execSync(`ps -o pid=,rss=,command= -p $(pgrep -d, -P ${process.pid})`).toString();
    } catch {}
  }
  if (m.type === 'stream_event' && marks.firstEvent === undefined) marks.firstEvent = t;
  if (m.type === 'result') { marks.result = t; result = m; }
}

const out = {
  marks,
  init: init && {
    apiKeySource: init.apiKeySource, model: init.model, tools: init.tools,
    mcp_servers: init.mcp_servers, cwd: init.cwd, permissionMode: init.permissionMode,
    claude_code_version: init.claude_code_version, skills: init.skills,
  },
  result: result && {
    subtype: result.subtype, is_error: result.is_error, result: result.result,
    usage: result.usage, duration_ms: result.duration_ms, duration_api_ms: result.duration_api_ms,
  },
  childProcesses: pids,
  storeKeys: [...store.data.keys()],
  storeEntryTypes: [...store.data.values()].flat().map((e) => e.type),
};
save('a.json', out);
save('a-entries.json', [...store.data.values()].flat());
console.log(JSON.stringify(out, null, 2));
