// 帳簿をファイルに書き続ける（設計書9章「使用量と上限」）。書くのはサーバーのプロセスだけ。

import { readUsageFile, UsageLedger, writeUsageFile } from './ledger.ts';
import type { WeeklyReset } from './windows.ts';

/**
 * ファイルから帳簿を開く。壊れていたら例外にして、起動を止める。
 * 記録するたびに書き出す。書き出しは1つずつ順に行い、失敗したら onSaveError を呼んで続ける
 */
export async function openUsageStore(
  path: string,
  weeklyReset: WeeklyReset,
  onSaveError: () => void,
): Promise<Pick<UsageLedger, 'admit' | 'record' | 'view'>> {
  const ledger = new UsageLedger(weeklyReset, await readUsageFile(path));
  let chain: Promise<void> = Promise.resolve();
  return {
    admit: (key, now) => ledger.admit(key, now),
    view: (key, now) => ledger.view(key, now),
    record(key, now, pricing, calls) {
      ledger.record(key, now, pricing, calls);
      const state = ledger.toState();
      chain = chain.then(() => writeUsageFile(path, state)).catch(onSaveError);
    },
  };
}
