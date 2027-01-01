// 給交易分析算的（docs/tasks/trade-analysis.md 第 3 段）：這幾個帳戶的全部平倉、每一批、庫存、查過哪幾天，和使用者自己寫的。只讀，不改任何一列。
// 數字照檢視表的：金額是元、價格與股數是一般的小數。沒有的是 null，不是 0。要先 rebuild 過。
import type { DatabaseSync } from 'node:sqlite';
import type { FeePlanRow, HoldingMark } from './user.ts';
import type { Direction, Kind } from './reader.ts';

interface Of { account: string; instrument: string; kind: Kind; direction: Direction }
export interface TradingFacts {
  accounts: { account: string; /** 哪一家券商。 */ source: string; /** 庫存與已實現都查成了的時間（epoch 微秒），取比較早的那個；有一種還沒查成是 null。 */ at: number | null }[];
  /** 買賣過的每一檔的股名；不知道的沒有。 */
  names: { instrument: string; name: string }[];
  realized: (Of & {
    id: string; closeDay: string; price: number; quantity: number; pnl: number; closeCost: number | null;
    /** 還沒配齊的是 null。 */
    lots: { tradeId: string | null; openDay: string; openPrice: number; quantity: number; fee: number | null; tax: number | null; interest: number; borrowFee: number; dividendInPnl: number | null }[] | null;
  })[];
  openLots: (Of & { tradeId: string | null; openDay: string; openPrice: number; quantity: number; asOf: string; fee: number | null })[];
  /** averagePrice、unrealized 是券商給的均價與未實現損益；lots 是每一批的明細都有了沒。 */
  positionDays: (Of & { day: string; quantity: number; averagePrice: number | null; unrealized: number | null; lots: boolean })[];
  covered: { account: string; what: 'positions' | 'realized'; day: string; state: string }[];
  marks: { instrument: string; mark: HoldingMark }[];
  received: { account: string; instrument: string; day: string; amount: number }[];
  feePlans: (FeePlanRow & { account: string })[];
}

/** accounts：只給這幾個代稱的（還沒確認是誰的不給）；證券帳戶以外的本來就沒有整理。標記不分帳戶，全部都給。 */
export function readTradingFacts(db: DatabaseSync, accounts: readonly string[]): TradingFacts {
  const rows = <T>(sql: string, ...values: string[]): T[] => db.prepare(sql).all(...values).map((r) => ({ ...r }) as T);
  const last = (what: string) => `(SELECT MAX(f.fetched_at) FROM covered_day c JOIN fetch f ON f.id = c.fetch_id WHERE c.account = a.account AND c.what = '${what}' AND c.state IN ('ok', 'lots_missing'))`;
  // MIN 有一個是 NULL 就是 NULL。
  const known = rows<TradingFacts['accounts'][number]>(`SELECT account, source, MIN(${last('positions')}, ${last('realized')}) AS at FROM account a WHERE type = 'securities' ORDER BY account`).filter((a) => accounts.includes(a.account));
  const names = JSON.stringify(known.map((a) => a.account));
  const MINE = 'account IN (SELECT value FROM json_each(?))';
  const OF = 'account, instrument, kind, direction';

  const realized = rows<Omit<TradingFacts['realized'][number], 'lots'>>(
    `SELECT realized_id AS id, ${OF}, close_day AS closeDay, price, quantity, pnl, close_cost AS closeCost FROM v_realized WHERE ${MINE} ORDER BY close_day, realized_id`, names);
  // 沒配齊的，重算時一批都不寫。
  const lots = new Map<string, NonNullable<TradingFacts['realized'][number]['lots']>>();
  for (const { id, ...lot } of rows<NonNullable<TradingFacts['realized'][number]['lots']>[number] & { id: string }>(
    `SELECT realized_id AS id, trade_id AS tradeId, open_day AS openDay, open_price AS openPrice, quantity, fee, tax, COALESCE(interest, 0) AS interest, COALESCE(borrow_fee, 0) AS borrowFee, ex_dividend AS dividendInPnl
     FROM v_closed_lot WHERE ${MINE} ORDER BY realized_id, lot_no`, names)) { const list = lots.get(id); if (list) list.push(lot); else lots.set(id, [lot]); }
  return {
    accounts: known,
    names: rows(`SELECT DISTINCT instrument, name FROM (SELECT instrument, name, account FROM v_realized UNION ALL SELECT instrument, name, account FROM v_open_lot UNION ALL SELECT instrument, name, account FROM v_position_day) WHERE name IS NOT NULL AND ${MINE} ORDER BY instrument`, names),
    realized: realized.map((r) => ({ ...r, lots: lots.get(r.id) ?? null })),
    openLots: rows(`SELECT trade_id AS tradeId, ${OF}, open_day AS openDay, price AS openPrice, quantity, as_of_day AS asOf, fee FROM v_open_lot WHERE ${MINE} ORDER BY account, instrument, open_day, trade_id`, names),
    positionDays: rows<Omit<TradingFacts['positionDays'][number], 'lots'> & { lots: number }>(
      `SELECT ${OF}, trading_day AS day, quantity, avg_price AS averagePrice, unrealized, lots_complete AS lots FROM v_position_day WHERE ${MINE} ORDER BY trading_day, account, instrument, kind`, names).map((p) => ({ ...p, lots: p.lots === 1 })),
    covered: rows(`SELECT account, what, day, state FROM v_covered_day WHERE ${MINE} ORDER BY day, account, what`, names),
    marks: rows('SELECT instrument, mark FROM v_holding_mark ORDER BY instrument'),
    received: rows(`SELECT account, instrument, ex_day AS day, amount FROM v_dividend_received WHERE ${MINE} ORDER BY account, instrument, ex_day`, names),
    feePlans: rows(`SELECT account, from_day AS "from", discount, min_fee AS minFee, basis FROM v_fee_plan WHERE ${MINE} ORDER BY account, from_day`, names),
  };
}
