// 給交易分析算的（docs/tasks/trade-analysis.md 第 3 段）：這幾個帳戶的全部平倉、每一批、庫存、查過哪幾天，和使用者自己寫的。只讀檢視表，不改任何一列。
// 數字照檢視表的：金額是元、價格與股數是一般的小數。沒有的是 null，不是 0。要先 rebuild 過。
import type { DatabaseSync } from 'node:sqlite';
import type { FeePlanRow, HoldingMark } from './user.ts';
import type { Direction, Kind } from './reader.ts';

interface Of { account: string; instrument: string; kind: Kind; direction: Direction }
export interface TradingFacts {
  accounts: { account: string; /** 哪一家券商。 */ source: string }[];
  realized: (Of & {
    id: string; closeDay: string; price: number; quantity: number; pnl: number; closeCost: number | null;
    /** 還沒配齊的是 null。 */
    lots: { tradeId: string | null; openDay: string; openPrice: number; quantity: number; fee: number | null; tax: number | null; interest: number; borrowFee: number; dividendInPnl: number | null }[] | null;
  })[];
  openLots: (Of & { tradeId: string | null; openDay: string; openPrice: number; quantity: number; asOf: string; fee: number | null })[];
  positionDays: { account: string; instrument: string; kind: Kind; day: string; quantity: number }[];
  covered: { account: string; what: 'positions' | 'realized'; day: string; state: string }[];
  marks: { instrument: string; mark: HoldingMark }[];
  received: { account: string; instrument: string; day: string; amount: number }[];
  feePlans: (FeePlanRow & { account: string })[];
}

/** accounts：只給這幾個代稱的（還沒確認是誰的不給）；證券帳戶以外的本來就沒有整理。標記不分帳戶，全部都給。 */
export function readTradingFacts(db: DatabaseSync, accounts: readonly string[]): TradingFacts {
  const rows = <T>(sql: string, ...values: string[]): T[] => db.prepare(sql).all(...values).map((r) => ({ ...r }) as T);
  const known = rows<TradingFacts['accounts'][number]>("SELECT account, source FROM account WHERE type = 'securities' ORDER BY account").filter((a) => accounts.includes(a.account));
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
    realized: realized.map((r) => ({ ...r, lots: lots.get(r.id) ?? null })),
    openLots: rows(`SELECT trade_id AS tradeId, ${OF}, open_day AS openDay, price AS openPrice, quantity, as_of_day AS asOf, fee FROM v_open_lot WHERE ${MINE} ORDER BY account, instrument, open_day, trade_id`, names),
    positionDays: rows(`SELECT account, instrument, kind, trading_day AS day, quantity FROM v_position_day WHERE ${MINE} ORDER BY trading_day, account, instrument, kind`, names),
    covered: rows(`SELECT account, what, day, state FROM v_covered_day WHERE ${MINE} ORDER BY day, account, what`, names),
    marks: rows('SELECT instrument, mark FROM v_holding_mark ORDER BY instrument'),
    received: rows(`SELECT account, instrument, ex_day AS day, amount FROM v_dividend_received WHERE ${MINE} ORDER BY account, instrument, ex_day`, names),
    feePlans: rows(`SELECT account, from_day AS "from", discount, min_fee AS minFee, basis FROM v_fee_plan WHERE ${MINE} ORDER BY account, from_day`, names),
  };
}
