// H: title を指定すると、題名を作るための別の呼び出しが消えるか（新規と、作り直し）
import { query } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { baseOptions, workDir, memoryStore, save } from './common.mjs';
import { buildTranscript, fixedStore } from './transcript.mjs';

async function run(label, extra) {
  const store = extra.sessionStore ?? memoryStore();
  let r;
  for await (const m of query({ prompt: '「はい」とだけ答えてください。', options: baseOptions({ systemPrompt: '簡潔に答える。', ...extra, sessionStore: store }) })) {
    if (m.type === 'result') r = m;
  }
  const entries = extra.sessionStore ? extra.sessionStore.appended : [...store.data.values()].flat();
  const cost = entries.filter((e) => e.type === 'cost-state').at(-1);
  return { label, resultModels: Object.keys(r.modelUsage ?? {}), costStateModels: Object.keys(cost?.modelUsage ?? {}), aiTitle: entries.some((e) => e.type === 'ai-title'), customTitle: entries.filter((e) => /title/i.test(e.type)).map((e) => e.type) };
}
const sid = randomUUID();
const hist = buildTranscript([{ role: 'user', content: 'こんにちは' }, { role: 'assistant', content: 'こんにちは。' }], { sessionId: sid, cwd: workDir('cwd') });
const out = [
  await run('新規・title なし', {}),
  await run('新規・title あり', { title: 'llm-gateway' }),
  await run('作り直し・title なし', { sessionStore: fixedStore(hist), resume: sid }),
  await run('作り直し・title あり', { sessionStore: fixedStore(hist), resume: sid, title: 'llm-gateway' }),
];
await new Promise((r) => setTimeout(r, 3000));
save('h.json', out);
console.log(JSON.stringify(out, null, 1));
