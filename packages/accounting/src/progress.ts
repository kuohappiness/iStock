// 存到哪裡、還缺什麼（規格 3.4 第 7 點）：收集的程式每次都從資料庫算，不靠記得「上次做到哪」。只讀，不改任何一列。
// 要先 rebuild 過：庫存的狀態、缺的明細、可疑的都從整理層看；期貨與複委託沒有整理層，直接看原始層。
import type { DatabaseSync } from 'node:sqlite';
import { READERS, realizedIds } from './derive.ts';
import type { AccountType, Query } from './raw.ts';
import type { FetchRow } from './reader.ts';
import { isNear } from './clues.ts';
import type { Clue } from './clues.ts';
import type { Decimal } from './decimal.ts';
import type { Rebuilt } from './derive.ts';
import { Unreadable } from './reader.ts';

export interface AccountProgress {
  account: string; source: string; type: AccountType;
  /** 有哪一天的（庫存、餘額、交割款、保證金）查到了哪幾天。庫存只算明細每一筆都查到、有採用的。 */
  days: Partial<Record<Query, string[]>>;
  /** 庫存查了、但還不能用的日子：缺明細、可疑。 */
  unsettled: { day: string; state: string }[];
  /**
   * 已實現：最早查到哪一天、第一次每天的收集從哪一天查起、
   * 最早的那一天之後第一個沒查過的日子（到最後查過的那天都沒有洞的話，就是它的隔天）。
   */
  realized: { from: string; start: string; next: string } | undefined;
  /** 採用的已實現裡，最早的平倉是哪一天；一筆都沒有、或沒有整理層的帳戶（期貨、複委託）是 undefined。 */
  firstClose: string | undefined;
  /** 可疑、還沒有下文的：要用同樣的條件再查一次。at 是那一次查詢的時間（epoch 微秒）。 */
  recheck: ({ what: 'positions'; day: string; at: number } | { what: 'realized'; from: string; to: string; at: number })[];
  /** 哪幾個月有平倉的明細沒查到、或查到別種東西、還要再查一次的（從最近的排起）。 */
  missingLots: string[];
  /** 使用者還沒處理的對不上，每一種、每一個原因幾件。 */
  checks: { what: string; reason: string; count: number }[];
  /** 對不上的、找不到市場的是哪幾種形狀，各幾件（clues.ts）。 */
  clues: Clue[];
  /** 有幾檔找不到市場。 */
  unknownVenue: number;
  /** 原文存了、整理層看不懂的（券商改了格式）有幾件：再查也一樣，要改程式再重算。 */
  unreadable: number;
  /** 第一次查（成功或失敗都算；按「更新」的不算，那不是哪一天的）與最後一次查成功的時間。 */
  firstFetchedAt: number | undefined;
  lastFetchedAt: number | undefined;
}

type Range = { day_from: string; day_to: string; fetched_at: number; purpose: string };
const nextDay = (day: string): string => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** 已實現查過哪幾天：那天的帳算數之後才查的才算（reader.finalAt）。可疑的也算查過，它另外列在 recheck。 */
function realizedOf(ranges: readonly Range[], finalAt: (day: string) => number): AccountProgress['realized'] {
  if (!ranges.length) return undefined;
  const min = (list: readonly string[]) => list.reduce((a, b) => (a < b ? a : b));
  const covered = new Set<string>();
  for (const r of ranges) for (let day = r.day_from; day <= r.day_to && r.fetched_at >= finalAt(day); day = nextDay(day)) covered.add(day);
  const from = min(ranges.map((r) => r.day_from));
  const daily = ranges.filter((r) => r.purpose !== 'backfill');
  let next = from;
  while (covered.has(next)) next = nextDay(next);
  return { from, start: min((daily.length ? daily : ranges).map((r) => r.day_from)), next };
}

/** rebuilt 是最近一次重算回來的。 */
export function readProgress(db: DatabaseSync, rebuilt: Rebuilt = {}): AccountProgress[] {
  const accounts = db.prepare('SELECT account, source, account_type AS type, MIN(CASE WHEN purpose <> \'manual\' THEN fetched_at END) AS first, MAX(CASE WHEN status = \'ok\' THEN fetched_at END) AS last FROM fetch GROUP BY account, source, account_type ORDER BY account').all() as unknown as { account: string; source: string; type: AccountType; first: number | null; last: number | null }[];
  const ranges = db.prepare("SELECT day_from, day_to, fetched_at, purpose FROM fetch WHERE account = ? AND query = 'realized' AND status = 'ok'");
  const dated = db.prepare("SELECT DISTINCT query, trading_day AS day FROM fetch WHERE account = ? AND status = 'ok' AND trading_day IS NOT NULL AND query <> 'positions' ORDER BY trading_day");
  // 看不懂的不算可疑：原文已經存了，再查也不會變懂。
  const positions = db.prepare(`SELECT day, state FROM covered_day v WHERE account = ? AND what = 'positions'
    AND NOT EXISTS (SELECT 1 FROM check_item c WHERE c.account = v.account AND c.what = 'positions' AND c.day = v.day AND c.reason LIKE 'unreadable%') ORDER BY day`);
  const unreadable = db.prepare("SELECT COUNT(*) AS count FROM check_item WHERE account = ? AND reason LIKE 'unreadable%'");
  // 清單的每一筆（0 股的不算）都查到明細了沒。查到、但加起來和上一層不一樣的也算查到：再查也是一樣，已經列進 check_item。
  const rawPositions = db.prepare(`SELECT p.trading_day AS day, MAX((SELECT COUNT(DISTINCT d.parent_seq) FROM fetch d WHERE d.account = p.account AND d.query = 'position_lots' AND d.parent_fetch = p.id AND d.status = 'ok')
      >= (SELECT COUNT(*) FROM raw_row r WHERE r.fetch_id = COALESCE(p.same_as, p.id) AND CAST(json_extract(r.json, '$.quantity') AS REAL) <> 0)) AS complete
    FROM fetch p WHERE p.account = ? AND p.query = 'positions' AND p.status = 'ok' AND p.trading_day IS NOT NULL GROUP BY p.trading_day ORDER BY p.trading_day`);
  const firstClose = db.prepare('SELECT MIN(close_day) AS day FROM realized WHERE account = ?');
  const suspicious = db.prepare(`SELECT c.what, c.day, f.day_from, f.day_to, f.fetched_at FROM check_item c JOIN fetch f ON f.id = c.ref_id
    WHERE c.account = ? AND ((c.what = 'realized' AND c.reason = 'fewer') OR (c.what = 'positions' AND c.reason = 'empty')) ORDER BY f.fetched_at`);
  const missing = db.prepare("SELECT DISTINCT substr(day, 1, 7) AS month FROM check_item WHERE account = ? AND what = 'realized_lots' AND reason = 'missing' ORDER BY month DESC");
  const checks = db.prepare('SELECT c.what, c.reason, COUNT(*) AS count FROM check_item c LEFT JOIN check_state s ON s.item_id = c.item_id WHERE c.account = ? AND COALESCE(s.handled, 0) = 0 GROUP BY c.what, c.reason ORDER BY c.what, c.reason');
  const unknown = db.prepare("SELECT COUNT(*) AS count FROM (SELECT DISTINCT instrument FROM position_day WHERE account = ?1 UNION SELECT DISTINCT instrument FROM realized WHERE account = ?1) WHERE instrument LIKE 'UNKNOWN:%'");
  return accounts.map(({ account, source, type, first, last }) => {
    const days: AccountProgress['days'] = {};
    for (const { query, day } of dated.all(account) as { query: Query; day: string }[]) (days[query] ??= []).push(day);
    // 證券帳戶的可疑（突然變空）看整理層；期貨與複委託沒有整理層，只看原始層。
    const adopted = new Map((positions.all(account) as { day: string; state: string }[]).map((r) => [r.day, r.state]));
    const states = (rawPositions.all(account) as { day: string; complete: number }[]).map((r) => ({ day: r.day, state: adopted.get(r.day) === 'suspicious' ? 'suspicious' : r.complete ? 'ok' : 'lots_missing' }));
    const held = states.filter((s) => s.state === 'ok').map((s) => s.day);
    if (held.length) days.positions = held;
    return {
      account, source, type, days, unsettled: states.filter((s) => s.state !== 'ok').map(({ day, state }) => ({ day, state })),
      realized: realizedOf(ranges.all(account) as unknown as Range[], READERS[source]?.finalAt ?? (() => 0)),
      firstClose: (firstClose.get(account) as { day: string | null }).day ?? undefined,
      recheck: (suspicious.all(account) as { what: string; day: string; day_from: string; day_to: string; fetched_at: number }[]).map((r) => (r.what === 'positions' ? { what: 'positions', day: r.day, at: r.fetched_at } : { what: 'realized', from: r.day_from, to: r.day_to, at: r.fetched_at })),
      missingLots: [...new Set([...(missing.all(account) as { month: string }[]).map((r) => r.month), ...(rebuilt[account]?.again ?? [])])].sort().reverse(),
      clues: rebuilt[account]?.clues ?? [],
      checks: (checks.all(account) as { what: string; reason: string; count: number }[]).map((r) => ({ ...r })),
      unknownVenue: (unknown.get(account) as { count: number }).count, unreadable: (unreadable.get(account) as { count: number }).count, firstFetchedAt: first ?? undefined, lastFetchedAt: last ?? undefined,
    };
  });
}

/** 資料庫裡最早的那一次查詢：編號全域唯一、只增不改，拿來認「還是不是同一份資料庫」。空的是 undefined。 */
export const firstFetch = (db: DatabaseSync): string | undefined => (db.prepare('SELECT id FROM fetch ORDER BY fetched_at, rowid LIMIT 1').get() as { id: string } | undefined)?.id;

/**
 * 剛查到的已實現清單裡，第幾筆要查明細：明細已經齊的不用再查。內容完全一樣的好幾筆分不出誰是誰，缺一筆就整組都查。
 * 連兩次給一樣的別種東西的也不再問（rebuilt 是最近一次重算回來的）。看不懂、或不是證券帳戶的全部都查。
 */
export function needsLots(db: DatabaseSync, source: string, account: string, rows: readonly FetchRow[], rebuilt: Rebuilt = {}): number[] {
  const all = rows.map((_, seq) => seq);
  const reader = READERS[source];
  const type = db.prepare('SELECT type FROM account WHERE account = ?').get(account) as { type: string } | undefined;
  if (!reader || type?.type !== 'securities') return all;
  let ids: { group: string; id: string }[];
  try { ids = realizedIds(account, reader.realized(rows)); } catch (error) { if (error instanceof Unreadable) return all; throw error; }
  const complete = db.prepare('SELECT lots_complete FROM realized WHERE realized_id = ?');
  const wanted = new Set(ids.filter(({ id }) => (complete.get(id) as { lots_complete: number } | undefined)?.lots_complete !== 1 && !rebuilt[account]?.settled.has(id)).map((x) => x.group));
  return all.filter((seq) => wanted.has(ids[seq]!.group));
}

/**
 * 「還沒賣的批」和「平倉配到的批」價格寫法一不一樣（規格第 2 段）：同一天、同一檔、同一種，兩邊都看得到的才比，還沒賣的一批一批比。
 * same 平倉的裡面有一樣的價格；near 有很接近但不相等的（寫法不同，編號會對不起來）；other 其他（在別的價位買的，不能比）。
 * 不算 near 的：那個平倉的價格已經有一樣的庫存；兩邊都落在升降單位上（差一檔的兩筆成交）。
 */
export function comparePrices(db: DatabaseSync): { same: number; near: number; other: number } {
  const pairs = db.prepare(`SELECT DISTINCT o.account || '|' || o.instrument || '|' || o.kind || '|' || o.direction || '|' || o.open_day || '|' AS lots, a.source, i.symbol, i.price_decimals AS decimals, o.price, c.price AS closed
    FROM open_lot o JOIN realized r ON r.account = o.account AND r.instrument = o.instrument AND r.kind = o.kind AND r.direction = o.direction
    JOIN closed_lot c ON c.realized_id = r.realized_id AND c.open_day = o.open_day JOIN instrument i ON i.instrument = o.instrument JOIN account a ON a.account = o.account WHERE o.price > 0 AND c.price > 0`).all() as { lots: string; source: string; symbol: string; decimals: number; price: number; closed: number }[];
  const found = new Map<string, 'same' | 'near' | 'other'>();
  const matched = new Set(pairs.filter((p) => p.price === p.closed).map((p) => p.lots + p.closed));
  for (const { lots, source, symbol, decimals, price, closed } of pairs) {
    const key = lots + price;
    const [a, b] = [price, closed].map((n) => ({ n: BigInt(n), s: decimals })) as [Decimal, Decimal];
    const onTick = (value: Decimal) => READERS[source]?.onTick(symbol, value) === true;
    const now = price === closed ? 'same' : isNear(a, b) && !matched.has(lots + closed) && !(onTick(a) && onTick(b)) ? 'near' : 'other';
    const old = found.get(key);
    if (now === 'same' || !old || (now === 'near' && old === 'other')) found.set(key, now);
  }
  const out = { same: 0, near: 0, other: 0 };
  for (const result of found.values()) out[result]++;
  return out;
}
