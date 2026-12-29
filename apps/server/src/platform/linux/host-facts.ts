// 使用者替這台主機設定的事（docs/tasks/linux-host.md 3.3）：放在資料夾的 host.json。管家寫、伺服器讀。
// 現在只有一項：作業系統哪一天停止安全更新。日期由使用者的控制面板給，不寫在程式裡（每台主機不一樣）。
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { parseObject, writeAtomic } from './manager/files.ts';

const fileOf = (dataDir: string) => posix.join(dataDir, 'host.json');
/** 💡 到期前幾個月開始提醒。 */
const WARN_MONTHS = 6;
/** 主機的時區都設成台北。 */
const TAIPEI_MS = 8 * 3_600_000;

/** 真的有這一天的 YYYY-MM-DD。 */
export function isDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(value)) return false;
  const at = new Date(value);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(value);
}

/** 哪一天停止安全更新；沒設、讀不懂是 undefined。 */
export function readSupportEnds(dataDir: string): string | undefined {
  let text: string;
  try { text = readFileSync(fileOf(dataDir), 'utf8'); } catch { return undefined; }
  const day = parseObject(text)?.supportEnds;
  return isDay(day) ? day : undefined;
}

export const saveSupportEnds = (dataDir: string, day: string | null): void => { writeAtomic(fileOf(dataDir), JSON.stringify(day === null ? {} : { supportEnds: day })); };

/** 該提醒了沒：到期前六個月的那一天起，過期之後也一直是。 */
export function supportEndsSoon(day: string, nowMs: number): boolean {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  // 那個月沒有這一天（8/31 往前六個月是 2/31）就用月底。
  const last = new Date(Date.UTC(year, month - WARN_MONTHS, 0)).getUTCDate();
  return nowMs + TAIPEI_MS >= Date.UTC(year, month - 1 - WARN_MONTHS, Math.min(date, last));
}
