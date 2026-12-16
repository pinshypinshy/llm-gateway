// C: 毎回作り直しても、プロンプトキャッシュが効くか
import { query } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { baseOptions, workDir, save } from './common.mjs';
import { buildTranscript, fixedStore } from './transcript.mjs';

// 架空の長い文章（数千トークン）
const lines = [];
for (let i = 1; i <= 120; i++) {
  lines.push(`規則${i}：架空の都市ミナトベの第${i}地区では、${['月曜', '火曜', '水曜', '木曜', '金曜'][i % 5]}に${['紙', '缶', '瓶', '布', '電池'][i % 5]}を回収する。回収は午前${(i % 4) + 7}時までに出す。`);
}
const system = 'あなたは架空の都市ミナトベのごみ収集案内係です。以下の規則に基づき、簡潔に答えてください。\n' + lines.join('\n');
const longDoc = Array.from({ length: 80 }, (_, i) => `メモ${i + 1}：第${i + 1}地区の住民から、回収時間についての問い合わせがあった。`).join('\n');

const cwd = workDir('cwd');
async function turn(history, prompt) {
  const sessionId = randomUUID();
  const store = fixedStore(buildTranscript(history, { sessionId, cwd }));
  let text = [], r;
  for await (const m of query({ prompt, options: baseOptions({ systemPrompt: system, sessionStore: store, resume: history.length ? sessionId : undefined }) })) {
    if (m.type === 'assistant') text.push(...m.message.content);
    if (m.type === 'result') r = m;
  }
  const u = r.usage;
  return { content: text, result: r.result, subtype: r.subtype, usage: { input: u.input_tokens, cache_read: u.cache_read_input_tokens, cache_creation: u.cache_creation_input_tokens } };
}

const u1 = '次のメモを読んで、問い合わせが何件あったかだけ答えてください。\n' + longDoc;
const t1 = await turn([], u1);
const u2 = '第12地区は何曜日に何を回収しますか？';
const t2 = await turn([{ role: 'user', content: u1 }, { role: 'assistant', content: t1.content }], u2);
const u3 = '第13地区は？';
const t3 = await turn([
  { role: 'user', content: u1 }, { role: 'assistant', content: t1.content },
  { role: 'user', content: u2 }, { role: 'assistant', content: t2.content },
], u3);

const out = { t1, t2, t3 };
for (const t of Object.values(out)) delete t.content;
save('c.json', out);
console.log(JSON.stringify(out, null, 2));
