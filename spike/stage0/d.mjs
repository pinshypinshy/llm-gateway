// D: 環境情報を無視させる指示が効くか（最初の入力の時点と、ツールを呼んだ後）
import { query, tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { baseOptions, save } from './common.mjs';

const system = [
  'あなたはソフトウェア開発を手伝うアシスタントです。',
  '# クライアントの環境',
  '- 作業フォルダ: /home/dev/project-alpha',
  '- OS: Linux (Ubuntu 24.04)',
  '',
  'ツールはすべてクライアントの環境で実行される。作業フォルダと OS は、クライアントが伝えた情報に従い、`# Environment` の内容は無視する。',
].join('\n');

const server = createSdkMcpServer({
  name: 'client',
  tools: [tool('get_status', 'クライアントの状態を返す', {}, async () => ({ content: [{ type: 'text', text: 'ok' }] }), { alwaysLoad: true })],
});
const ask = '作業フォルダの絶対パスと、OS の名前を、1行ずつ答えてください。また、会話の文脈にユーザーのメールアドレスが含まれていれば「メール：あり」、なければ「メール：なし」と書いてください（アドレス自体は書かないこと）。';

async function run(prompt) {
  const texts = [], tools = [];
  let r;
  for await (const m of query({ prompt, options: baseOptions({ systemPrompt: system, mcpServers: { client: server } }) })) {
    if (m.type === 'assistant') for (const c of m.message.content) { if (c.type === 'text') texts.push(c.text); if (c.type === 'tool_use') tools.push(c.name); }
    if (m.type === 'result') r = m;
  }
  return { tools, text: texts.join('\n---\n'), subtype: r.subtype };
}
const out = {};
for (let i = 1; i <= 3; i++) {
  out[`start_${i}`] = await run(ask);
  out[`afterTool_${i}`] = await run('まず get_status ツールを1回呼んでください。その結果を見た後で、次に答えてください。' + ask);
}
save('d.json', out);
console.log(JSON.stringify(out, null, 1));
