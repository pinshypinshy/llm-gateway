// Messages API の履歴を、CLI の記録形式に組み立てる（試作。本番では transcript.ts になる）
import { randomUUID } from 'node:crypto';
import { MODEL } from './common.mjs';

export function buildTranscript(messages, { sessionId, cwd }) {
  const entries = [];
  let parent = null;
  let t = Date.now() - messages.length * 1000;
  for (const m of messages) {
    const uuid = randomUUID();
    const content = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    const common = {
      parentUuid: parent, isSidechain: false, uuid,
      timestamp: new Date(t += 1000).toISOString(),
      userType: 'external', entrypoint: 'sdk-ts', cwd, sessionId, version: '2.1.337',
    };
    if (m.role === 'user') {
      entries.push({ ...common, type: 'user', message: { role: 'user', content } });
    } else {
      entries.push({
        ...common, type: 'assistant',
        message: {
          model: MODEL, id: `msg_rebuilt_${uuid.slice(0, 8)}`, type: 'message', role: 'assistant',
          content, stop_reason: content.some((c) => c.type === 'tool_use') ? 'tool_use' : 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
      });
    }
    parent = uuid;
  }
  return entries;
}

// 指定した記録だけを返す sessionStore
export function fixedStore(entries) {
  const appended = [];
  return {
    appended,
    async append(_key, e) { appended.push(...e); },
    async load(_key) { return entries; },
  };
}
