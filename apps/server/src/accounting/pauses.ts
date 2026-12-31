// 收集與按「更新」時伺服器的主執行緒停頓多久、停在哪一步：有幾步是同步的（核對程式、開程式、關程序），停頓的時候行情推不出去。
// 每 50 毫秒該醒一次，隔了多久才醒就當成停頓多久（最多多算 50 毫秒）。
import type { LaunchStep } from '@istock/adapter-sinopac';

/** 開資料庫與準備資料夾、核對程式的雜湊、開程式、等它登入、查詢與存檔、關掉與登出。 */
export type Step = 'prepare' | LaunchStep | 'query';
/** max 最久的一次（毫秒）、at 在哪一步；long 是每一步停頓超過 LONG_MS 的次數，沒有的不列。 */
export interface Pauses { max: number; at?: Step; long: Partial<Record<Step, number>> }
const EVERY_MS = 50;
/** 兩次醒來隔超過這麼久就算停頓。 */
export const LONG_MS = 200;

export function watchPauses(now: () => number = () => performance.now()): { seen: Pauses; step(next: Step): void; stop(): void } {
  const seen: Pauses = { max: 0, long: {} };
  let current: Step = 'prepare';
  let last = now();
  /** 換步驟的時候也看：同步的那一段做完、還沒輪到計時器，就已經換到下一步了。 */
  const look = () => {
    const at = now();
    const gap = Math.round(at - last);
    last = at;
    if (gap > seen.max) { seen.max = gap; seen.at = current; }
    if (gap > LONG_MS) seen.long[current] = (seen.long[current] ?? 0) + 1;
  };
  const timer = setInterval(look, EVERY_MS);
  timer.unref();
  return { seen, step(next) { look(); current = next; }, stop() { look(); clearInterval(timer); } };
}
