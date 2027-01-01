// 整理層：從原始層整個重算（規格 3.3、3.4）。同一份原始層算幾次都一樣：不看現在幾點、不看上次算的結果，寫入的順序也固定。
// 只算證券帳戶；期貨與複委託先只存原始層。
// 1. 已實現：照查詢的先後決定採不採用（變少的先不採用），每一天以最後一次採用、期間蓋到那一天的為準；再把明細掛上去、倒推平倉的稅費。
// 2. 庫存：每一天以第一次完整的為準；整個帳戶突然變空的先不採用。
// 3. 交易流水：平倉的一筆就是一次；建立的把同一天、同價、同種類的批合起來。
// 4. 對帳：前一天的庫存加建立、減平倉，不等於今天的列進 check_item。
// 看不懂、可疑、對不上的都寫一列 check_item，不默默丟掉。
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { costClues, movedClues, strangerClues } from './clues.ts';
import type { Clue, Moved } from './clues.ts';
import { add, canonical, greater, isNegative, isZero, subtract, sum, times, toScaled, trim, ZERO } from './decimal.ts';
import type { Decimal } from './decimal.ts';
import { netPaid, paidRule, paidTrouble, ruleClues, unitPrices } from './held.ts';
import type { Lot } from './held.ts';
import { Unreadable } from './reader.ts';
import type { Direction, FetchRow, HeldLotRow, Kind, LotRow, PositionRow, RealizedRow, SourceReader, UsualCost } from './reader.ts';
import { DERIVED_TABLES, inTransaction, MAX_DECIMALS } from './schema.ts';
import { sinopac } from './sinopac.ts';

/** 每個來源的回應怎麼讀。 */
export const READERS: Readonly<Record<string, SourceReader>> = { sinopac };
/** 💡 變少、變空的要隔這麼久再查到一樣的才採用（微秒）。 */
export const CONFIRM_AFTER = 10 * 60 * 1_000_000;
/** 💡 明細每次都給不同的別種東西：最多查幾次就不再查。 */
const MAX_ASKED = 5;
/** 金額記到小數幾位：新台幣到元（核心格式 1.4），其他的到分。 */
const AMOUNT_DECIMALS: Readonly<Record<string, number>> = { TWD: 0, JPY: 0 };
const amountDecimals = (currency: string): number => AMOUNT_DECIMALS[currency] ?? 2;

interface Fetch {
  id: string; source: string; query: string; account: string; account_type: string; trading_day: string | null; purpose: string; day_from: string | null; day_to: string | null;
  unit: string | null; parent_fetch: string | null; parent_seq: number | null; fetched_at: number; same_as: string | null;
}
type Value = string | number | null;
/** 價格最後才換成整數：要幾位小數，看完那一檔的每一個價格才知道。 */
interface Price { instrument: string; price: Decimal }
type Row = Record<string, Value | Price>;

const id = (...parts: (string | number)[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
const flag = (value: boolean): number => (value ? 1 : 0);
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** 哪一檔、哪一種部位。用代號不用商品代碼：中間轉了市場還是同一批股票。 */
export const itemKey = (r: { symbol: string; kind: Kind; direction: Direction }): string => `${r.symbol}|${r.kind}|${r.direction}`;
function groupBy<T>(list: Iterable<T>, key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of list) { const k = key(item); const group = out.get(k); if (group) group.push(item); else out.set(k, [item]); }
  return out;
}
const nextDay = (day: string): string => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
function* daysBetween(from: string, to: string): Generator<string> {
  for (let day = from; day <= to; day = nextDay(day)) yield day;
}
/** 數字放不進去也算看不懂。 */
function scaled(value: Decimal, decimals: number): number {
  const n = toScaled(value, decimals);
  if (n === undefined) throw new Unreadable('range');
  return n;
}

/** 重算時順便看出來的，不存進資料庫：每個帳戶對不上的是哪一種情況（clues.ts）、哪幾個月的平倉明細要再查一次、哪幾筆不用再查。 */
export type Rebuilt = Record<string, { clues: Clue[]; again: string[]; /** 明細連兩次都是一樣的別種東西（或問了很多次）的平倉：再問也一樣。 */ settled: ReadonlySet<string> }>;

/** 整理層整個重算，在一個交易裡：別的連線看到的不是舊的就是新的，沒有一半的。 */
export function rebuild(db: DatabaseSync): Rebuilt {
  return inTransaction(db, () => rebuildInside(db));
}
/** 已經在交易裡的（匯入）用這個。 */
export function rebuildInside(db: DatabaseSync): Rebuilt {
  for (const table of DERIVED_TABLES) db.exec(`DELETE FROM ${table}`);
  return derive(db);
}

function derive(db: DatabaseSync): Rebuilt {
  const rebuilt: Rebuilt = {};
  const statements = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  const insert = (table: string, row: Row): void => {
    let statement = statements.get(table);
    if (!statement) statements.set(table, statement = db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`));
    statement.run(...Object.values(row).map((v) => (v !== null && typeof v === 'object' ? scaled(v.price, instruments.decimals(v.instrument)) : v)));
  };
  const fetches = db.prepare("SELECT id, source, query, account, account_type, trading_day, purpose, day_from, day_to, unit, parent_fetch, parent_seq, fetched_at, same_as FROM fetch WHERE status = 'ok' ORDER BY fetched_at, id").all() as unknown as Fetch[];
  const readRows = db.prepare('SELECT json FROM raw_row WHERE fetch_id = ? ORDER BY seq');
  const rowsOf = (f: Fetch): FetchRow[] => (readRows.all(f.same_as ?? f.id) as { json: string }[]).map(({ json }) => {
    const row: unknown = JSON.parse(json);
    if (typeof row !== 'object' || row === null || Array.isArray(row)) throw new Unreadable('row');
    return row as FetchRow;
  });

  const instruments = createInstruments(db);
  const accounts = db.prepare('SELECT source, account, account_type FROM fetch GROUP BY source, account, account_type ORDER BY account, source, account_type').all() as { source: string; account: string; account_type: string }[];
  const currencies = new Set<string>();
  const out: { table: string; row: Row }[] = [];
  for (const { source, account, account_type: type } of accounts) {
    const reader = READERS[source];
    const covered = type === 'securities' && reader !== undefined;
    out.push({ table: 'account', row: { account, source, type, currency: covered ? reader.currency : null } });
    if (!covered) continue;
    currencies.add(reader.currency);
    const own = fetches.filter((f) => f.source === source && f.account === account && f.account_type === type);
    const clues = new Map<string, Clue>();
    const again = new Set<string>();
    const settled = new Set<string>();
    deriveAccount({
      source, account, reader, own, rowsOf, instruments, put: (table, row) => out.push({ table, row }), again: (month) => again.add(month), settle: (realized) => settled.add(realized),
      clue(what, reason, list, count = 1) {
        for (const clue of list) { const key = `${what}|${reason}|${clue}`; const c = clues.get(key); if (c) c.count += count; else clues.set(key, { what, reason, clue, count }); }
      },
    });
    rebuilt[account] = { clues: [...clues.values()], again: [...again].sort().reverse(), settled };
  }
  for (const row of instruments.used()) { currencies.add(row.currency as string); insert('instrument', row); }
  for (const currency of [...currencies].sort()) insert('currency', { currency, amount_decimals: amountDecimals(currency) });
  for (const { table, row } of out) insert(table, row);
  return rebuilt;
}

// ---- 商品 ----

interface Fact { source: string; symbol: string; venue: string | null; name: string | null; currency: string; price_decimals: number; quantity_decimals: number; multiplier: number; observed_day: string }

/**
 * 代號 → 商品：用那一天已經查到的最近一次市場；那一天以前都沒查過的用最早查到的一次；從來查不到的是 UNKNOWN。
 * 寫著沒有市場的那幾天：之後又查到的，用之後查到的（那時只是還不知道）；之後都沒有的是下市了，寫 UNKNOWN。
 */
function createInstruments(db: DatabaseSync) {
  const facts = db.prepare('SELECT source, symbol, venue, name, currency, price_decimals, quantity_decimals, multiplier, observed_day FROM symbol_fact ORDER BY observed_day, observed_at, id').all() as unknown as Fact[];
  const bySymbol = groupBy(facts, (f) => `${f.source}|${f.symbol}`);
  const rows = new Map<string, Row>();
  // 名稱與幣別用最近查到的；位數取最多的，價格的意思才不會前後不一樣。
  const attributes = new Map<string, Row>();
  for (const f of facts) {
    const key = `${f.venue}:${f.symbol}`;
    const before = attributes.get(key);
    attributes.set(key, {
      instrument: key, venue: f.venue, symbol: f.symbol, name: f.name, currency: f.currency, price_decimals: Math.max(f.price_decimals, Number(before?.price_decimals ?? 0)),
      quantity_decimals: Math.max(f.quantity_decimals, Number(before?.quantity_decimals ?? 0)), multiplier: f.multiplier,
    });
  }
  return {
    of(source: string, symbol: string, day: string, currency: string): string {
      const known = bySymbol.get(`${source}|${symbol}`) ?? [];
      const venue = known.slice(Math.max(known.findLastIndex((f) => f.observed_day <= day), 0)).find((f) => f.venue)?.venue ?? 'UNKNOWN';
      const instrument = `${venue}:${symbol}`;
      if (!rows.has(instrument)) rows.set(instrument, attributes.get(instrument) ?? { instrument, venue, symbol, name: null, currency, price_decimals: 2, quantity_decimals: 0, multiplier: 1 });
      return instrument;
    },
    /** 成交價照券商給的留著，不照商品的位數四捨五入：一筆分好幾個價位成交的，平均價的小數比較多。 */
    exact(instrument: string, price: Decimal): Price {
      const row = rows.get(instrument)!;
      row.price_decimals = Math.max(Number(row.price_decimals), Math.min(trim(price).s, MAX_DECIMALS));
      return { instrument, price };
    },
    decimals: (instrument: string): number => Number(rows.get(instrument)!.price_decimals),
    used: (): Row[] => [...rows.values()].sort((a, b) => compare(String(a.instrument), String(b.instrument))),
  };
}

// ---- 一個帳戶 ----

interface Context {
  source: string; account: string; reader: SourceReader; own: readonly Fetch[];
  rowsOf(f: Fetch): FetchRow[]; instruments: ReturnType<typeof createInstruments>; put(table: string, row: Row): void;
  /** 對不上的是哪幾種形狀；哪一個月的平倉明細要再查一次。 */
  clue(what: string, reason: string, clues: readonly string[], count?: number): void; again(month: string): void; settle(realizedId: string): void;
}
/** 一筆採用的平倉。lots 是 undefined：明細還沒補齊、看不懂或加起來不對。 */
interface Closing extends RealizedRow { id: string; lots: LotRow[] | undefined; problem: string | undefined; /** 明細不是同一種東西的：是哪幾種形狀。 */ clues?: string[] | undefined; /** 再查也一樣，不用再查。 */ final?: boolean | undefined }
interface Holding extends PositionRow { lots: LotRow[] | undefined; problem: string | undefined; /** 各批的付出成本加起來和均價對不上（paid_differs）的細節。 */ paid?: ReturnType<typeof paidTrouble> }
/** 剛讀出來、還沒換成單價的。 */
interface HoldingRead extends PositionRow { lots: HeldLotRow[] | undefined; problem: string | undefined }
type SnapshotRead = Omit<Snapshot, 'holdings'> & { holdings: HoldingRead[] };
interface Snapshot { fetch: Fetch; day: string; holdings: Holding[]; complete: boolean; /** 空的，而且沒有平倉可以說明為什麼空：同一天之後查到有東西的就換掉。 */ doubtful: boolean }

type Check = { what: string; day: string; item?: { symbol: string; kind: Kind; direction: Direction } | undefined; expected?: number | undefined; actual?: number | undefined; unit?: 'share' | 'amount' | undefined; reason: string; /** 哪一筆平倉或買賣。 */ ref?: string | undefined; /** 哪一次查詢：重查就會變，不算進編號。 */ fetch?: string | undefined };

function deriveAccount(ctx: Context): void {
  const { account, reader, put } = ctx;
  const currency = reader.currency;
  const decimals = amountDecimals(currency);
  const amount = (value: Decimal | undefined): number | null => (value === undefined ? null : scaled(value, decimals));
  const instrumentOf = (symbol: string, day: string) => ctx.instruments.of(ctx.source, symbol, day, currency);
  const checked = new Set<string>();
  const check = (c: Check): void => {
    const instrument = c.item ? instrumentOf(c.item.symbol, c.day) : null;
    // 差多少也算進編號：標過「處理了」之後數字又變的，是另一件事。
    const itemId = id('check', account, c.what, c.day, c.item ? itemKey(c.item) : '', c.expected ?? '', c.actual ?? '', c.reason, c.ref ?? '');
    if (checked.has(itemId)) return;
    checked.add(itemId);
    put('check_item', {
      item_id: itemId, what: c.what, day: c.day, account, instrument, kind: c.item?.kind ?? null, direction: c.item?.direction ?? null,
      expected: c.expected ?? null, actual: c.actual ?? null, unit: c.unit ?? null, reason: c.reason, ref_id: c.ref ?? c.fetch ?? null,
    });
  };

  const { closings, coveredDays } = deriveRealized(ctx, check);
  for (const [day, state] of [...coveredDays].sort(([a], [b]) => compare(a, b))) put('covered_day', { account, what: 'realized', day, state: state.state, late: 0, fetch_id: state.fetch });
  for (const c of closings) {
    const instrument = instrumentOf(c.symbol, c.closeDay);
    const cost = c.lots ? closeCost(c, c.lots, reader.closeCostLimit, reader.dividendInPnl(c.kind)) : undefined;
    if (cost && 'problem' in cost) ctx.clue('close_cost', cost.problem, costClues(c, c.lots!, cost.value, reader.usualCloseCost(c.direction, c.kind === 'cash' && c.lots!.every((lot) => lot.openDay === c.closeDay)), reader.dividendInPnl(c.kind)));
    if (c.clues) ctx.clue('realized_lots', c.problem!, c.clues);
    // 掛錯的，再查一次就會好；兩次都一樣，才是券商就這樣給。
    if (c.clues && !c.final) ctx.again(c.closeDay.slice(0, 7)); else if (c.clues) ctx.settle(c.id);
    if (cost && 'problem' in cost) check({ what: 'close_cost', day: c.closeDay, item: c, actual: cost.value === undefined ? undefined : toScaled(cost.value, decimals), unit: 'amount', reason: cost.problem, ref: c.id });
    if (!c.lots) check({ what: 'realized_lots', day: c.closeDay, item: c, expected: c.quantity, unit: 'share', reason: c.problem ?? 'missing', ref: c.id });
    put('realized', {
      realized_id: c.id, close_day: c.closeDay, account, instrument, kind: c.kind, direction: c.direction, price: ctx.instruments.exact(instrument, c.price), quantity: c.quantity, pnl: scaled(c.pnl, decimals),
      return_ratio: c.returnRatio ?? null, close_cost: cost && 'value' in cost && !('problem' in cost) ? amount(cost.value) : null, day_trade_quantity: dayTradeQuantity(c), currency, order_no: c.orderNo ?? null, lots_complete: flag(c.lots !== undefined),
    });
    c.lots?.forEach((lot, index) => put('closed_lot', {
      realized_id: c.id, lot_no: index + 1, trade_id: isZero(lot.price) ? null : openTradeId(account, lot), open_day: lot.openDay, price: ctx.instruments.exact(instrument, lot.price), quantity: lot.quantity, cost: amount(lot.cost), fee: amount(lot.fee), tax: amount(lot.tax),
      interest: amount(lot.interest), borrow_fee: amount(lot.borrowFee), day_trade: flag(lot.openDay === c.closeDay), currency, order_no: lot.orderNo ?? null,
      // 融資、融券不知道損益裡有沒有含：留空，寫 0 會被當成「沒有含」。
      ex_dividend: reader.dividendInPnl(c.kind) ? amount(lot.exDividend) : null,
    }));
  }

  const snapshots = derivePositions(ctx, closings, check);
  let before: Snapshot | undefined;
  for (const s of snapshots) {
    const late = flag(s.fetch.purpose === 'late');
    put('covered_day', { account, what: 'positions', day: s.day, state: s.complete ? 'ok' : 'lots_missing', late, fetch_id: s.fetch.id });
    // 同一檔、同一種部位券商分成好幾筆的（例如整股與零股）合成一列。
    for (const group of groupBy(s.holdings, itemKey).values()) {
      const [first] = group as [Holding];
      const instrument = instrumentOf(first.symbol, s.day);
      const quantity = group.reduce((n, h) => n + h.quantity, 0);
      const average = group.length === 1 ? first.avgPrice : quotient(sum(group.map((h) => times(h.avgPrice, h.quantity))), quantity);
      put('position_day', {
        trading_day: s.day, account, instrument, kind: first.kind, direction: first.direction, quantity, avg_price: { instrument, price: average }, last_price: first.lastPrice ? { instrument, price: first.lastPrice } : null,
        unrealized: group.every((h) => h.unrealized) ? amount(sum(group.map((h) => h.unrealized!))) : null, currency, late, lots_complete: flag(group.every((h) => h.lots)),
      });
    }
    for (const h of s.holdings) {
      // 同一檔連續好幾天都對不上的，只列第一天。
      const same = before?.holdings.some((b) => itemKey(b) === itemKey(h) && b.quantity === h.quantity && b.problem === h.problem);
      if (!h.problem || same) continue;
      if (h.paid) ctx.clue('position_lots', h.problem, h.paid.clues);
      check({ what: 'position_lots', day: s.day, item: h, ...(h.paid ? { expected: toScaled(h.paid.expected, decimals), actual: toScaled(h.paid.actual, decimals), unit: 'amount' } : { expected: h.quantity, unit: 'share' }), reason: h.problem });
    }
    if (before) reconcile(before, s, closings, coveredDays, check);
    before = s;
  }
  const latest = snapshots.at(-1);
  if (latest) {
    const counts = new Map<string, number>();
    for (const lot of latest.holdings.flatMap((h) => h.lots ?? []).sort((a, b) => compare(lotKey(a), lotKey(b)))) {
      const n = (counts.get(lotKey(lot)) ?? 0) + 1;
      counts.set(lotKey(lot), n);
      const instrument = instrumentOf(lot.symbol, latest.day);
      put('open_lot', {
        lot_id: openLotId(account, lot, n), trade_id: isZero(lot.price) ? null : openTradeId(account, lot), as_of_day: latest.day, account, instrument, kind: lot.kind, direction: lot.direction, open_day: lot.openDay, price: ctx.instruments.exact(instrument, lot.price), quantity: lot.quantity,
        fee: amount(lot.fee), currency, order_no: lot.orderNo ?? null,
      });
    }
  }
  deriveTrades(ctx, closings, snapshots, coveredDays, check, amount);

  // 找不到市場的那幾檔：代號像哪一種、最近一次平倉離最後一次查詢多久（沒平倉過的是還有庫存）。
  const thisYear = Number(reader.dayAt(Math.max(...ctx.own.map((f) => f.fetched_at))).slice(0, 4));
  const lately = (day: string) => { const years = thisYear - Number(day.slice(0, 4)); return years < 1 ? 'closed_this_year' : years <= 5 ? 'closed_5_years' : 'closed_older'; };
  const unknown = new Map<string, string>();
  for (const s of snapshots) for (const h of s.holdings) if (instrumentOf(h.symbol, s.day).startsWith('UNKNOWN:')) unknown.set(h.symbol, 'never_closed');
  for (const c of closings) if (instrumentOf(c.symbol, c.closeDay).startsWith('UNKNOWN:')) unknown.set(c.symbol, lately(c.closeDay));
  for (const [symbol, last] of unknown) ctx.clue('venue', 'unknown', [reader.symbolShape(symbol), last]);
}

const lotKey = (lot: LotRow): string => `${itemKey(lot)}|${lot.openDay}|${canonical(lot.price)}`;
const openLotId = (account: string, lot: LotRow, n: number): string => id('open', account, lotKey(lot), n);
/** 一次建立（同一天、同價、同種類）的編號。 */
const openTradeId = (account: string, lot: LotRow): string => id('trade', 'open', account, lotKey(lot));
const dayTradeQuantity = (c: Closing): number | null => (c.lots ? c.lots.reduce((n, lot) => n + (lot.openDay === c.closeDay ? lot.quantity : 0), 0) : null);
/** 除完留 12 位小數，之後才照價格的位數四捨五入。 */
const quotient = (a: Decimal, by: number): Decimal => ({ n: (a.n * 10n ** 12n) / BigInt(by), s: a.s + 12 });

/** 明細要讀得懂、代號與種類對得上、股數加起來等於上一層那一筆；回傳不要 0 股的那幾批，或哪裡不對。 */
function matchLots<Row extends Omit<LotRow, 'price'>>(parent: { symbol: string; kind: Kind; direction: Direction; quantity: number }, lots: readonly Row[]): Row[] | string {
  const kept = lots.filter((lot) => lot.quantity > 0);
  if (kept.some((lot) => itemKey(lot) !== itemKey(parent))) return 'other_item';
  return kept.reduce((n, lot) => n + lot.quantity, 0) === parent.quantity ? kept : 'quantity';
}

// ---- 已實現 ----

/** 認一筆平倉：帳戶、平倉日、代號、種類、價格、股數、損益；全部一樣的再加序號。不用書號（晚上會換）。 */
const closingKey = (r: RealizedRow): string => `${r.closeDay}|${itemKey(r)}|${canonical(r.price)}|${r.quantity}|${canonical(r.pnl)}`;
function ordinals(rows: readonly RealizedRow[]): { key: string; n: number }[] {
  const counts = new Map<string, number>();
  return rows.map((row) => {
    const key = closingKey(row);
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    return { key, n };
  });
}

/** 每一筆平倉的編號，和哪幾筆的內容完全一樣（group 相同）。 */
export const realizedIds = (account: string, rows: readonly RealizedRow[]): { group: string; id: string }[] => ordinals(rows).map(({ key, n }) => ({ group: key, id: id('realized', account, key, n) }));

interface Pending { fetch: Fetch; signature: string; days: Set<string>; reason: string; expected?: number | undefined; actual?: number | undefined }

function deriveRealized(ctx: Context, check: (c: Check) => void) {
  const { reader, own, rowsOf } = ctx;
  const adopted = new Map<string, { fetch: string; rows: RealizedRow[]; /** 那天的帳算數之後才查的；盤中查到的先用，但不算查過。 */ final: boolean }>();
  /** 查了、但沒有採用的日子：之後採用了就拿掉。 */
  const refused = new Map<string, string>();
  const refuse = (f: Fetch, days: readonly string[]) => { for (const day of days) if (!adopted.has(day)) refused.set(day, f.id); };
  /** 還沒有下文的可疑查詢。days 是還沒解決的那幾天，之後有採用的蓋過去就消掉。 */
  let pending: Pending[] = [];
  const conditionOf = (f: Fetch) => `${f.day_from}|${f.day_to}`;
  for (const f of own) {
    if (f.query !== 'realized') continue;
    // 查的期間可以寫到還沒到的日子（例如月底）：只算到查的那一天。
    const today = reader.dayAt(f.fetched_at);
    const from = f.day_from!;
    const to = f.day_to! < today ? f.day_to! : today;
    const period = from <= to ? [...daysBetween(from, to)] : [from];
    let rows: RealizedRow[];
    let signature: string;
    try {
      if (f.unit !== 'Share') throw new Unreadable('unit');
      const raw = rowsOf(f);
      rows = reader.realized(raw);
      signature = JSON.stringify(raw.map((row) => reader.stable(row)).sort());
      if (from > to || rows.some((r) => r.closeDay < from || r.closeDay > to)) throw new Unreadable('period');
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      refuse(f, period);
      const days = period.filter((day) => !adopted.get(day)?.final);
      if (days.length) pending.push({ fetch: f, signature: '', days: new Set(days), reason: `unreadable_${error.code}` });
      continue;
    }
    const byDay = groupBy(rows, (r) => r.closeDay);
    // 一檔一檔比：一檔少一筆、別檔剛好多一筆的，總數看不出來。
    const lost = period.flatMap((day) => {
      const now = groupBy(byDay.get(day) ?? [], itemKey);
      return [...groupBy(adopted.get(day)?.rows ?? [], itemKey)].map(([key, rows]) => ({ day, expected: rows.length, actual: now.get(key)?.length ?? 0 })).filter((x) => x.actual < x.expected);
    });
    if (lost.length) {
      const twice = pending.some((p) => p.signature === signature && conditionOf(p.fetch) === conditionOf(f) && f.fetched_at - p.fetch.fetched_at >= CONFIRM_AFTER);
      if (!twice) {
        const earlier = pending.filter((p) => p.reason === 'fewer' && conditionOf(p.fetch) === conditionOf(f));
        // 內容和上一次一樣、只是還沒等夠久：留著第一次，等的時間從那時候算。內容又變了就從這一次重新等，上一次有問題的日子一起帶著。
        if (!earlier.some((p) => p.signature === signature)) {
          pending = pending.filter((p) => !earlier.includes(p));
          pending.push({ fetch: f, signature, days: new Set([...lost.map((x) => x.day), ...earlier.flatMap((p) => [...p.days])]), reason: 'fewer', expected: lost.reduce((n, x) => n + x.expected, 0), actual: lost.reduce((n, x) => n + x.actual, 0) });
        }
        refuse(f, period);
        continue;
      }
    }
    for (const day of period) { adopted.set(day, { fetch: f.id, rows: byDay.get(day) ?? [], final: f.fetched_at >= reader.finalAt(day) }); refused.delete(day); }
    for (const p of pending) for (const day of period) p.days.delete(day);
    pending = pending.filter((p) => p.days.size > 0);
  }
  const coveredDays = new Map<string, { state: string; fetch: string }>();
  for (const [day, { fetch, final }] of adopted) coveredDays.set(day, { state: final ? 'ok' : 'partial', fetch });
  for (const [day, fetch] of refused) coveredDays.set(day, { state: 'suspicious', fetch });
  for (const p of pending) {
    const days = [...p.days].sort();
    check({ what: 'realized', day: days.at(-1)!, expected: p.expected, actual: p.actual, reason: p.reason, fetch: p.fetch.id });
  }

  // 明細掛回哪一筆：從明細那次的清單讀出那一筆的內容與序號，再和採用的比。
  const byId = new Map(own.map((f) => [f.id, f]));
  const parents = new Map<string, { row: RealizedRow; key: string; n: number }[] | undefined>();
  const parentRows = (fetchId: string) => {
    if (!parents.has(fetchId)) {
      const f = byId.get(fetchId);
      let list: { row: RealizedRow; key: string; n: number }[] | undefined;
      try {
        if (f && f.unit === 'Share') { const rows = reader.realized(rowsOf(f)); const order = ordinals(rows); list = rows.map((row, i) => ({ row, ...order[i]! })); }
      } catch (error) { if (!(error instanceof Unreadable)) throw error; }
      parents.set(fetchId, list);
    }
    return parents.get(fetchId);
  };
  /** 平倉的內容 → 哪一次清單 → 序號 → 明細（比較晚的蓋掉比較早的；不對的不蓋掉對的）。 */
  const details = new Map<string, Map<string, Map<number, LotRow[] | string>>>();
  /** 同一筆平倉的明細查過幾次；不是同一種東西的，最後一次長什麼樣子。 */
  const asked = new Map<string, Asked>();
  for (const f of own) {
    if (f.query !== 'realized_lots') continue;
    const parent = parentRows(f.parent_fetch!)?.[f.parent_seq!];
    if (!parent) continue;
    const tried = asked.get(`${parent.key}|${parent.n}`) ?? { times: 0 };
    asked.set(`${parent.key}|${parent.n}`, tried);
    tried.times++;
    let lots: LotRow[] | string;
    try {
      if (f.unit !== 'Share') throw new Unreadable('unit');
      const read = reader.realizedLots(rowsOf(f));
      lots = matchLots(parent.row, read);
      tried.sure = tried.offset = undefined;
      const text = JSON.stringify(rowsOf(f).map((r) => reader.stable(r)));
      tried.repeated = text === tried.text;
      tried.text = text;
      if (lots === 'other_item') {
        const list = parentRows(f.parent_fetch!)!.map((p) => p.row);
        const { sure, offset, clues } = sureSale(parent.row, read, list, reader, heldAs(ctx, parent.row, read));
        tried.sure = sure;
        tried.offset = offset;
        tried.clues = (times) => strangerClues(parent.row, read, list, times, clues);
      }
      if (typeof lots !== 'string' && lots.some((lot) => lot.openDay > parent.row.closeDay)) lots = 'open_day';
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      lots = `unreadable_${error.code}`;
      if (error.code === 'price') tried.trouble = reader.priceTrouble(rowsOf(f), parent.row);
    }
    let lists = details.get(parent.key);
    if (!lists) details.set(parent.key, lists = new Map());
    const list = byId.get(f.parent_fetch!)!;
    const root = list.same_as ?? list.id;
    let found = lists.get(root);
    if (!found) lists.set(root, found = new Map());
    if (typeof lots !== 'string' || typeof (found.get(parent.n) ?? '') === 'string') found.set(parent.n, lots);
  }

  const closings: Closing[] = [];
  const picked: { row: RealizedRow; key: string; n: number; found: LotRow[] | string | undefined; again: Asked | undefined }[] = [];
  for (const [, { rows }] of [...adopted].sort(([a], [b]) => compare(a, b))) {
    for (const [key, same] of [...groupBy(rows, closingKey)].sort(([a], [b]) => compare(a, b))) {
      // 內容完全一樣的好幾筆，明細都從同一次清單拿：混用兩次清單的，次序可能不一樣，同一批會被算兩次。
      const good = (list: ReadonlyMap<number, LotRow[] | string>) => same.filter((_, i) => Array.isArray(list.get(i + 1))).length;
      let best: Map<number, LotRow[] | string> = new Map();
      for (const list of details.get(key)?.values() ?? []) if (good(list) >= good(best)) best = list;
      same.forEach((row, i) => {
        const found = best.get(i + 1);
        picked.push({ row, key, n: i + 1, found, again: found === 'other_item' ? asked.get(`${key}|${i + 1}`) : undefined });
      });
    }
  }
  // 資券相抵的當沖，價差小的看不出哪一個是買進價：現在採用的清單裡，別的至少兩檔（或兩天）看得出明細是買進價、沒有一筆相反，才跟著算。
  const offsets = picked.flatMap(({ again }) => (again?.offset ? [{ ...again.offset, repeated: again.repeated === true }] : []));
  const boughtFirst = new Set(offsets.filter((o) => o.repeated && o.way === 'long').map((o) => o.of)).size >= 2 && !offsets.some((o) => o.way === 'short');
  for (const { row, key, n, found, again } of picked) {
    const { sure: asRead, offset } = again?.repeated ? again : {};
    const sure = asRead ?? (offset?.way === 'long' || (offset?.way === 'either' && boughtFirst) ? offset.detail : undefined);
    const lots = sure?.lots ?? found;
    if (sure && sure.as.kind !== row.kind) ctx.clue('kind_from_detail', row.kind, [`${!offset ? 'from' : offset.way === 'long' ? 'offset' : 'follows'}_${row.kind}_${sure.as.kind}`]);
    const tried = lots === found ? again : undefined;
    if (Array.isArray(lots)) for (const lot of lots) if (lot.kind === 'margin') ctx.clue('margin_dividend', 'margin', [!lot.exDividend ? 'dividend_blank' : isZero(lot.exDividend) ? 'dividend_zero' : 'dividend_given']);
    if (lots === 'unreadable_price') ctx.clue('realized_lots', lots, asked.get(`${key}|${n}`)?.trouble ?? []);
    closings.push({
      ...row, ...sure?.as, id: id('realized', ctx.account, key, n), lots: Array.isArray(lots) ? lots : undefined, problem: Array.isArray(lots) ? undefined : lots ?? 'missing',
      clues: tried?.clues?.(tried.times), final: tried && (tried.repeated === true || tried.times >= MAX_ASKED),
    });
  }
  return { closings, coveredDays };
}

/** 平倉前最近一次的庫存裡，同一檔有清單寫的那一種、沒有明細寫的那一種。 */
function heldAs({ own, rowsOf, reader }: Context, parent: RealizedRow, lots: readonly LotRow[]): boolean {
  const last = own.findLast((f) => f.query === 'positions' && f.trading_day !== null && f.trading_day < parent.closeDay);
  if (!last) return false;
  try {
    const kinds = new Set(reader.positions(rowsOf(last)).filter((h) => h.symbol === parent.symbol && h.quantity > 0).map((h) => h.kind));
    return kinds.has(parent.kind) && !lots.some((lot) => kinds.has(lot.kind));
  } catch (error) {
    if (error instanceof Unreadable) return false;
    throw error;
  }
}

interface Asked { times: number; text?: string; repeated?: boolean; clues?: (times: number) => string[]; /** 種類不同、但說得通的讀法。 */ sure?: SureSale | undefined; /** 資券相抵的當沖。 */ offset?: Offset | undefined; /** 看不懂價格的是哪一種情況。 */ trouble?: string[] }
/** 種類和清單不同、但說得通的一筆平倉：照哪一種，和改成那一種的批。 */
interface SureSale { as: { kind: Kind; direction: Direction }; lots: LotRow[] }
/** 一筆資券相抵的當沖：明細的價格是買進價（long）、賣出價（short），還是看不出來（either）；of 是哪一檔、哪一天，detail 是照明細那一種的讀法。 */
interface Offset { way: 'long' | 'short' | 'either'; of: string; detail: SureSale }
/**
 * 明細的價格是買進價還是賣出價：弄反了，倒推的稅費會差兩倍的價差。long、short 是當成買進價、賣出價倒推的稅費，算不出來的是原因。
 * 一邊落在平常的範圍還不夠，另一邊要差到連費用的寫法不同（沒寫、沒打折）都解釋不了（reader.offsetCost.stretch），才算看得出來。
 */
function offsetWay(long: Decimal | string, short: Decimal | string, closed: Decimal, reader: SourceReader): { way?: Offset['way']; clues: string[] } {
  const { usual, stretch } = reader.offsetCost;
  const share = (perTenThousand: number, plus: number) => add({ n: closed.n * BigInt(perTenThousand), s: closed.s + 4 }, { n: BigInt(plus), s: 0 });
  const within = (cost: Decimal, { from, to, plus }: UsualCost) => !greater(share(from, from < 0 ? -plus : 0), cost) && !greater(cost, share(to, plus));
  if (typeof long === 'string') return { clues: [`detail_${long}`] };
  if (typeof short === 'string') return { clues: [`listed_${short}`] };
  if (within(long, usual)) return within(short, stretch) ? { way: 'either', clues: ['fits_both_ways'] } : { way: 'long', clues: ['fits_as_detail'] };
  if (within(short, stretch)) return within(long, stretch) ? { clues: ['fits_both_ways'] } : { way: 'short', clues: ['fits_as_listed'] };
  // 只給比例：看得出少算或多算了哪一項。
  return { clues: isNegative(long) ? ['detail_negative'] : [greater(share(usual.from, 0), long) ? 'detail_too_small' : 'detail_too_big', `cost_thousandths_${Math.min(10, Number((long.n * 1000n * 10n ** BigInt(closed.s)) / (closed.n * 10n ** BigInt(long.s))))}`] };
}
/**
 * 明細的種類和清單不同，但可能只是券商的兩種寫法：同一檔、股數相同、不會是同一次清單的另一筆，
 * 而且照其中一種倒推，稅費落在平常的範圍（掛錯的價格不同，多半湊不出來）、照另一種不在。兩種都說得通時分不出買賣方向，不採用。
 * 照清單的說得通，批改成清單那一種；明細卻寫著還了融資金額的，兩邊矛盾，不採用。照明細的說得通還不夠：明細少寫一項費用的融券，價差小的時候也會剛好落在融資的範圍，
 * 所以每一批都要寫著還了融資金額、沒有還融券的保證金與擔保品，才整筆改成明細那一種；平倉前最近一次的庫存寫著清單那一種的（heldAsListed）不改。
 * 當天建立、當天平倉，又沒有還融資金額、保證金、擔保品，也沒有繳建立時的稅（賣出才有）的，是融資買、融券賣的當沖（資券相抵，款券都不用還）：
 * 兩邊的稅費算在同一筆，比平常多一項融券手續費，另外看（offsetWay）；照清單採用的還是要過平常的範圍。先買還是先賣，兩種的價格與損益一模一樣，看不出來：和現股當沖一樣寫成先買後賣。
 * clues 是哪一關沒過（clues.ts 的代碼）。
 */
function sureSale(parent: RealizedRow, read: readonly LotRow[], list: readonly RealizedRow[], reader: SourceReader, heldAsListed: boolean): { sure?: SureSale; offset?: Offset; clues: string[] } {
  const kept = read.filter((lot) => lot.quantity > 0);
  const sameDay = kept.filter((lot) => lot.openDay === parent.closeDay).length;
  const has = (amount: Decimal | undefined) => amount !== undefined && !isZero(amount);
  const clues = [
    ...(sameDay ? [sameDay === kept.length ? 'day_trade' : 'part_day_trade'] : []),
    ...(kept.some((lot) => has(lot.loanRepaid)) ? ['repays_loan'] : []), ...(kept.some((lot) => has(lot.marginRepaid)) ? ['repays_margin'] : []), ...(kept.some((lot) => has(lot.loanRepaid) && !lot.marginRepaid) ? ['repays_unclear'] : []),
    ...(kept.some((lot) => has(lot.tax)) ? ['open_tax'] : []),
  ];
  if (kept.some((lot) => lot.symbol !== parent.symbol || lot.openDay > parent.closeDay || !reader.sameThing(parent.kind, lot.kind))) return { clues };
  if (kept.reduce((n, lot) => n + lot.quantity, 0) !== parent.quantity) return { clues };
  const offsets = !isZero(parent.price) && sameDay > 0 && sameDay === kept.length && !kept.some((lot) => lot.repaidUnclear || has(lot.loanRepaid) || has(lot.marginRepaid) || has(lot.tax));
  // 更早平倉的，不會配到這一天才買的批，不是掛錯的來源；之後才賣的可能是。
  if (list.some((row) => row.symbol === parent.symbol && row.quantity === parent.quantity && reader.sameThing(parent.kind, row.kind) && (!offsets || row.closeDay >= parent.closeDay))) return { clues };
  /** 照這一種倒推的稅費不合理在哪裡；合理是 undefined。 */
  const wrong = (as: RealizedRow, lots: readonly LotRow[]): { problem: string; value: Decimal | undefined } | undefined => {
    const { from, to, plus } = reader.usualCloseCost(as.direction, false);
    const usual = { perTenThousand: to, plus };
    const cost = closeCost(as, lots, { normal: usual, dayTrade: usual }, reader.dividendInPnl(as.kind));
    if ('problem' in cost) return cost;
    const closed = times(as.price, as.quantity);
    return greater({ n: closed.n * BigInt(from), s: closed.s + 4 }, cost.value) ? { problem: 'too_small', value: cost.value } : undefined;
  };
  const [{ kind, direction }] = kept as [LotRow];
  const listed = { as: { kind: parent.kind, direction: parent.direction }, lots: kept.map((lot) => ({ ...lot, kind: parent.kind, direction: parent.direction })) };
  const detail = { as: { kind, direction }, lots: kept };
  if (offsets) {
    const costOf = (as: RealizedRow, lots: readonly LotRow[]) => {
      const cost = closeCost(as, lots, reader.closeCostLimit, reader.dividendInPnl(as.kind));
      return 'problem' in cost && cost.problem !== 'negative' && cost.problem !== 'too_big' ? cost.problem : cost.value!;
    };
    const as = offsetWay(costOf({ ...parent, ...detail.as }, detail.lots), costOf(parent, listed.lots), times(parent.price, parent.quantity), reader);
    clues.push('offset', kept.every((lot) => lot.loanRepaid && lot.marginRepaid) ? 'repays_zero' : 'repays_blank', ...as.clues);
    const way = as.way !== 'short' && heldAsListed ? undefined : as.way;
    return { ...(way === 'short' && !wrong(parent, listed.lots) ? { sure: listed } : {}), ...(way ? { offset: { way, of: `${parent.symbol}|${parent.closeDay}`, detail } } : {}), clues: [...clues, ...(heldAsListed ? ['held_as_listed'] : [])] };
  }
  const [badList, badDetail] = [wrong(parent, listed.lots), wrong({ ...parent, ...detail.as }, detail.lots)];
  /** 每一批都還了融資金額，而且寫著沒有還融券的保證金與擔保品。 */
  const lent = kept.every((lot) => has(lot.loanRepaid) && lot.marginRepaid && isZero(lot.marginRepaid));
  // 照明細的只是比平常少的，不能反過來證明是清單那一種。
  if (!badList) return !badDetail || badDetail.problem === 'too_small' ? { clues: [...clues, 'fits_both_ways'] } : { ...(lent ? {} : { sure: listed }), clues: [...clues, 'fits_as_listed'] };
  clues.push(`listed_${badList.problem}`);
  if (!badDetail) {
    // 明細沒寫費用的，照清單是算不出來，不是不合理。
    const proved = lent && (badList.problem === 'negative' || badList.problem === 'too_big');
    return { ...(proved && !heldAsListed ? { sure: detail } : {}), clues: [...clues, 'fits_as_detail', ...(heldAsListed ? ['held_as_listed'] : [])] };
  }
  // 照明細的那一種換一種算法就說得通的，也寫出來。
  const other = costClues({ ...parent, ...detail.as }, detail.lots, badDetail.value, reader.usualCloseCost(direction, false), reader.dividendInPnl(kind)).filter((clue) => clue.startsWith('fits_') && clue !== 'fits_none');
  return { clues: [...clues, `detail_${badDetail.problem}`, ...other] };
}

/** 平倉時的手續費與稅，一格合計：毛利 − 損益 − 明細寫的手續費、稅、利息、借券費；損益含除權息的（dividendInPnl）再加回除權息。 */
function closeCost(c: RealizedRow, lots: readonly LotRow[], limit: SourceReader['closeCostLimit'], dividendInPnl: boolean): { value: Decimal } | { problem: string; value: Decimal | undefined } {
  const opened = sum(lots.map((lot) => times(lot.price, lot.quantity)));
  const closed = times(c.price, c.quantity);
  const gross = c.direction === 'long' ? subtract(closed, opened) : subtract(opened, closed);
  let known = ZERO;
  for (const lot of lots) {
    // 現股沒有利息、融資沒有借券費，沒寫就是沒有；該有的沒寫就不知道，不當成 0。
    const needed = [lot.fee, lot.tax, ...(c.kind === 'cash' ? [] : [lot.interest]), ...(c.direction === 'short' ? [lot.borrowFee] : [])];
    if (needed.includes(undefined)) return { problem: 'fee_missing', value: undefined };
    known = [lot.fee, lot.tax, lot.interest, lot.borrowFee].reduce<Decimal>((total, part) => (part ? add(total, part) : total), known);
  }
  const dividend = lots.reduce<Decimal>((total, lot) => (lot.exDividend ? add(total, lot.exDividend) : total), ZERO);
  const value = add(subtract(subtract(gross, c.pnl), known), dividendInPnl ? dividend : ZERO);
  // 整筆都是現股當沖的，也可能是先賣後買：券商的已實現沒有方向，毛利會正負相反。照先買後賣算不合理、反過來合理的，兩邊都不寫。
  const dayTrade = c.kind === 'cash' && lots.every((lot) => lot.openDay === c.closeDay);
  const { perTenThousand, plus } = dayTrade ? limit.dayTrade : limit.normal;
  const most = add({ n: closed.n * BigInt(perTenThousand), s: closed.s + 4 }, { n: BigInt(plus), s: 0 });
  const sensible = (cost: Decimal) => !isNegative(cost) && !greater(cost, most);
  if (dayTrade && !sensible(value) && sensible(subtract(value, times(gross, 2)))) return { problem: 'direction_unknown', value };
  if (isNegative(value)) return { problem: 'negative', value };
  // 不知道除權息有沒有算進損益的，不猜。
  if (!dividendInPnl && lots.some((lot) => lot.exDividend && !isZero(lot.exDividend))) return { problem: 'ex_dividend', value };
  if (greater(value, most)) return { problem: 'too_big', value };
  return { value };
}

// ---- 庫存 ----

function derivePositions(ctx: Context, closings: readonly Closing[], check: (c: Check) => void): Snapshot[] {
  const { reader, own, rowsOf } = ctx;
  const lotsOf = groupBy(own.filter((f) => f.query === 'position_lots'), (f) => `${f.parent_fetch}|${f.parent_seq}`);
  const chosen = new Map<string, SnapshotRead>();
  const problems = new Map<string, { fetch: Fetch; reason: string; count?: number }>();
  let accepted: { day: string; holdings: readonly PositionRow[] } | undefined;
  /** 還沒採用的空清單，第一次是什麼時候查到的。 */
  let emptySince: number | undefined;
  for (const f of own) {
    if (f.query !== 'positions' || f.trading_day === null) continue;
    const day = f.trading_day;
    let rows: PositionRow[];
    try {
      if (f.unit !== 'Share') throw new Unreadable('unit');
      rows = reader.positions(rowsOf(f));
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      problems.set(day, { fetch: f, reason: `unreadable_${error.code}` });
      continue;
    }
    const held = rows.map((row, seq) => ({ row, seq })).filter(({ row }) => row.quantity > 0);
    // 還沒收盤就查的，不能當成那一天的庫存。
    if (f.fetched_at < reader.finalAt(day)) { problems.set(day, { fetch: f, reason: 'too_early' }); continue; }
    // 空的不一定是真的沒有（規格第 2 節）：第一次就空的也要再查一次確認。
    const last = accepted;
    if (held.length === 0 && last?.holdings.length !== 0) {
      const gone = !last || [...groupBy(last.holdings, itemKey)].every(([key, group]) => {
        const closed = closings.reduce((n, c) => (itemKey(c) === key && c.closeDay > last.day && c.closeDay <= day ? n + c.quantity : n), 0);
        return closed >= group.reduce((n, h) => n + h.quantity, 0);
      });
      emptySince ??= f.fetched_at;
      if (!(gone && f.fetched_at - emptySince >= CONFIRM_AFTER)) { problems.set(day, { fetch: f, reason: 'empty', ...(last ? { count: last.holdings.length } : {}) }); continue; }
    }
    emptySince = undefined;
    const holdings = held.map(({ row, seq }): HoldingRead => {
      let result: HeldLotRow[] | string = 'missing';
      for (const detail of lotsOf.get(`${f.id}|${seq}`) ?? []) {
        let lots: HeldLotRow[] | string;
        try {
          if (detail.unit !== 'Share') throw new Unreadable('unit');
          lots = matchLots(row, reader.positionLots(rowsOf(detail)));
          if (typeof lots !== 'string' && lots.some((lot) => lot.openDay > day)) lots = 'open_day';
        } catch (error) {
          if (!(error instanceof Unreadable)) throw error;
          lots = `unreadable_${error.code}`;
        }
        if (Array.isArray(lots) || !Array.isArray(result)) result = lots;
      }
      return Array.isArray(result) ? { ...row, lots: result, problem: undefined } : { ...row, lots: undefined, problem: result };
    });
    accepted = { day, holdings };
    // 第一次完整的為準：後來的不蓋掉已經完整的；沒有完整的，用最早查到的。
    const snapshot: SnapshotRead = { fetch: f, day, holdings, complete: holdings.every((h) => h.lots), doubtful: held.length === 0 && !last?.holdings.length };
    const before = chosen.get(day);
    if (!before || (before.doubtful && held.length > 0) || (!before.complete && snapshot.complete)) chosen.set(day, snapshot);
  }
  for (const [day, p] of [...problems].sort(([a], [b]) => compare(a, b))) {
    if (chosen.has(day)) continue;
    ctx.put('covered_day', { account: ctx.account, what: 'positions', day, state: 'suspicious', late: flag(p.fetch.purpose === 'late'), fetch_id: p.fetch.id });
    check({ what: 'positions', day, expected: p.count, actual: p.count === undefined ? undefined : 0, reason: p.reason, fetch: p.fetch.id });
  }
  return priced([...chosen.values()].sort((a, b) => compare(a.day, b.day)), closings, ctx);
}

/** 每一批的付出成本換成單價：同一檔、同一種、同一天建立的，所有的庫存一起看。成本加起來和均價對不上的，價格當成不知道，那一筆的明細不採用。 */
function priced(snapshots: readonly SnapshotRead[], closings: readonly Closing[], { reader, clue }: Context): Snapshot[] {
  const dayKey = (lot: Omit<LotRow, 'price'>) => `${itemKey(lot)}|${lot.openDay}`;
  const sold = groupBy(closings.flatMap((c) => c.lots ?? []), dayKey);
  const knownOf = (key: string) => (sold.get(key) ?? []).map((lot) => lot.price);
  const paidOf = (h: HoldingRead) => ({ average: h.avgPrice, loan: h.loan, lots: h.lots! });
  const withLots = groupBy(snapshots.flatMap((s) => s.holdings.filter((h) => h.lots?.length)), (h) => h.kind);
  const trouble = new Map<HoldingRead, NonNullable<ReturnType<typeof paidTrouble>>>();
  /** 每一批（不含手續費的）付出成本。 */
  const paid = new Map<HeldLotRow, Lot>();
  for (const [kind, list] of withLots) {
    const rule = paidRule(list.map(paidOf), (lot) => knownOf(dayKey(lot)), (lot, p) => reader.onTick(lot.symbol, p));
    for (const [name, count] of ruleClues(rule)) clue('paid_rule', kind, [name], count);
    const net = rule.fees === -1 || (rule.fees === 0 && !rule.withFee);
    for (const h of list) {
      const found = paidTrouble(paidOf(h), rule);
      if (found) { trouble.set(h, found); continue; }
      const average = net && h.lots!.length === 1 ? h.avgPrice : undefined;
      for (const lot of h.lots!) paid.set(lot, { paid: netPaid(lot, rule)!, quantity: lot.quantity, average });
    }
  }
  const price = new Map<HeldLotRow, Decimal>();
  for (const [key, lots] of groupBy([...paid.keys()], dayKey)) {
    unitPrices(lots.map((lot) => paid.get(lot)!), knownOf(key)).forEach((p, i) => price.set(lots[i]!, p));
  }
  return snapshots.map((s) => {
    const holdings = s.holdings.map((h): Holding => {
      const paid = trouble.get(h);
      return paid ? { ...h, lots: undefined, problem: 'paid_differs', paid } : { ...h, lots: h.lots?.map(({ paid: _, ...lot }, i) => ({ ...lot, price: price.get(h.lots![i]!)! })) };
    });
    return { ...s, holdings, complete: holdings.every((h) => h.lots) };
  });
}

/** 前一次的庫存，加上之後建立的、減掉之後平倉的，要等於這一次的。 */
function reconcile(before: Snapshot, now: Snapshot, closings: readonly Closing[], covered: ReadonlyMap<string, { state: string }>, check: (c: Check) => void): void {
  const between = closings.filter((c) => c.closeDay > before.day && c.closeDay <= now.day);
  const items = new Map([...before.holdings, ...now.holdings, ...between].map((r) => [itemKey(r), { symbol: r.symbol, kind: r.kind, direction: r.direction }]));
  const total = (list: readonly { quantity: number }[]) => list.reduce((n, r) => n + r.quantity, 0);
  const fetched = [...daysBetween(before.day, now.day)].slice(1).every((day) => covered.get(day)?.state === 'ok');
  for (const [key, item] of [...items].sort(([a], [b]) => compare(a, b))) {
    const mine = <T extends { symbol: string; kind: Kind; direction: Direction }>(list: readonly T[]) => list.filter((r) => itemKey(r) === key);
    const [held, holding, closed] = [mine(before.holdings), mine(now.holdings), mine(between)];
    // 明細不齊就不知道這段期間建立了多少：那幾筆已經各自列進 check_item。
    if (holding.some((h) => !h.lots) || closed.some((c) => !c.lots)) continue;
    const lots = [...holding.flatMap((h) => h.lots!), ...closed.flatMap((c) => c.lots!)].filter((lot) => lot.openDay > before.day);
    // 0 元的批不是買來的（配股）：留在差額裡，讓使用者確認。
    const free = total(lots.filter((lot) => isZero(lot.price)));
    const expected = total(held) + total(lots) - free - total(closed);
    const actual = total(holding);
    if (actual === expected) continue;
    check({ what: 'quantity', day: now.day, item, expected, actual, unit: 'share', reason: !fetched ? 'realized_missing' : free > 0 && actual - expected === free ? 'stock_dividend' : actual > expected ? 'more' : 'less' });
  }
}

// ---- 交易流水 ----

interface Part { what: 'closed_lot' | 'open_lot'; ref: string; lotNo: number | null; day: string; lot: LotRow; dayTrade: boolean }

function deriveTrades(ctx: Context, closings: readonly Closing[], snapshots: readonly Snapshot[], covered: ReadonlyMap<string, { state: string }>, check: (c: Check) => void, amount: (value: Decimal | undefined) => number | null): void {
  const { account, put, reader: { currency } } = ctx;
  const out: { row: Row; parts: Row[] }[] = [];
  const base = (r: { symbol: string; kind: Kind; direction: Direction }, day: string, price: Decimal) => {
    const instrument = ctx.instruments.of(ctx.source, r.symbol, day, currency);
    return { trading_day: day, account, instrument, kind: r.kind, direction: r.direction, price: ctx.instruments.exact(instrument, price) };
  };
  const isCovered = (day: string): boolean => covered.get(day)?.state === 'ok';
  for (const c of closings) {
    const tradeId = id('trade', 'close', c.id);
    out.push({
      row: { trade_id: tradeId, ...base(c, c.closeDay, c.price), side: c.direction === 'long' ? 'sell' : 'buy', role: 'close', quantity: c.quantity, fee: null, tax: null, day_trade_quantity: dayTradeQuantity(c), currency, order_no: c.orderNo ?? null, complete: flag(c.lots !== undefined && isCovered(c.closeDay)) },
      parts: [{ trade_id: tradeId, part_no: 1, what: 'realized', ref_id: c.id, lot_no: null, quantity: c.quantity }],
    });
  }

  // 建立的那一邊：同一天、同價、同種類的批合成一次。券商沒有給能認的編號，分不出是一次還是兩次；一次買進被分好幾次賣掉的也要合回來。
  const closedParts = groupBy(closings.flatMap((c) => (c.lots ?? []).map((lot, i): Part => ({ what: 'closed_lot', ref: c.id, lotNo: i + 1, day: c.closeDay, lot, dayTrade: lot.openDay === c.closeDay }))), (p) => lotKey(p.lot));
  /** 每一批在每次庫存裡還剩多少：外層是哪一批，內層是第幾次庫存。 */
  const history = new Map<string, Map<number, Part[]>>();
  snapshots.forEach((s, index) => {
    const counts = new Map<string, number>();
    for (const lot of s.holdings.flatMap((h) => h.lots ?? [])) {
      const key = lotKey(lot);
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      let days = history.get(key);
      if (!days) history.set(key, days = new Map());
      const part: Part = { what: 'open_lot', ref: openLotId(account, lot, n), lotNo: null, day: s.day, lot, dayTrade: false };
      const list = days.get(index);
      if (list) list.push(part); else days.set(index, [part]);
    }
  });
  const total = (parts: readonly Part[]) => parts.reduce((n, p) => n + p.lot.quantity, 0);
  const incomplete = groupBy(closings.filter((c) => !c.lots), itemKey);
  /** 每次庫存裡，哪幾檔的明細沒查到。 */
  const gaps = snapshots.map((s) => new Set(s.holdings.filter((h) => !h.lots).map(itemKey)));
  /** 從這一天起，已實現連續查到哪一天（那天就沒查到的不在裡面）。 */
  const reach = new Map<string, string>();
  for (const day of [...covered.keys()].filter(isCovered).sort().reverse()) reach.set(day, reach.get(nextDay(day)) ?? day);
  const openings = [...new Set([...closedParts.keys(), ...history.keys()])].sort(compare).flatMap((key) => {
    const closed = closedParts.get(key) ?? [];
    const held = history.get(key);
    const { lot } = (closed[0] ?? [...held!.values()][0]![0])!;
    if (isZero(lot.price)) return []; // 配股不是買賣
    // 原本有多少：那一天還剩的加上到那一天為止平掉的，每一天算出來都一樣。某一天比較少，是那天有東西沒查到或批不見了，用最多的那天。
    const at = (index: number) => [...closed.filter((p) => p.day <= snapshots[index]!.day), ...(held?.get(index) ?? [])];
    let best = closed;
    let bestAt: number | undefined;
    for (const index of [...held?.keys() ?? []].reverse()) if (total(at(index)) > total(best)) { best = at(index); bestAt = index; }
    const seen = snapshots.flatMap((_, index) => (!gaps[index]!.has(itemKey(lot)) ? [index] : []));
    const missing = (incomplete.get(itemKey(lot)) ?? []).some((c) => c.closeDay >= lot.openDay);
    // 股數確定：至少有一次庫存，從建立到那天的已實現每天都查到了；每一次這樣的庫存，剩的加平掉的都是這個數。沒查到的日子可能賣過，不能說齊了。
    const usable = seen.filter((index) => snapshots[index]!.day >= lot.openDay && snapshots[index]!.day <= (reach.get(lot.openDay) ?? ''));
    const proven = usable.length > 0 && usable.every((index) => total(at(index)) === total(best));
    // 批不見了：最後一次還完整的是哪天的庫存、之後第一次看得到明細的是哪天（還沒有的不知道，不算不見）。
    const later = bestAt === undefined ? undefined : seen.find((index) => index > bestAt!);
    const gone = later === undefined ? undefined : { from: bestAt!, to: later, after: snapshots[bestAt!]!.day, until: snapshots[later]!.day, left: total(at(later)) };
    return [{ lot, best, missing, proven, gone, closed, held }];
  });
  // 有批不見的那一檔，那段期間建立的別的批，可能就是它換了價格、種類或建立日（減資、融資變現股、券商改了均價）：股數會重複算。更早建立的不用另外看：前一次庫存沒有它，上面就不算確定。
  const replaced = groupBy(openings.filter((o) => o.gone), (o) => o.lot.symbol);
  const doubled = (lot: LotRow): boolean => (replaced.get(lot.symbol) ?? []).some((o) => lot.openDay > o.gone!.after && lot.openDay <= o.gone!.until);
  /** 不見的那一批可能變成了哪一批：只拿來猜原因，不影響算出來的數字。同一檔、同一段時間的一起猜一次。 */
  const bySymbol = groupBy(openings, (o) => o.lot.symbol);
  const guesses = new Map<string, Map<LotRow, string[]>>();
  const movedOf = (lot: LotRow, gone: NonNullable<(typeof openings)[number]['gone']>): string[] => {
    const key = `${lot.symbol}|${gone.from}|${gone.to}`;
    let guess = guesses.get(key);
    if (!guess) {
      const between = (day: string) => day > gone.after && day <= gone.until;
      const sales = closings.filter((c) => c.symbol === lot.symbol && between(c.closeDay));
      guess = movedClues(bySymbol.get(lot.symbol)!.map((o): Moved => ({
        lot: o.lot, lost: o.gone?.from === gone.from && o.gone.to === gone.to ? total(o.best) - o.gone.left : 0,
        before: total(o.held?.get(gone.from) ?? []), held: total(o.held?.get(gone.to) ?? []), closed: total(o.closed.filter((p) => between(p.day))),
        closedThatDay: total(o.closed.filter((p) => p.day === gone.after)),
      })), {
        after: gone.after, sale: !sales.length ? 'none' : sales.every((c) => c.lots) ? 'known' : 'unclear',
        sure: [gone.from, gone.to].every((index) => snapshots[index]!.holdings.every((h) => h.symbol !== lot.symbol || h.lots)), onTick: (price) => ctx.reader.onTick(lot.symbol, price),
      });
      guesses.set(key, guess);
    }
    return guess.get(lot) ?? [];
  };
  for (const { lot, best, missing, proven, gone } of openings) {
    const tradeId = openTradeId(account, lot);
    // 有平倉的明細還沒補到的，那一筆已經列了，補到再看。
    if (gone && !missing) {
      const checkedAll = [...daysBetween(gone.after, gone.until)].slice(1).every(isCovered);
      if (checkedAll) ctx.clue('open_lots', 'lot_changed', movedOf(lot, gone));
      check({ what: 'open_lots', day: lot.openDay, item: lot, expected: total(best), actual: gone.left, unit: 'share', reason: checkedAll ? 'lot_changed' : 'realized_missing', ref: tradeId });
    }
    const fees = best.map((p) => p.lot.fee);
    const taxes = best.map((p) => p.lot.tax);
    const orders = new Set(best.map((p) => p.lot.orderNo));
    out.push({
      row: {
        trade_id: tradeId, ...base(lot, lot.openDay, lot.price), side: lot.direction === 'long' ? 'buy' : 'sell', role: 'open', quantity: total(best),
        fee: fees.includes(undefined) ? null : amount(sum(fees as Decimal[])), tax: taxes.includes(undefined) ? null : amount(sum(taxes as Decimal[])),
        day_trade_quantity: best.reduce((n, p) => n + (p.dayTrade ? p.lot.quantity : 0), 0), currency, order_no: orders.size === 1 ? [...orders][0] ?? null : null, complete: flag(proven && !missing && !doubled(lot)),
      },
      parts: best.map((p, i) => ({ trade_id: tradeId, part_no: i + 1, what: p.what, ref_id: p.ref, lot_no: p.lotNo, quantity: p.lot.quantity })),
    });
  }
  out.sort((a, b) => compare(`${a.row.trading_day}|${a.row.instrument}|${a.row.trade_id}`, `${b.row.trading_day}|${b.row.instrument}|${b.row.trade_id}`));
  for (const { row, parts } of out) { put('trade', row); for (const part of parts) put('trade_part', part); }
}
