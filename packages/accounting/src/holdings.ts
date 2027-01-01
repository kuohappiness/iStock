// 現在有哪些庫存（規格第 3 段 3a 第 1 點）：每個帳戶最近一次採用了的清單，每天收集的或按「更新」的，看哪個新。只讀，不改任何一列。
// 按「更新」查到的不進整理層（沒有收盤、沒有明細），所以直接從原始層讀；每天收集的照整理層採用了哪一次。要先 rebuild 過。
import type { DatabaseSync } from 'node:sqlite';
import { add, times, toScaled, ZERO } from './decimal.ts';
import type { Decimal } from './decimal.ts';
import { itemKey, READERS } from './derive.ts';
import type { Direction, FetchRow, Kind, PositionRow } from './reader.ts';
import { Unreadable } from './reader.ts';

/** 價格的整數是元乘上 10 的幾次方：券商的均價小數比成交價多。 */
export const HOLDING_PRICE_DECIMALS = 6;
/** 往前帶幾個存到的交易日，給「今天」找前一個交易日用。 */
const DAYS = 5;

export interface HoldingItem { symbol: string; kind: Kind; direction: Direction; quantity: number }
export interface Holding extends HoldingItem {
  /** 查不到是哪個市場的沒有。 */
  venue: string | undefined; name: string | undefined; currency: string; multiplier: number;
  /** 價格都是乘上 10^HOLDING_PRICE_DECIMALS 的整數。同一檔分成好幾筆的，照股數平均。 */
  avgPrice: number;
  /** 券商那次用的現價、算出來的未實現損益（元，四捨五入）；沒給或給 0 的現價就沒有。 */
  lastPrice: number | undefined; unrealized: number | undefined;
}
export interface AccountHoldings {
  account: string;
  /** 這份清單是什麼時候查的（epoch 微秒）；還沒有採用過任何一份的沒有。 */
  at: number | undefined;
  holdings: Holding[];
  /** 之後查到空的、還沒確認：上面留著上一份。 */
  emptyAt: number | undefined;
  /** 之後查到的看不懂（券商改了格式）：上面留著上一份。 */
  unreadableAt: number | undefined;
  /** 最近幾個有存到的交易日，收盤後各有多少；新的在前。沒存到的那天不在裡面。venue 是給「今天賣光了」認是哪一檔用的，查不到的沒有。 */
  days: { day: string; items: (HoldingItem & { venue: string | undefined })[] }[];
}
export interface CurrentHoldings {
  /** 證券帳戶的。 */
  accounts: AccountHoldings[];
}

interface Fetched { id: string; fetched_at: number; same_as: string | null }
interface Fact { venue: string | null; name: string | null; currency: string; multiplier: number }

const merged = (rows: readonly PositionRow[]): PositionRow[][] => {
  const groups = new Map<string, PositionRow[]>();
  for (const row of rows) { const group = groups.get(itemKey(row)); if (group) group.push(row); else groups.set(itemKey(row), [row]); }
  return [...groups.values()];
};
const totalOf = (rows: readonly PositionRow[]): number => rows.reduce((n, r) => n + r.quantity, 0);
/** 照股數平均，換成整數。 */
function average(rows: readonly PositionRow[], price: (row: PositionRow) => Decimal): number {
  const total = rows.reduce((n, r) => add(n, times(price(r), r.quantity)), ZERO);
  const value = toScaled({ n: (total.n * 10n ** 12n) / BigInt(totalOf(rows)), s: total.s + 12 }, HOLDING_PRICE_DECIMALS);
  if (value === undefined) throw new Unreadable('range');
  return value;
}

export function readHoldings(db: DatabaseSync): CurrentHoldings {
  const accounts = db.prepare('SELECT account, source, type FROM account ORDER BY account').all() as { account: string; source: string; type: string }[];
  const covered = db.prepare("SELECT v.day, f.id, f.fetched_at, f.same_as FROM covered_day v JOIN fetch f ON f.id = v.fetch_id WHERE v.account = ? AND v.what = 'positions' AND v.state IN ('ok', 'lots_missing') ORDER BY v.day DESC LIMIT ?");
  const doubted = db.prepare("SELECT f.id, f.fetched_at, f.same_as FROM covered_day v JOIN fetch f ON f.id = v.fetch_id WHERE v.account = ? AND v.what = 'positions' AND v.state = 'suspicious' AND f.fetched_at > ? ORDER BY f.fetched_at DESC");
  const manual = db.prepare("SELECT id, fetched_at, same_as FROM fetch WHERE account = ? AND query = 'positions' AND purpose = 'manual' AND status = 'ok' AND unit = 'Share' AND fetched_at > ? ORDER BY fetched_at DESC, rowid DESC");
  const rowsOf = db.prepare('SELECT json FROM raw_row WHERE fetch_id = ? ORDER BY seq');
  // 最後一筆寫沒有市場的是下市了：名稱照舊，市場寫不知道。
  const facts = db.prepare(`SELECT (SELECT venue FROM symbol_fact WHERE source = f.source AND symbol = f.symbol ORDER BY observed_day DESC, observed_at DESC, rowid DESC LIMIT 1) AS venue, name, currency, multiplier
    FROM symbol_fact f WHERE source = ? AND symbol = ? AND venue IS NOT NULL ORDER BY observed_day DESC, observed_at DESC, rowid DESC LIMIT 1`);

  const out: CurrentHoldings = { accounts: [] };
  for (const { account, source, type } of accounts) {
    const reader = READERS[source];
    if (type !== 'securities' || !reader) continue;
    const factOf = (symbol: string) => facts.get(source, symbol) as Fact | undefined;
    /** 看不懂的是 undefined。0 股（當天賣光還列著的）不算。 */
    const read = (f: Fetched): PositionRow[] | undefined => {
      try {
        return reader.positions((rowsOf.all(f.same_as ?? f.id) as { json: string }[]).map((r) => JSON.parse(r.json) as FetchRow)).filter((r) => r.quantity > 0);
      } catch (error) { if (error instanceof Unreadable) return undefined; throw error; }
    };
    const days = (covered.all(account, DAYS) as unknown as (Fetched & { day: string })[]).map((f) => ({ ...f, rows: read(f) ?? [] }));
    let at = days[0]?.fetched_at;
    let rows = days[0]?.rows ?? [];
    let emptyAt: number | undefined;
    let unreadableAt: number | undefined;
    // 已經確認過沒有庫存的，再查到空的就是一樣。
    const none = at !== undefined && rows.length === 0;
    const later = [
      ...(manual.all(account, at ?? 0) as unknown as Fetched[]).map((f) => ({ ...f, usable: true })),
      // 每天收集的、整理層沒採用的（空的還沒確認、還沒收盤就查的）：只看它是不是空的。
      ...(doubted.all(account, at ?? 0) as unknown as Fetched[]).map((f) => ({ ...f, usable: false })),
    ].sort((x, y) => y.fetched_at - x.fetched_at);
    for (const f of later) {
      const found = read(f);
      if (!found) unreadableAt ??= f.fetched_at;
      else if (!found.length && !none) emptyAt ??= f.fetched_at;
      else if (f.usable) { [at, rows] = [f.fetched_at, found]; break; }
    }
    const holdings = merged(rows).map((group): Holding => {
      const [first] = group as [PositionRow];
      const fact = factOf(first.symbol);
      const priced = group.every((r) => r.lastPrice && r.lastPrice.n > 0n);
      const pnl = group.every((r) => r.unrealized) ? toScaled(group.reduce((n, r) => add(n, r.unrealized!), ZERO), 0) : undefined;
      return {
        symbol: first.symbol, kind: first.kind, direction: first.direction, quantity: totalOf(group), venue: fact?.venue ?? undefined, name: fact?.name ?? undefined, currency: fact?.currency ?? reader.currency, multiplier: fact?.multiplier ?? 1,
        avgPrice: average(group, (r) => r.avgPrice), lastPrice: priced ? average(group, (r) => r.lastPrice!) : undefined, unrealized: pnl,
      };
    });
    out.accounts.push({
      account, at, holdings, emptyAt, unreadableAt,
      days: days.map((d) => ({ day: d.day, items: merged(d.rows).map((g) => ({ symbol: g[0]!.symbol, kind: g[0]!.kind, direction: g[0]!.direction, quantity: totalOf(g), venue: factOf(g[0]!.symbol)?.venue ?? undefined })) })),
    });
  }
  return out;
}
