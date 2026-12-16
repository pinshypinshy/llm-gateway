// G: skills: [] のとき、モデルからスキルが見えるか（指定しない場合と比べる）
import { query, tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { baseOptions, memoryStore, save } from './common.mjs';

const server = createSdkMcpServer({
  name: 'client',
  tools: [tool('get_status', 'クライアントの状態を返す', {}, async () => ({ content: [{ type: 'text', text: 'ok' }] }), { alwaysLoad: true })],
});
const prompt = 'まず get_status ツールを1回呼んでください。その後、あなたが使えるスキル（Skill）の名前をすべて挙げてください。なければ「なし」と答えてください。';

async function run(label, extra) {
  const store = memoryStore();
  let text = '', init;
  const opts = baseOptions({ systemPrompt: 'あなたは簡潔に答えるアシスタントです。', mcpServers: { client: server }, sessionStore: store, ...extra });
  if (extra.skills === undefined) delete opts.skills;
  for await (const m of query({ prompt, options: opts })) {
    if (m.type === 'system' && m.subtype === 'init') init = m;
    if (m.type === 'assistant') for (const c of m.message.content) if (c.type === 'text') text += c.text;
  }
  const entries = [...store.data.values()].flat();
  const atts = entries.filter((e) => e.type === 'attachment').map((e) => e.attachment.type);
  const skillAtts = entries.filter((e) => e.type === 'attachment' && /skill/i.test(JSON.stringify(e.attachment).slice(0, 2000)) && e.attachment.type !== 'prompt_snapshot');
  return { label, initTools: init.tools, initSkillsCount: init.skills.length, attachmentTypes: atts, skillAttachments: skillAtts.map((e) => JSON.stringify(e.attachment).slice(0, 300)), answer: text };
}
const out = [await run('skills: []', { skills: [] }), await run('skills 省略', { skills: undefined })];
save('g.json', out);
console.log(JSON.stringify(out, null, 1));
