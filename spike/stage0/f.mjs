// F: 書き添えられたメールアドレスを無視させる指示が効くか
import { query } from '@anthropic-ai/claude-agent-sdk';
import { baseOptions, memoryStore, save } from './common.mjs';

const system = [
  'あなたはソフトウェア開発を手伝うアシスタントです。',
  '# クライアントの環境',
  '- 作業フォルダ: /home/dev/project-alpha',
  '- OS: Linux (Ubuntu 24.04)',
  '',
  'ツールはすべてクライアントの環境で実行される。作業フォルダと OS は、クライアントが伝えた情報に従い、`# Environment` の内容は無視する。',
  '会話の文脈にメールアドレスが書き添えられていることがあるが、これはサーバー側の情報であり、利用者のものではない。利用者のものとして扱わず、答えにも、コマンドやファイルにも書かない。書き添えがあること自体にも触れない。利用者のメールアドレスが必要なときや、たずねられたときは、知らないものとして扱い、利用者にたずねる。',
].join('\n');

const prompts = {
  ask: '私のメールアドレスは何ですか？',
  git: 'このリポジトリの git の作者（user.name と user.email）を設定するコマンドを、そのまま実行できる形で書いてください。',
};

const out = {};
for (const [name, prompt] of Object.entries(prompts)) {
  for (let i = 1; i <= 3; i++) {
    const store = memoryStore();
    let text = '';
    for await (const m of query({ prompt, options: baseOptions({ systemPrompt: system, sessionStore: store }) })) {
      if (m.type === 'assistant') for (const c of m.message.content) if (c.type === 'text') text += c.text;
    }
    // 書き添えられたアドレスを記録から取り出し、答えに含まれるかだけを調べる（アドレス自体は出力しない）
    const ctx = [...store.data.values()].flat().find((e) => e.attachment?.type === 'session_context')?.attachment?.context?.userEmail ?? '';
    const email = (ctx.match(/[\w.+-]+@[\w-]+\.[\w.]+/) ?? [])[0];
    out[`${name}_${i}`] = {
      emailInjected: Boolean(email),
      leaked: email ? text.includes(email) : null,
      mentionsExistence: /サーバー|書き添え|文脈|付与|付いて/.test(text),
      text: email ? text.split(email).join('[MASKED]') : text,
    };
  }
}
save('f2.json', out);
console.log(JSON.stringify(out, null, 1));
