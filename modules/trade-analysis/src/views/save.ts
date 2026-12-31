// 存標記、實收的股利：存檔中、存好了、存不進去各寫一句。伺服器可能要排隊（晚上收集時資料庫在用），存好才算數，不先改畫面。
import type { AnalysisCommand, AnalysisCommandReject } from '@istock/sdk';
import { h } from '../dom.ts';
import type { Env, Picked } from '../env.ts';

const REJECT: Readonly<Record<AnalysisCommandReject, string>> = {
  notReady: '伺服器還沒準備好，沒有存。', disconnected: '斷線了，不知道存了沒有；連上之後請再存一次。', badOpId: '沒有存成功，請再試一次。', badCommand: '伺服器不收這個數字。',
  unknownInstrument: '帳務裡找不到這一檔。', unknownAccount: '找不到這個帳戶。', unknownDividend: '對不到這一次的股利，沒有存。', internal: '伺服器存的時候出錯了，沒有存。',
};
/** 💡 這麼久還沒存好，就寫為什麼在等。 */
const SLOW_MS = 5_000;
export async function save(env: Pick<Env, 'picked' | 'command' | 'render'>, key: string, command: AnalysisCommand): Promise<boolean> {
  const { picked } = env;
  // 一次一件：同一個按鈕連按兩下也只送一次；存的時候別的「存」都按不動（busy）
  if (busy(picked)) return false;
  const mine = picked.saving = { key, text: '存檔中…', failed: false };
  env.render();
  const slow = setTimeout(() => { mine.text = '存檔中…伺服器可能正在收集帳務，要等它用完'; env.render(); }, SLOW_MS);
  const result = await env.command(command);
  clearTimeout(slow);
  picked.saving = result.ok ? undefined : { key, text: REJECT[result.code], failed: true };
  env.render();
  return result.ok;
}
export const busy = (picked: Picked): boolean => picked.saving !== undefined && !picked.saving.failed;
/** 收掉「沒有存成功」那一句；正在存的留著，等它回來。 */
export const settle = (picked: Picked): void => { if (!busy(picked)) picked.saving = undefined; };
export const savingLine = (picked: Picked, key: string): HTMLElement | undefined =>
  (picked.saving?.key === key ? h('span', { class: picked.saving.failed ? 'ta-saving ta-warn' : 'ta-saving', role: 'status' }, picked.saving.text) : undefined);
