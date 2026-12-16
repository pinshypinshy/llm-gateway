// C2: CLI 自身が書いた記録（書き添えを含む）で作り直すと、履歴のキャッシュが効くか
import { query } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { baseOptions, workDir, save } from './common.mjs';
import { buildTranscript, fixedStore } from './transcript.mjs';

const lines = [];
for (let i = 1; i <= 120; i++) lines.push(`規則${i}：架空の都市ミナトベの第${i}地区では、${['月曜','火曜','水曜','木曜','金曜'][i%5]}に${['紙','缶','瓶','布','電池'][i%5]}を回収する。回収は午前${(i%4)+7}時までに出す。`);
const system = 'あなたは架空の都市ミナトベのごみ収集案内係です。以下の規則に基づき、簡潔に答えてください。\n' + lines.join('\n');
const longDoc = Array.from({ length: 80 }, (_, i) => `メモ${i+1}：第${i+1}地区の住民から、回収時間についての問い合わせがあった。`).join('\n');
const cwd = workDir('cwd');

// entries を読み込ませて prompt を送り、CLI が書いた記録全体を返す
async function run(entries, prompt) {
  const sessionId = entries.length ? entries.find((e) => e.sessionId)?.sessionId ?? randomUUID() : randomUUID();
  const store = fixedStore(entries);
  let r;
  for await (const m of query({ prompt, options: baseOptions({ systemPrompt: system, sessionStore: store, resume: entries.length ? sessionId : undefined }) })) {
    if (m.type === 'result') r = m;
  }
  const u = r.usage;
  return { all: [...entries, ...store.appended.filter((e) => !entries.some((x) => x.uuid && x.uuid === e.uuid))], usage: { input: u.input_tokens, cache_read: u.cache_read_input_tokens, cache_creation: u.cache_creation_input_tokens }, result: r.result };
}

// 1回目は新規。2回目以降は、前回 CLI が書いた記録をそのまま読み込ませる
const r1 = await run([], '次のメモを読んで、問い合わせが何件あったかだけ答えてください。\n' + longDoc);
// 新規の会話では store に何も書かれないことがあるので、そのときは中断して報告する
console.log('r1 entries:', r1.all.length, r1.usage);
if (!r1.all.length) { console.log('no entries mirrored for new session'); process.exit(0); }
const r2 = await run(r1.all, '第12地区は何曜日に何を回収しますか？');
console.log('r2', r2.usage, r2.result);
const r3 = await run(r2.all, '第13地区は？');
console.log('r3', r3.usage, r3.result);
save('c2.json', { r1: r1.usage, r2: r2.usage, r3: r3.usage });
