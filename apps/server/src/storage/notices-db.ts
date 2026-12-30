// market.sqlite 裡的除權息公告原文（docs/tasks/trade-analysis.md 第 1 段）。
// - dividend_notice：一則一列，只增不改。主鍵是內容的雜湊：同一則重抓不多存，兩份資料之後合在一起也不重複、不互相蓋掉。
// - dividend_notice_day：哪一天的公告收過（整張表的發言日期，不管那天有沒有和股利有關的），看得出漏了哪幾天。
// - 這兩張和 market.sqlite 的其他表不一樣：來源只給最近一天，刪掉就補不回來。
// - 可以寫成一個檔、從檔合回來（exportNotices、importNotices）：放進 K 棒資料模組的私人 repo（sources/kbars-dividends.ts），換機器、market.sqlite 重建時都拿得回來。
// - 只多兩張表，market.sqlite 的格式版本不變：舊版的程式不看它們，退回舊版照樣開得起來。
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isTradingDayText } from '@istock/model';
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

/** 有多少、內容是不是一樣（只看公告與日子，不看什麼時候看到的）。 */
export interface NoticeDigest { notices: number; days: number; through: string; contentSha256: string }
/** 從檔合進來：檔裡有多少、新存了幾則。bad：不是這種檔、或有一列不對，整個檔不收；newer：檔的格式比這版程式新。 */
export type NoticeImport = { ok: true; notices: number; days: number; through: string; added: number } | { ok: false; reason: 'bad' | 'newer' };

export const NOTICE_FILE_FORMAT = 'istock-kbars-dividends';
export const NOTICE_FILE_VERSION = 1;

const TABLES = `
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
`;

export function initNotices(db: DatabaseSync): void {
  db.exec(TABLES);
}

const noticeId = (n: NoticeRow) => createHash('sha256').update(JSON.stringify([n.venue, n.code, n.day, n.time, n.subject, n.clause, n.text])).digest('hex');
/** 來源在字的中間截斷時會留下半個字，存進資料庫讀回來就不一樣、雜湊對不上：先換成讀得回來的。 */
const readable = (n: NoticeRow): NoticeRow => ({ ...n, code: n.code?.toWellFormed(), time: n.time.toWellFormed(), subject: n.subject.toWellFormed(), clause: n.clause.toWellFormed(), text: n.text.toWellFormed() });

/** 存一個市場這次抓到的：公告與收過哪幾天在同一個交易裡。回新存了幾則。 */
export function saveNotices(db: DatabaseSync, venue: string, notices: readonly NoticeRow[], days: readonly string[], now: Micros): number {
  // 不用 INSERT OR IGNORE：它連「欄位不能是空的」也一起略過，會少存又不出聲
  const add = db.prepare('INSERT INTO dividend_notice (id, venue, code, said_day, said_time, subject, clause, body, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING');
  const addDay = db.prepare('INSERT INTO dividend_notice_day (venue, day, seen_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
  let added = 0;
  inTransaction(db, () => {
    for (const n of notices.map(readable)) added += Number(add.run(noticeId(n), n.venue, n.code, n.day, n.time, n.subject, n.clause, n.text, now).changes);
    for (const day of days) addDay.run(venue, day, now);
  });
  return added;
}

export function noticeSummary(db: DatabaseSync): NoticeSummary {
  const days: Record<string, string[]> = {};
  for (const r of db.prepare('SELECT venue, day FROM dividend_notice_day ORDER BY venue, day').all() as { venue: string; day: string }[]) (days[r.venue] ??= []).push(r.day);
  return { total: Number((db.prepare('SELECT count(*) AS n FROM dividend_notice').get() as { n: number }).n), days };
}

export function noticeDigest(db: DatabaseSync): NoticeDigest {
  const hash = createHash('sha256');
  const out = { notices: 0, days: 0, through: '' };
  for (const r of db.prepare('SELECT id FROM dividend_notice ORDER BY id').iterate() as Iterable<{ id: string }>) { hash.update(`${r.id}\n`); out.notices++; }
  for (const r of db.prepare('SELECT venue, day FROM dividend_notice_day ORDER BY venue, day').iterate() as Iterable<{ venue: string; day: string }>) {
    hash.update(`${r.venue} ${r.day}\n`);
    out.days++;
    if (r.day > out.through) out.through = r.day;
  }
  return { ...out, contentSha256: hash.digest('hex') };
}

type StoredNotice = { id: string; venue: string; code: string; said_day: string; said_time: string; subject: string; clause: string; body: string; seen_at: number };
type StoredDay = { venue: string; day: string; seen_at: number };
const noticesOf = (db: DatabaseSync) => db.prepare('SELECT id, venue, code, said_day, said_time, subject, clause, body, seen_at FROM dividend_notice ORDER BY id').iterate() as Iterable<StoredNotice>;
const daysOf = (db: DatabaseSync) => db.prepare('SELECT venue, day, seen_at FROM dividend_notice_day ORDER BY venue, day').iterate() as Iterable<StoredDay>;
// 兩邊都有的留比較早看到的時間。
const ADD = 'INSERT INTO dividend_notice (id, venue, code, said_day, said_time, subject, clause, body, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET seen_at = min(seen_at, excluded.seen_at)';
const ADD_DAY = 'INSERT INTO dividend_notice_day (venue, day, seen_at) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET seen_at = min(seen_at, excluded.seen_at)';

const idOf = (r: StoredNotice) => noticeId({ venue: r.venue, code: r.code, day: r.said_day, time: r.said_time, subject: r.subject, clause: r.clause, text: r.body });

/** 主鍵和內容對不上的（以前存的半個字）：換成對的主鍵。 */
function rekey(db: DatabaseSync): void {
  const wrong = [...noticesOf(db)].filter((r) => r.id !== idOf(r));
  if (!wrong.length) return;
  inTransaction(db, () => {
    for (const r of wrong) {
      db.prepare(ADD).run(idOf(r), r.venue, r.code, r.said_day, r.said_time, r.subject, r.clause, r.body, r.seen_at);
      db.prepare('DELETE FROM dividend_notice WHERE id = ?').run(r.id);
    }
  });
}

function copyNotices(from: DatabaseSync, to: DatabaseSync): void {
  inTransaction(to, () => {
    const add = to.prepare(ADD);
    const addDay = to.prepare(ADD_DAY);
    for (const r of noticesOf(from)) add.run(r.id, r.venue, r.code, r.said_day, r.said_time, r.subject, r.clause, r.body, r.seen_at);
    for (const r of daysOf(from)) addDay.run(r.venue, r.day, r.seen_at);
  });
}

/** 全部寫成一個新的檔（path 還不能存在）。 */
export function exportNotices(db: DatabaseSync, path: string): NoticeDigest {
  rekey(db);
  const out = new DatabaseSync(path);
  try {
    out.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;');
    out.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
    out.exec(TABLES);
    copyNotices(db, out);
    const digest = noticeDigest(out);
    const meta = out.prepare('INSERT INTO meta VALUES (?, ?)');
    for (const [key, value] of Object.entries({ format: NOTICE_FILE_FORMAT, formatVersion: NOTICE_FILE_VERSION, through: digest.through, contentSha256: digest.contentSha256 })) meta.run(key, String(value));
    return digest;
  } finally {
    out.close();
  }
}

/** 檔裡的合進來，只補沒有的。先看過每一列（主鍵要等於內容的雜湊、日期是真的日子），有一處不對整個檔不收。 */
export function importNotices(db: DatabaseSync, path: string): NoticeImport {
  let file: DatabaseSync | undefined;
  try {
    let digest: NoticeDigest;
    try {
      file = new DatabaseSync(path, { readOnly: true });
      const meta = Object.fromEntries((file.prepare('SELECT key, value FROM meta').all() as { key: string; value: string }[]).map((r) => [r.key, r.value]));
      if (meta.format !== NOTICE_FILE_FORMAT) return { ok: false, reason: 'bad' };
      if (Number(meta.formatVersion) > NOTICE_FILE_VERSION) return { ok: false, reason: 'newer' };
      for (const r of noticesOf(file)) if (r.id !== idOf(r) || !isTradingDayText(r.said_day) || !Number.isSafeInteger(r.seen_at)) return { ok: false, reason: 'bad' };
      for (const r of daysOf(file)) if (!r.venue || !isTradingDayText(r.day) || !Number.isSafeInteger(r.seen_at)) return { ok: false, reason: 'bad' };
      digest = noticeDigest(file);
      if (digest.contentSha256 !== meta.contentSha256) return { ok: false, reason: 'bad' };
    } catch { return { ok: false, reason: 'bad' }; }
    const count = () => Number((db.prepare('SELECT count(*) AS n FROM dividend_notice').get() as { n: number }).n);
    const before = count();
    copyNotices(file, db);
    return { ok: true, notices: digest.notices, days: digest.days, through: digest.through, added: count() - before };
  } finally {
    try { file?.close(); } catch { /* 沒開成 */ }
  }
}
