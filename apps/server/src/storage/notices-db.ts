// market.sqlite 裡的除權息公告原文（docs/tasks/trade-analysis.md 第 1 段）。
// - dividend_notice：一則一列，只增不改。主鍵是內容的雜湊：同一則重抓不多存，兩份資料之後合在一起也不重複、不互相蓋掉。
// - dividend_notice_day：哪一天的公告收過（整張表的發言日期，不管那天有沒有和股利有關的），看得出漏了哪幾天。
// - 這兩張和 market.sqlite 的其他表不一樣：來源只給最近一天，刪掉就補不回來。
// - 只多兩張表，market.sqlite 的格式版本不變：舊版的程式不看它們，退回舊版照樣開得起來。
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Micros } from '@istock/model';
import { inTransaction } from './format.ts';

export interface NoticeRow {
  venue: string;
  code: string;
  /** 發言日期 yyyy-mm-dd、時間 HHMMSS（台北）。 */
  day: string;
  time: string;
  subject: string;
  clause: string;
  text: string;
}
export interface NoticeSummary {
  total: number;
  /** 每個市場收過的日子，照先後。 */
  days: Record<string, string[]>;
}

export function initNotices(db: DatabaseSync): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS dividend_notice (
  id TEXT PRIMARY KEY,
  venue TEXT NOT NULL,
  code TEXT NOT NULL,
  said_day TEXT NOT NULL,
  said_time TEXT NOT NULL,
  subject TEXT NOT NULL,
  clause TEXT NOT NULL,
  body TEXT NOT NULL,
  seen_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS dividend_notice_day (
  venue TEXT NOT NULL,
  day TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (venue, day)
) WITHOUT ROWID;
`);
}

const noticeId = (n: NoticeRow) => createHash('sha256').update(JSON.stringify([n.venue, n.code, n.day, n.time, n.subject, n.clause, n.text])).digest('hex');

/** 存一個市場這次抓到的：公告與收過哪幾天在同一個交易裡。回新存了幾則。 */
export function saveNotices(db: DatabaseSync, venue: string, notices: readonly NoticeRow[], days: readonly string[], now: Micros): number {
  // 不用 INSERT OR IGNORE：它連「欄位不能是空的」也一起略過，會少存又不出聲
  const add = db.prepare('INSERT INTO dividend_notice (id, venue, code, said_day, said_time, subject, clause, body, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING');
  const addDay = db.prepare('INSERT INTO dividend_notice_day (venue, day, seen_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
  let added = 0;
  inTransaction(db, () => {
    for (const n of notices) added += Number(add.run(noticeId(n), n.venue, n.code, n.day, n.time, n.subject, n.clause, n.text, now).changes);
    for (const day of days) addDay.run(venue, day, now);
  });
  return added;
}

export function noticeSummary(db: DatabaseSync): NoticeSummary {
  const days: Record<string, string[]> = {};
  for (const r of db.prepare('SELECT venue, day FROM dividend_notice_day ORDER BY venue, day').all() as { venue: string; day: string }[]) (days[r.venue] ??= []).push(r.day);
  return { total: Number((db.prepare('SELECT count(*) AS n FROM dividend_notice').get() as { n: number }).n), days };
}
