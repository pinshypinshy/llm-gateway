// テストで CLI を動かすための作業フォルダと、その後片付け。
// CLI は ~/.claude/projects/ に、作業フォルダの絶対パスから作った名前のフォルダを作る。
// テストの前後で一覧を比べ、そのテストの作業フォルダの名前を含む新しいフォルダだけを消す。

import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const PROJECTS = join(homedir(), '.claude', 'projects');

export interface CliWorkdir {
  readonly cwd: string;
  cleanup(): Promise<void>;
}

export async function createCliWorkdir(): Promise<CliWorkdir> {
  const before = new Set(await listProjects());
  const cwd = await mkdtemp(join(tmpdir(), 'llm-gateway-test-'));
  const marker = basename(cwd);
  return {
    cwd,
    async cleanup() {
      for (const name of await listProjects()) {
        if (!before.has(name) && name.includes(marker)) {
          await rm(join(PROJECTS, name), { recursive: true, force: true });
        }
      }
      await rm(cwd, { recursive: true, force: true });
    },
  };
}

async function listProjects(): Promise<string[]> {
  try {
    return await readdir(PROJECTS);
  } catch {
    return [];
  }
}
