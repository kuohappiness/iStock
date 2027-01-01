// market.sqlite 裡的每股股利、換發率與報酬指數（docs/tasks/trade-analysis.md 3.4、3.5）。
// - share_rev：哪一檔、哪一天、哪一張表寫了什麼，只增不改：內容變了加一筆新的（seq 往後數），最新的生效、舊的留著。
//   這次問的那一段裡以前有、現在沒有的（取消、改到別天、更正拿掉），加一筆空的。
// - 主鍵用代號、不含市場：同一家公司從上櫃轉上市，兩邊的都找得到。全部的代號都存，下市的也在。
// - 明細頁的答案另外一份（來源的名字加 .detail），比表上那一筆舊的不算數，要重問。
// - index_day：指數一天一個數字，官方改了就換掉。
// - 都能重抓，和公告不一樣：market.sqlite 刪掉時從頭抓。只多兩張表，格式版本不變。
import type { DatabaseSync } from 'node:sqlite';
import type { Micros } from '@istock/model';
import { inTransaction } from './format.ts';

/** 表上寫的那幾格，照字面存（adapters/twse-tpex/src/shares.ts 的 ShareBody）。 */
export type ShareBodyRecord = Record<string, unknown>;
/** body 沒有：問過明細、沒有答案。 */
export interface ShareRowInput { code: string; day: string; body?: object | undefined }
export interface ShareRange { from: string; to: string }
/** refused：和以前存的差太多（整份是空的，或少了一半以上），多半是回應不完整，整批不收。 */
export type SavedShares = { ok: true; added: number; changed: number; gone: number } | { ok: false; refused: 'shrunk' };
export interface PendingDetail { code: string; day: string; key: string }
/** body：現在存著的那一份，補的時候別的格照舊。 */
export interface PendingRights extends PendingDetail { body: ShareBodyRecord }
export interface ShareRecord { source: string; venue: string; code: string; day: string; body: ShareBodyRecord }
export interface ShareRecords {
  shares: ShareRecord[];
  /** 這幾檔的公告，照先後。 */
  notices: { code: string; text: string }[];
  actions: { code: string; day: string; kind: string | null }[];
}
export interface ShareSummary {
  /** 各張表現在有幾筆、從哪天到哪天、改過幾次。 */
  sources: Record<string, { rows: number; from: string; to: string; revisions: number; /** 有現金增資的，和其中認購價、認購率都有的。 */ rights: number; priced: number }>;
  indexes: Record<string, { days: number; from: string; to: string }>;
}
export interface IndexValue { day: string; value: string }

const TABLES = `
CREATE TABLE IF NOT EXISTS share_rev (
  code TEXT NOT NULL,
  day TEXT NOT NULL,
  source TEXT NOT NULL,
  seq INTEGER NOT NULL,
  venue TEXT NOT NULL,
  body TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (code, day, source, seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS share_rev_source ON share_rev (source, day);
CREATE TABLE IF NOT EXISTS index_day (
  idx TEXT NOT NULL,
  day TEXT NOT NULL,
  value TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (idx, day)
) WITHOUT ROWID;
`;
/** 每一檔每一天每一張表最新的那一筆：SQLite 的 max() 會連那一列的其他欄一起給。 */
const latest = (where: string) => `SELECT code, day, source, max(seq) AS seq, venue, body, seen_at FROM share_rev WHERE ${where} GROUP BY code, day, source`;
const DETAIL = '.detail';
const RIGHTS = ['rightsPrice', 'rightsRatio'];
const NUMBERS = ['cash', 'stock', 'ratio', 'refund', ...RIGHTS];
/** 少於這麼多筆不判斷「少太多」。 */
const FEW = 4;

export function initShares(db: DatabaseSync): void {
  db.exec(TABLES);
}

interface Rev { code: string; day: string; source: string; seq: number; venue: string; body: string; seen_at: number }
const revs = (db: DatabaseSync, where: string, ...values: (string | number)[]) => db.prepare(latest(where)).all(...values) as unknown as Rev[];
const isThere = (r: Rev) => r.body !== '';
const textOf = (body: object | undefined): string => (body ? JSON.stringify(Object.fromEntries(Object.entries(body).sort(([a], [b]) => (a < b ? -1 : 1)))) : '');

export function saveShares(db: DatabaseSync, source: string, venue: string, rows: readonly ShareRowInput[], range: ShareRange | undefined, now: Micros, sure = false): SavedShares {
  const next = new Map<string, { code: string; day: string; body: string }>();
  for (const r of rows) {
    const key = `${r.code} ${r.day}`;
    const same = next.get(key);
    const body = textOf(r.body);
    if (!same || same.body === body) { next.set(key, { code: r.code, day: r.day, body }); continue; }
    // 同一檔同一天寫了兩次又不一樣：分不出哪個對，當成拿不到。
    const [a, b] = [JSON.parse(same.body || '{}'), JSON.parse(body || '{}')] as [ShareBodyRecord, ShareBodyRecord];
    const both = { ...a, ...b };
    const differs = (name: string) => a[name] !== b[name];
    // 只有認購價、認購率不一樣的，別的數字照舊。
    const all = Object.keys(both).some((name) => !RIGHTS.includes(name) && differs(name));
    const kept = Object.entries(both).filter(([name]) => name === 'rights' || NUMBERS.includes(name) || !all).map(([name, value]) => [name, name !== 'rights' && (all || differs(name)) ? null : value]);
    next.set(key, { code: r.code, day: r.day, body: textOf(Object.fromEntries(kept) as object) });
  }
  const before = range ? revs(db, "source = ? AND day BETWEEN ? AND ?", source, range.from, range.to).filter(isThere) : [];
  const gone = before.filter((r) => !next.has(`${r.code} ${r.day}`));
  if (!sure && gone.length && (!next.size || (before.length >= FEW && gone.length * 2 > before.length))) return { ok: false, refused: 'shrunk' };
  const last = db.prepare('SELECT seq, body FROM share_rev WHERE code = ? AND day = ? AND source = ? ORDER BY seq DESC LIMIT 1');
  const add = db.prepare('INSERT INTO share_rev (code, day, source, seq, venue, body, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const again = db.prepare('UPDATE share_rev SET seen_at = ? WHERE code = ? AND day = ? AND source = ? AND seq = ?');
  // 明細要比表上那一筆新才算數。時鐘倒退過也要分得出先後，所以至少接在另一邊的後面。
  const isDetail = source.endsWith(DETAIL);
  const other = db.prepare('SELECT max(seen_at) AS at FROM share_rev WHERE code = ? AND day = ? AND source = ?');
  const after = (r: { code: string; day: string }) => {
    const at = (other.get(r.code, r.day, isDetail ? source.slice(0, -DETAIL.length) : source + DETAIL) as { at: number | null }).at;
    return at === null ? now : Math.max(now, isDetail ? at : at + 1);
  };
  const out = { ok: true as const, added: 0, changed: 0, gone: gone.length };
  inTransaction(db, () => {
    for (const r of next.values()) {
      const old = last.get(r.code, r.day, source) as { seq: number; body: string } | undefined;
      if (old?.body === r.body) {
        // 明細重問過：記下時間，和表上那一筆比新舊用。
        if (isDetail) again.run(after(r), r.code, r.day, source, old.seq);
        continue;
      }
      add.run(r.code, r.day, source, (old?.seq ?? 0) + 1, venue, r.body, after(r));
      if (old) out.changed++; else out.added++;
    }
    for (const r of gone) add.run(r.code, r.day, source, r.seq + 1, r.venue, '', now);
  });
  return out;
}

const keyOf = (r: Pick<Rev, 'code' | 'day' | 'source'>) => `${r.code} ${r.day} ${r.source}`;

const newestFirst = (a: PendingDetail, b: PendingDetail) => (a.day < b.day ? 1 : a.day > b.day ? -1 : a.code < b.code ? -1 : 1);

/** 要問明細的，新的在前：沒問過、問過之後表上改了，或在 before 以前問過、沒有答案。 */
export function pendingDetails(db: DatabaseSync, source: string, before: Micros): PendingDetail[] {
  const details = new Map(revs(db, 'source = ?', source + DETAIL).map((r) => [`${r.code} ${r.day}`, r]));
  // 大部分的列不用問明細，在 SQL 裡先挑掉，不搬出來。
  const asks = db.prepare(`SELECT * FROM (${latest('source = ?')}) WHERE body LIKE '%"detail":%'`).all(source) as unknown as Rev[];
  return asks.flatMap((r) => {
    const { detail } = JSON.parse(r.body) as { detail?: unknown };
    if (typeof detail !== 'string' || !detail) return [];
    const have = details.get(`${r.code} ${r.day}`);
    return have && have.seen_at >= r.seen_at && (have.body || have.seen_at >= before) ? [] : [{ code: r.code, day: r.day, key: detail }];
  }).sort(newestFirst);
}

/** 有現金增資、但沒有認購價或認購率那一格的（以前的版本存的），新的在前。source 是數字所在的那一份：結果表，或明細。 */
export function pendingRights(db: DatabaseSync, source: string): PendingRights[] {
  const old = db.prepare(`SELECT * FROM (${latest('source = ?')}) WHERE body LIKE '%"rights":true%' AND NOT (body LIKE '%"rightsPrice":%' AND body LIKE '%"rightsRatio":%')`).all(source) as unknown as Rev[];
  const row = (r: Rev, key: string) => ({ code: r.code, day: r.day, key, body: JSON.parse(r.body) as ShareBodyRecord });
  if (!source.endsWith(DETAIL)) return old.map((r) => row(r, '')).sort(newestFirst);
  const tables = new Map(revs(db, 'source = ?', source.slice(0, -DETAIL.length)).filter(isThere).map((r) => [`${r.code} ${r.day}`, r]));
  return old.flatMap((r) => {
    const own = tables.get(`${r.code} ${r.day}`);
    // 表上改過、整份明細還要重問的，不在這裡補。
    if (!own || r.seen_at < own.seen_at) return [];
    const { detail } = JSON.parse(own.body) as { detail?: unknown };
    return typeof detail === 'string' && detail ? [row(r, detail)] : [];
  }).sort(newestFirst);
}

export function readShares(db: DatabaseSync, codes: readonly string[]): ShareRecords {
  const list = JSON.stringify(codes);
  const all = revs(db, "code IN (SELECT value FROM json_each(?))", list).filter(isThere);
  const byKey = new Map(all.map((r) => [keyOf(r), r]));
  const shares = all.filter((r) => !r.source.endsWith(DETAIL)).map((r): ShareRecord => {
    const own = JSON.parse(r.body) as ShareBodyRecord;
    const detail = byKey.get(keyOf({ ...r, source: r.source + DETAIL }));
    if (own.detail === undefined || !detail || detail.seen_at < r.seen_at) return { source: r.source, venue: r.venue, code: r.code, day: r.day, body: own };
    const body = { ...own, ...JSON.parse(detail.body) as ShareBodyRecord };
    // 表上說有、明細讀不到的，仍然是「拿不到」；「權」也可能只是現金增資。
    if (own.stock === null && body.stock === null && body.rights) delete body.stock;
    return { source: r.source, venue: r.venue, code: r.code, day: r.day, body };
  });
  const notices = db.prepare('SELECT code, body AS text FROM dividend_notice WHERE code IN (SELECT value FROM json_each(?)) ORDER BY code, said_day, said_time, seen_at').all(list) as { code: string; text: string }[];
  const actions = db.prepare(`SELECT substr(instrument, 6) AS code, trading_day AS day, kind FROM corporate_action
    WHERE instrument IN (SELECT 'TWSE:' || value FROM json_each(?) UNION ALL SELECT 'TPEX:' || value FROM json_each(?)) ORDER BY code, day`).all(list, list) as ShareRecords['actions'];
  return { shares, notices: notices.map((r) => ({ ...r })), actions: actions.map((r) => ({ ...r })) };
}

export function shareSummary(db: DatabaseSync): ShareSummary {
  const out: ShareSummary = { sources: {}, indexes: {} };
  for (const r of db.prepare(`SELECT source, count(*) AS n, min(day) AS a, max(day) AS b, sum(seq - 1) AS c,
    sum(body LIKE '%"rights":true%') AS r, sum(body LIKE '%"rightsPrice":"%' AND body LIKE '%"rightsRatio":"%') AS p FROM (${latest('1')}) WHERE body <> '' GROUP BY source ORDER BY source`).all() as { source: string; n: number; a: string; b: string; c: number; r: number; p: number }[])
    out.sources[r.source] = { rows: r.n, from: r.a, to: r.b, revisions: r.c, rights: r.r, priced: r.p };
  for (const r of db.prepare('SELECT idx, count(*) AS n, min(day) AS a, max(day) AS b FROM index_day GROUP BY idx').all() as { idx: string; n: number; a: string; b: string }[]) out.indexes[r.idx] = { days: r.n, from: r.a, to: r.b };
  return out;
}

export function saveIndexDays(db: DatabaseSync, index: string, days: readonly IndexValue[], now: Micros): number {
  const put = db.prepare('INSERT INTO index_day (idx, day, value, seen_at) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value, seen_at = excluded.seen_at WHERE value <> excluded.value');
  let saved = 0;
  inTransaction(db, () => { for (const d of days) saved += Number(put.run(index, d.day, d.value, now).changes); });
  return saved;
}

export function indexDays(db: DatabaseSync, index: string, from: string): IndexValue[] {
  return (db.prepare('SELECT day, value FROM index_day WHERE idx = ? AND day >= ? ORDER BY day').all(index, from) as unknown as IndexValue[]).map((r) => ({ ...r }));
}
