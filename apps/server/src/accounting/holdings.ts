// 送給裝置的庫存（docs/tasks/accounting.md 第 3 段 3a）：帳務資料庫讀出來的（collector.ts 的 HoldingsSource），加上行情這邊才知道的：
// 是哪一檔、查詢之後有沒有公司行動、前一個交易日收盤後有多少。只放在記憶體；內容不寫進 log。
// 公司行動：查詢之後開盤的每一個交易日都要「看過」才顯示損益，不然除息會變成虧損。看過是核心換日時用參考價比過（core.actionCheck），
// 或交易所的事件表抓到那一天了（sources/exchange.ts，每天 18:00 以後）。
import { HOLDING_PRICE_DECIMALS } from '@istock/accounting';
import type { AccountHoldings } from '@istock/accounting';
import { addDays, localToMicros } from '@istock/model';
import type { CorporateAction, HoldingBlock, HoldingsState, InstrumentId, Micros, Position, TradingDay } from '@istock/model';
import type { Core } from '../core/core.ts';
import type { Logger } from '../core/log.ts';
import type { Storage } from '../storage/storage.ts';
import type { EventsSeen } from '../sources/exchange.ts';
import type { HoldingsSource } from './collector.ts';
import { at, MARKET_OPEN } from './schedule.ts';
import type { Days } from './schedule.ts';

export interface HoldingsService {
  /** null：沒有帳務，裝置清掉畫面。 */
  state(): HoldingsState | null;
  onChange(fn: (state: HoldingsState | null) => void): void;
  refresh(): void;
  cancel(): void;
  close(): void;
}
export interface HoldingsServiceOptions {
  source: HoldingsSource;
  core: Pick<Core, 'tradingDay' | 'actionCheck' | 'actionChecksRevision' | 'instrument'> & { snapshots: Pick<Core['snapshots'], 'get'> };
  storage: Pick<Storage, 'loadCorporateActions' | 'readBars'>;
  /** 交易所的事件表看到哪裡（../sources/exchange.ts）。 */
  events(): Promise<EventsSeen>;
  days: Days;
  log: Logger;
  nowMs?: (() => number) | undefined;
  pollMs?: number | undefined;
}

/** 💡 多久看一次有沒有變（換日、看過公司行動了、「更新」又能按了）；沒看到變也隔一陣子重算（事件從別的來源補進來）。 */
const POLL_MS = 2_000;
const RECOMPUTE_MS = 60_000;
/** 往前看幾天有沒有公司行動；更久沒查過的當成還不知道。 */
const LOOK_BACK_DAYS = 400;
/** 找前一次成交往前看幾天的日 K。 */
const LAST_CLOSE_DAYS = 120;

const idOf = (venue: string, symbol: string) => `${venue}:${symbol}` as InstrumentId;

/** 一檔的公司行動看到哪裡。 */
export interface Facts {
  /** 行情現在的交易日，與它的前一個交易日。 */
  day: TradingDay | undefined;
  previous: TradingDay | undefined;
  name?: string | undefined;
  /** 那一天有公司行動。 */
  acted(day: TradingDay): boolean;
  /** 那一天看過有沒有了。 */
  seen(day: TradingDay): boolean;
}

/** 這次查詢之後才開盤的交易日，新的在前。當天開盤以前查的，當天算還沒重查過（💡 券商給的現價可能還是前一天的）。 */
export function daysSince(queriedAt: Micros, day: TradingDay, days: Days): TradingDay[] | undefined {
  const out: TradingDay[] = [];
  for (let d = day; at(d, MARKET_OPEN) * 1000 > queriedAt; d = days.previous(d)) {
    if (out.length >= LOOK_BACK_DAYS) return undefined;
    out.push(d);
  }
  return out;
}

/** 一個帳戶的庫存換成送給裝置的。facts：那一檔的公司行動看到哪裡；找不到市場的是 undefined。 */
export function toPositions(account: AccountHoldings, days: Days, facts: (id: InstrumentId) => Facts | undefined): Position[] {
  return account.holdings.map((h): Position => {
    const instrument = h.venue === undefined ? null : idOf(h.venue, h.symbol);
    const f = instrument === null ? undefined : facts(instrument);
    const day = f?.day;
    const since = day === undefined || account.at === undefined ? undefined : daysSince(account.at, day, days);
    const blocked: HoldingBlock | null = instrument === null ? 'venue'
      : since?.some((d) => f!.acted(d)) ? 'corporateAction'
        : !since?.every((d) => f!.seen(d)) ? 'actionsUnknown'
          : h.lastPrice === undefined || h.unrealized === undefined ? 'price' : null;
    const before = f?.previous === undefined ? undefined : account.days.find((d) => d.day === f.previous);
    return {
      accountRef: account.account, instrument, symbol: h.symbol, name: f?.name ?? h.name ?? h.symbol, kind: h.kind === 'sbl_short' ? 'sblShort' : h.kind, side: h.direction, currency: h.currency, multiplier: h.multiplier,
      priceDecimals: HOLDING_PRICE_DECIMALS, quantity: h.quantity, avgPrice: h.avgPrice, lastPrice: h.lastPrice ?? null, unrealizedPnl: h.unrealized ?? null, day: day ?? null,
      prevQuantity: before ? before.items.find((i) => i.symbol === h.symbol && i.kind === h.kind && i.direction === h.direction)?.quantity ?? 0 : null,
      dayBlocked: day === undefined || f!.acted(day) || !f!.seen(day), blocked,
    };
  });
}

export function createHoldingsService(options: HoldingsServiceOptions): HoldingsService {
  const { source, core, storage, days, log } = options;
  const nowMs = options.nowMs ?? Date.now;
  const listeners = new Set<(state: HoldingsState | null) => void>();
  /** 算好的那幾列，與是用哪一份算的：不是現在這一份的不送。 */
  let done: { from: string; positions: Position[] } = { from: '', positions: [] };
  let key = '';
  let computedAt = -Infinity;
  let running = false;
  let again = false;
  let closed = false;
  let sent = 'null';

  /** 那一檔的事：查一次資料庫，用在它的每一列。 */
  const load = async (id: InstrumentId, day: TradingDay | undefined, { through, missed }: EventsSeen): Promise<Facts> => {
    const actions = new Set((await storage.loadCorporateActions(id)).map((a: CorporateAction) => a.tradingDay));
    let unchanged = false;
    if (day !== undefined && core.actionCheck(id, day) === 'unsure' && !(through !== undefined && through >= day)) {
      // 前一天沒成交：今天的參考價和最後一次成交的收盤價一樣，就沒有公司行動；不一樣的等事件表。
      const reference = core.snapshots.get(id)?.referencePrice;
      const venue = id.slice(0, id.indexOf(':'));
      const { bars } = await storage.readBars({ instrument: id, interval: '1d', from: localToMicros(venue, addDays(day, -LAST_CLOSE_DAYS)), to: localToMicros(venue, day) });
      unchanged = reference !== undefined && core.snapshots.get(id)?.tradingDay === day && bars.filter((b) => b.volume > 0).at(-1)?.close === reference;
    }
    return {
      day, previous: day === undefined ? undefined : days.previous(day), name: core.instrument(id)?.name,
      acted: (d) => actions.has(d),
      seen: (d) => !missed(id, d) && ((through !== undefined && through >= d) || core.actionCheck(id, d) === 'compared' || (d === day && unchanged)),
    };
  };
  const state = (): HoldingsState | null => {
    let view;
    try { view = source.view(); } catch { return null; }
    if (!view) return null;
    // 清掉了、換了一份、還沒算好：不送舊的，也不讓人以為沒有庫存（帳戶也不列，畫面寫還沒有資料）。
    const ready = done.from === JSON.stringify(view.accounts);
    return {
      accounts: ready ? view.accounts.map((a) => ({ accountRef: a.account, at: a.at ?? null, emptyAt: a.emptyAt ?? null, unreadableAt: a.unreadableAt ?? null })) : [],
      positions: ready ? done.positions : [],
      notCovered: view.notCovered, collecting: view.collecting, ...(view.problem ? { problem: view.problem } : {}), refresh: view.refresh,
    };
  };
  const announce = () => {
    const now = state();
    const text = JSON.stringify(now);
    if (closed || text === sent) return;
    sent = text;
    for (const fn of listeners) fn(now);
  };
  const compute = async () => {
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        const accounts = source.view()?.accounts ?? [];
        const from = JSON.stringify(accounts);
        const day = core.tradingDay;
        const events = await options.events();
        const now = `${from}|${day}|${core.actionChecksRevision}|${events.through}`;
        if (now === key && nowMs() - computedAt < RECOMPUTE_MS) continue;
        const ids = [...new Set(accounts.flatMap((a) => a.holdings.flatMap((h) => (h.venue === undefined ? [] : [idOf(h.venue, h.symbol)]))))];
        const facts = new Map(await Promise.all(ids.map(async (id) => [id, await load(id, day, events)] as const)));
        done = { from, positions: accounts.flatMap((a) => toPositions(a, days, (id) => facts.get(id))) };
        key = now;
        computedAt = nowMs();
      } while (again && !closed);
    } catch (error) {
      // 只記種類：訊息可能帶代號。算不出來的先不送，下一輪再算。
      done = { from: '', positions: [] };
      key = '';
      log.warn('accounting.holdings-failed', { name: error instanceof Error ? error.name : 'unknown' });
    } finally { running = false; }
    announce();
  };
  // 有新的一份時算好才送：先送空的，畫面會閃一下。清掉了的馬上送。
  const update = () => {
    if (closed) return;
    let empty = true;
    try { empty = !source.view()?.accounts.length; } catch { /* 當成沒有 */ }
    if (empty) announce();
    void compute();
  };
  source.onChange(update);
  const timer = setInterval(update, options.pollMs ?? POLL_MS);
  timer.unref?.();
  return {
    state,
    onChange(fn) { listeners.add(fn); },
    refresh: () => source.refresh(),
    cancel: () => source.cancel(),
    close() { closed = true; clearInterval(timer); },
  };
}
