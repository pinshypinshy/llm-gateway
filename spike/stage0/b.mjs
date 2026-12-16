// B: 思考ブロックを含む履歴の作り直しを、本物の API が受け付けるか
import { query } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { baseOptions, workDir, save } from './common.mjs';
import { buildTranscript, fixedStore } from './transcript.mjs';

const system = 'あなたは簡潔に答えるアシスタントです。';
const q1 = '1から200までの整数のうち、3でも5でも割り切れず、各桁の数字の和が偶数になるものはいくつありますか？よく考えて、最後に数字だけ答えてください。';

// 1回目：思考を有効にして質問し、返ってきた内容（思考ブロックを含む）を受け取る
let a1 = [];
let r1;
for await (const m of query({
  prompt: q1,
  options: baseOptions({ systemPrompt: system, thinking: { type: 'adaptive' }, effort: 'max' }),
})) {
  if (m.type === 'assistant') a1.push(...m.message.content);
  if (m.type === 'result') r1 = m;
}
const kinds1 = a1.map((c) => c.type);
console.log('turn1 blocks:', kinds1, 'result:', r1.subtype, r1.result);
const hasThinking = a1.some((c) => c.type === 'thinking' || c.type === 'redacted_thinking');

// 2回目：その履歴を作り直して読み込ませ、続きを質問する
const sessionId = randomUUID();
const cwd = workDir('cwd');
const entries = buildTranscript([{ role: 'user', content: q1 }, { role: 'assistant', content: a1 }], { sessionId, cwd });
const store = fixedStore(entries);
let r2, err;
try {
  for await (const m of query({
    prompt: 'さっきの答えを2倍するといくつですか？数字だけ答えてください。',
    options: baseOptions({ systemPrompt: system, thinking: { type: 'adaptive' }, effort: 'max', sessionStore: store, resume: sessionId }),
  })) {
    if (m.type === 'result') r2 = m;
  }
} catch (e) { err = String(e); }
const out = {
  turn1: { blocks: kinds1, hasThinking, result: r1.result },
  turn2: r2 && { subtype: r2.subtype, is_error: r2.is_error, result: r2.result, usage: { in: r2.usage.input_tokens, cr: r2.usage.cache_read_input_tokens, cc: r2.usage.cache_creation_input_tokens } },
  err,
  expected: 'turn2 = turn1 x 2',
};
save('b.json', out);
console.log(JSON.stringify(out, null, 2));
