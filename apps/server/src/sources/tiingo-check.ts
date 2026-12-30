// 核對一檔美股的歷史（docs/tasks/us-stocks.md 第 4 段的握手）：只讀資料庫，不向任何來源查。
// **只回日期、筆數與一不一樣**，不回價格與量；代號由使用者自己給，沒給是 SPY。
// - 日 K：Tiingo 的從哪天到哪天、有幾根、最近一年缺哪幾個交易日；配息與分割各幾筆。
// - 和永豐比：存著的正規盤 1 分 K 重新合成日 K，收盤和 Tiingo 的差超過 0.1% 的有幾天、完全一樣的有幾天。
// - 夜盤的 1 分 K：最近幾天四個時段各有幾根、是伺服器自己合成的（core）還是來源補過的。digest 是收盤與量算出來的短碼：
//   補之前、之後各跑一次，不一樣就是換過了；從短碼看不出價格。
import { createHash } from 'node:crypto';
import { differs, TIINGO_SOURCE } from '@istock/adapter-tiingo';
import { addDays, isValidInstrument } from '@istock/sdk';
import type { Bar, InstrumentId, MarketDays, TradingDay } from '@istock/sdk';
import { AdminError } from '../admin/channel.ts';
import type { Storage } from '../storage/storage.ts';
import { dailyFromMinutes } from './minute-history.ts';
import type { TiingoEntry } from './tiingo.ts';
import { regularOnly } from './us-history.ts';

/** 1 分 K 往回看幾個交易日（永豐的歷史約四個月）；一次讀幾天。 */
const MINUTE_DAYS = 100;
const READ_DAYS = 5;

/** tiingo-check 的結果。 */
export interface TiingoCheck {
  instrument: InstrumentId;
  daily: { from: TradingDay | null; to: TradingDay | null; bars: number; missing: TradingDay[] };
  actions: { dividend: number; split: number };
  /** 自己還原的收盤和 Tiingo 還原的比（查全部歷史那一次記下的）。 */
  adjusted: { days: number; off: number } | null;
  /** 永豐的 1 分 K 合的日 K 收盤和 Tiingo 比。 */
  minute: { days: number; same: number; off: number };
  sessions: { day: TradingDay; sessions: { id: string; sources: Record<string, number>; digest: string }[] }[];
}

export async function tiingoCheck(storage: Pick<Storage, 'readBars' | 'loadCorporateActions'>, days: MarketDays, asked: unknown, entry: (id: InstrumentId) => TiingoEntry | undefined, last: TradingDay): Promise<TiingoCheck> {
  const id = asked === undefined ? 'US:SPY' : `US:${String(asked)}`;
  if (!isValidInstrument(id)) throw new AdminError('代號看不懂：寫美股的代號，例如 SPY');
  const daily = (await storage.readBars({ instrument: id, interval: '1d', from: Number.MIN_SAFE_INTEGER, to: Number.MAX_SAFE_INTEGER })).bars;
  const tiingo = new Map(daily.filter((b) => b.source === TIINGO_SOURCE).map((b) => [b.tradingDay, b.close]));
  const own = [...tiingo.keys()];
  const actions = (await storage.loadCorporateActions(id)).filter((a) => a.source === TIINGO_SOURCE);
  const missing: TradingDay[] = [];
  for (let d = own.at(-1); d && d > addDays(own.at(-1)!, -365) && d > own[0]!; d = days.previous(d)) if (!tiingo.has(d)) missing.push(d);

  const back: TradingDay[] = [];
  for (let d = last; back.length < MINUTE_DAYS; d = days.previous(d)) back.push(d);
  const compared = { days: 0, same: 0, off: 0 };
  const sessions: TiingoCheck['sessions'] = [];
  for (let i = 0; i < back.length; i += READ_DAYS) {
    const chunk = back.slice(i, i + READ_DAYS);
    const read = (await storage.readBars({ instrument: id, interval: '1m', from: days.startsAt(chunk.at(-1)!), to: days.sessions(chunk[0]!).at(-1)!.lateEnd })).bars;
    for (const bar of dailyFromMinutes(regularOnly(days, read))) {
      const theirs = tiingo.get(bar.tradingDay);
      if (theirs === undefined) continue;
      compared.days++;
      if (bar.close === theirs) compared.same++;
      if (differs(bar.close, theirs)) compared.off++;
    }
    if (i === 0) sessions.push(...chunk.map((day) => ({ day, sessions: sessionsOf(days, day, read.filter((b) => b.tradingDay === day)) })));
  }
  return {
    instrument: id, daily: { from: own[0] ?? null, to: own.at(-1) ?? null, bars: own.length, missing: missing.sort() },
    actions: { dividend: actions.filter((a) => a.kind === 'dividend').length, split: actions.filter((a) => a.kind === 'split').length },
    adjusted: entry(id)?.adjusted ?? null, minute: compared, sessions,
  };
}

/** 一天四個時段各有幾根、來源各幾根。 */
function sessionsOf(days: MarketDays, day: TradingDay, bars: readonly Bar[]) {
  return days.sessions(day).map((s) => {
    const list = bars.filter((b) => b.start >= s.start && b.start < s.end);
    const sources: Record<string, number> = {};
    for (const b of list) sources[b.source] = (sources[b.source] ?? 0) + 1;
    return { id: s.id, sources, digest: createHash('sha256').update(list.map((b) => `${b.start}:${b.close}:${b.volume}`).join('|')).digest('hex').slice(0, 8) };
  });
}
