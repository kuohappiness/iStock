// 核對兩份是不是一樣（docs/tasks/accounting.md〈加密段〉）：搬到另一台之後兩邊各印一張來比。只有個數、日子與雜湊，沒有代號、股數與金額。
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { RAW_TABLES, readFormatVersion, USER_TABLES, VIEW_NAMES } from './schema.ts';
import { countWritten } from './user.ts';

export interface Summary {
  /** 資料庫的格式：兩張的不一樣，digest 就不能比。 */
  format: number;
  fetches: number; rows: number; symbols: number; /** 使用者自己寫過幾筆（改過、拿掉的都算）。 */ marks: number;
  /** 每個代稱、每一種查詢：查到幾天、最早與最晚哪一天。 */
  days: { account: string; what: string; days: number; first: string; last: string }[];
  /** 全部的內容（原文、使用者標過的、每個檢視表）算出來的：一筆不一樣就不一樣。和存的先後無關。 */
  digest: string;
}

/** 要先 rebuild 過。 */
export function summarize(db: DatabaseSync): Summary {
  const count = (table: string) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n);
  const days = db.prepare(`SELECT account, what, COUNT(*) AS days, MIN(day) AS first, MAX(day) AS last FROM (
      SELECT DISTINCT account, query AS what, trading_day AS day FROM fetch WHERE status = 'ok' AND trading_day IS NOT NULL
      UNION SELECT account, what, day FROM covered_day
    ) GROUP BY account, what ORDER BY account, what`).all() as unknown as Summary['days'];
  const whole = createHash('sha256');
  for (const table of [...RAW_TABLES, 'check_state', ...USER_TABLES, ...VIEW_NAMES]) {
    const rows = [];
    for (const row of db.prepare(`SELECT * FROM ${table}`).iterate()) rows.push(createHash('sha256').update(JSON.stringify(Object.values(row))).digest('hex'));
    whole.update(`${table} ${rows.length}\n${rows.sort().join('\n')}\n`);
  }
  return { format: readFormatVersion(db), fetches: count('fetch'), rows: count('raw_row'), symbols: count('symbol_fact'), marks: countWritten(db), days: days.map((d) => ({ ...d })), digest: whole.digest('hex') };
}
