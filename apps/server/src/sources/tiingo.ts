// 美股多年的日 K、配息與分割（docs/tasks/us-stocks.md 第 4 段）：有在看的那幾檔，向 Tiingo 查（adapters/tiingo），用使用者自己的金鑰。
// - **金鑰**只從保管處拿（tiingo.api-key），每一次請求才讀：存好之後 15 秒內自己開始，不用重開伺服器。沒有金鑰就不查，
//   日 K 只有永豐那幾個月，裝置問價格調整時一起告訴它原因（dailyHistory）。
// - **什麼時候查**：沒查過的馬上查全部歷史；查過的每天台北 09:30（來源更正完）以後查一次，往前多要 💡 10 天，更正的一起換掉。
//   一次一檔、一檔一個請求；正在看的先，再來是還沒有歷史的。
// - **額度**記在帳上（存在服務的資料庫，行情資料刪掉重抓也還在）：每小時、每天的請求數，31 天內查過幾檔、收了多少。快到免費帳號的
//   上限就先不查，過了再接著做；來源說用完了（429）就停一小時，再一次加倍。
// - 日 K 蓋掉永豐 1 分 K 合的（storage 的 barRank）；蓋之前比兩邊的收盤，只記差超過 0.1% 的有幾天。
// - 都不影響即時行情：失敗只記下來，晚點再試。log 只有種類與筆數，沒有金鑰、代號與價格。
// 管理指令：tiingo-status（進度與額度）、tiingo-check（核對一檔，tiingo-check.ts）。
import { setTimeout as sleep } from 'node:timers/promises';
import { createTiingoClient, differs, parsePrices, TIINGO_SOURCE, TiingoError } from '@istock/adapter-tiingo';
import type { FailureKind, FetchLike } from '@istock/adapter-tiingo';
import { addDays, localParts, localToMicros, marketOf, parseInstrumentId } from '@istock/sdk';
import type { CorporateAction, DailyHistory, DailyNote, InstrumentId, MarketDays, Micros, TradingDay } from '@istock/sdk';
import type { AdminCommand } from '../admin/channel.ts';
import type { CommandHost } from '../server.ts';
import { tiingoCheck } from './tiingo-check.ts';
import { lastFinished, watchedUs } from './us-history.ts';

export const TIINGO_KEY = 'tiingo.api-key'; // leak-ok: 保管處裡的名稱，不是金鑰
/** 進度：和 K 棒放在同一個檔，行情資料刪掉時一起不見、從頭查。 */
export const TIINGO_META = 'tiingo.daily';
const LEDGER_SETTING = 'tiingo.ledger';

/** 💡 免費帳號的上限是每小時 50 次、每天 1,000 次、每月 500 檔與 1 GB（D-020）；各留一點，不碰到真的上限。 */
export const TIINGO_LIMITS = { hour: 45, day: 950, symbols: 480, bytes: 900_000_000 } as const;
/** 每月的都用「最近 31 天」算：不管來源從哪一天起算都不會超過。 */
const MONTH_DAYS = 31;
/** 每天幾點以後查（台北）：美東 20:00 更正完，冬天是 09:00。 */
const READY = { hour: 9, minute: 30 };
const OVERLAP_DAYS = 10;
/** 比 1928 年還早，全部的歷史。 */
const FROM_START = '1900-01-01';
const SECOND = 1_000_000;
const HOUR = 3_600 * SECOND;
const DAY = 24 * HOUR;
/** 💡 來源還沒有最近那天的、連不上的、存不進去的，多久之後再試；沒有這個代號、看不懂、金鑰不對的隔一天（看不懂的每次都收一整份）。 */
const RETRY = HOUR;
/** 💡 最近那天一直沒有（停牌、下市），試幾次就等下一個交易日。 */
const DAY_TRIES = 3;
/** 💡 連續幾檔連不上，就全部停一小時。 */
const FAILS_PAUSE = 3;
const IMPORT_CHUNK = 1_000;
const CHECK_EVERY_MS = 15_000;
/** 💡 兩個請求之間隔多久：第一次補幾十檔時，寫資料庫不連成一片。 */
const GAP_MS = 2_000;

/** 一檔的進度。 */
export interface TiingoEntry {
  /** 日 K 有到哪一天。 */
  through?: TradingDay;
  /** 它的前一個交易日來源沒有（那天留著永豐合的）。 */
  gap?: boolean;
  /** 最近收完的那天是這一天時，已經查過了（來源沒有的也算）。 */
  checked?: TradingDay;
  tries?: number;
  /** 上一次沒查成的原因；查成了就沒有。 */
  failed?: FailureKind;
  retryAt?: Micros;
  /** 看不懂、沒存的列（最近一次）。 */
  bad?: number;
  /** 自己還原的收盤和 Tiingo 還原的比（查全部歷史那一次）。 */
  adjusted?: { days: number; off: number };
  /** 蓋掉的日 K（永豐的 1 分 K 合的）收盤和 Tiingo 比：累計幾天、差超過 0.1% 的幾天。 */
  closes?: { days: number; off: number };
}

/** tiingo-status 的結果。 */
export interface TiingoStatus {
  key: 'ok' | 'noKey' | 'badKey';
  running: boolean;
  pausedUntil: Micros | null;
  target: TradingDay;
  watched: number;
  withHistory: number;
  waiting: number;
  notFound: InstrumentId[];
  failed: number;
  bad: number;
  adjusted: { days: number; off: number };
  closes: { days: number; off: number };
  used: { hour: number; day: number; symbols: number; bytes: number; total: number };
}

const utcDay = (at: Micros) => new Date(at / 1000).toISOString().slice(0, 10);
const eventText = (a: CorporateAction) => [a.tradingDay, a.source, a.kind, a.prevClose, a.referencePrice].join();

interface Ledger {
  /** 24 小時內每一次請求的時間。 */
  hits: Micros[];
  /** 31 天內查過的那幾檔，最後一次是什麼時候。 */
  symbols: Record<InstrumentId, Micros>;
  /** 31 天內每天（UTC）收了多少位元組。 */
  bytes: Record<string, number>;
  /** 從頭到現在的請求數。 */
  total: number;
}

export interface TiingoOptions {
  /** 美股的行事曆。 */
  days: MarketDays;
  /** 測試用。 */
  fetch?: FetchLike;
  systemNow?: () => Micros;
  gapMs?: number;
  setTimer?: (fn: () => Promise<void>, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export function tiingoHistory(host: CommandHost, options: TiingoOptions): Record<string, AdminCommand> {
  const { days } = options;
  const now = options.systemNow ?? (() => Date.now() * 1000);
  const client = createTiingoClient({ fetch: options.fetch });
  const market = marketOf('US').rules.id;
  const abort = new AbortController();
  let entries: Record<InstrumentId, TiingoEntry> = {};
  let ledger: Ledger = { hits: [], symbols: {}, bytes: {}, total: 0 };
  let running: Promise<void> | undefined;
  /** 來源說用完了、或連著幾檔連不上：停到什麼時候。 */
  let paused: { until: Micros; why: 'limited' | 'network'; times: number } | undefined;
  let failsInRow = 0;
  /** 上一輪結束時每一檔沒有多年日 K 的原因。 */
  let toldNotes = new Map<InstrumentId, DailyNote | undefined>();
  /** 來源說不對的那一把：換了新的就馬上再試，不然隔一天（只放在記憶體）。 */
  let refused: { key: string; until: Micros } | undefined;

  const loaded = (async () => {
    const parse = <T extends object>(text: string | undefined, fallback: T): T => {
      try { return { ...fallback, ...JSON.parse(text ?? '{}') as Partial<T> }; } catch { return fallback; /* 壞了就從頭 */ }
    };
    entries = parse(await host.storage.getMarketMeta(TIINGO_META), entries);
    ledger = parse(await host.storage.getSetting(LEDGER_SETTING), ledger);
  })();
  loaded.catch(() => undefined);

  const key = (): string | undefined => host.vault()?.get(TIINGO_KEY)?.trim() || undefined;
  /** 現在該有哪一天為止的日 K：最近一個已過的台北 09:30 時，美股最近收完的那天。 */
  const target = (at: Micros): TradingDay => {
    const today = localParts(at, 'TWSE').day;
    const ready = localToMicros('TWSE', today, READY.hour, READY.minute);
    return lastFinished(days, at >= ready ? ready : localToMicros('TWSE', addDays(today, -1), READY.hour, READY.minute));
  };
  /** 還在等。最多等一天：比那更久的是時鐘跳到未來時記的，不算（💡 多留一小時，時鐘往回對一點時不會提早問）。 */
  const waiting = (until: Micros | undefined, at: Micros): boolean => until !== undefined && until > at && until <= at + DAY + HOUR;
  const isDue = (id: InstrumentId, at: Micros, day: TradingDay): boolean => {
    const entry = entries[id];
    // checked 比 day 晚的也是時鐘跳過
    return !entry || (!waiting(entry.retryAt, at) && entry.checked !== day);
  };

  const used = (at: Micros) => {
    const month = utcDay(at - MONTH_DAYS * DAY);
    // 時鐘跳過的：未來的當成現在的，一樣會過期
    ledger.hits = ledger.hits.map((t) => Math.min(t, at)).filter((t) => t > at - DAY);
    ledger.symbols = Object.fromEntries(Object.entries(ledger.symbols).map(([id, t]) => [id, Math.min(t, at)] as const).filter(([, t]) => t > at - MONTH_DAYS * DAY));
    const today = utcDay(at);
    const bytes: Record<string, number> = {};
    for (const [d, n] of Object.entries(ledger.bytes)) if (d >= month) { const day = d > today ? today : d; bytes[day] = (bytes[day] ?? 0) + n; }
    ledger.bytes = bytes;
    return { hour: ledger.hits.filter((t) => t > at - HOUR).length, day: ledger.hits.length, symbols: Object.keys(ledger.symbols).length, bytes: Object.values(ledger.bytes).reduce((a, b) => a + b, 0) };
  };
  /** 額度還夠查這一檔。 */
  const room = (id: InstrumentId, at: Micros): boolean => {
    const u = used(at);
    return u.hour < TIINGO_LIMITS.hour && u.day < TIINGO_LIMITS.day && u.bytes < TIINGO_LIMITS.bytes && (id in ledger.symbols || u.symbols < TIINGO_LIMITS.symbols);
  };
  const saveLedger = () => host.storage.setSetting(LEDGER_SETTING, JSON.stringify(ledger));

  /** 該查的，照先後：正在看的、還沒有歷史的、其他。 */
  const due = (at: Micros): InstrumentId[] => {
    const day = target(at);
    const viewing = new Set(host.core.subscriptions.demandedList('viewing'));
    const rank = (id: InstrumentId) => (viewing.has(id) ? 0 : entries[id]?.through ? 2 : 1);
    return watchedUs(host).filter((id) => isDue(id, at, day)).sort((a, b) => rank(a) - rank(b));
  };

  /** 查一檔、存起來；回日 K 或事件有沒有變（每天都往前多要，沒變的不用叫裝置重拿）。 */
  const fetchOne = async (id: InstrumentId, secret: string): Promise<boolean> => {
    const at = now();
    const day = target(at);
    const { failed: _failed, retryAt: _retryAt, ...entry } = entries[id] ?? {};
    // 先記再送：送到一半關掉的那一次也算
    ledger.hits.push(at);
    ledger.symbols[id] = at;
    ledger.total++;
    await saveLedger();
    const full = entry.through === undefined;
    const count = async (bytes: number) => {
      const utc = utcDay(at);
      ledger.bytes[utc] = (ledger.bytes[utc] ?? 0) + bytes;
      await saveLedger();
    };
    const got = await client.prices(secret, parseInstrumentId(id).symbol, full ? FROM_START : addDays(entry.through!, -OVERLAP_DAYS), abort.signal).catch(async (error: unknown) => {
      // 收到一半斷掉、看不懂的也算流量
      if (error instanceof TiingoError && error.bytes) await count(error.bytes);
      throw error;
    });
    await count(got.bytes);
    const parsed = parsePrices(id, got.body);
    // 還沒更正完的那天不存；還原的核對要用整份的（Tiingo 的還原價含最後那幾天的事件）
    const bars = parsed.bars.filter((b) => b.tradingDay <= day);
    const actions = parsed.actions.filter((a) => a.tradingDay <= day);
    if (full && !bars.length) throw new TiingoError('notFound');
    let changed = false;
    if (bars.length) {
      const old = (await host.storage.readBars({ instrument: id, interval: '1d', from: bars[0]!.start, to: bars.at(-1)!.start + 1 })).bars;
      const had = new Map(old.map((b) => [b.tradingDay, b]));
      changed = bars.some((b) => { const o = had.get(b.tradingDay); return o?.source !== TIINGO_SOURCE || (['open', 'high', 'low', 'close', 'volume'] as const).some((k) => o[k] !== b[k]); });
      const theirs = new Map(bars.map((b) => [b.tradingDay, b.close]));
      const both = old.filter((b) => b.source !== TIINGO_SOURCE && theirs.has(b.tradingDay));
      const closes = entry.closes ?? { days: 0, off: 0 };
      entry.closes = { days: closes.days + both.length, off: closes.off + both.filter((b) => differs(b.close, theirs.get(b.tradingDay)!)).length };
      for (let i = 0; i < bars.length; i += IMPORT_CHUNK) await host.storage.importDailyBars(bars.slice(i, i + IMPORT_CHUNK));
      if (actions.length) {
        const known = new Set((await host.storage.loadCorporateActions(id)).map(eventText));
        changed ||= actions.some((a) => !known.has(eventText(a)));
        await host.storage.importCorporateActions(actions);
      }
      entry.through = bars.at(-1)!.tradingDay;
      if (theirs.has(days.previous(entry.through))) delete entry.gap; else entry.gap = true;
    }
    entry.bad = parsed.bad;
    if (full) entry.adjusted = parsed.adjusted;
    const tries = (entry.tries ?? 0) + 1;
    if (entry.through! >= day || tries >= DAY_TRIES) {
      delete entry.tries;
      entries[id] = { ...entry, checked: day };
    } else entries[id] = { ...entry, tries, retryAt: at + RETRY };
    return changed;
  };

  const failedOn = (id: InstrumentId, error: unknown, secret: string) => {
    const at = now();
    const kind: FailureKind = error instanceof TiingoError ? error.kind : 'format';
    host.log.warn('tiingo.failed', { kind });
    if (kind === 'badKey') { refused = { key: secret, until: at + DAY }; return; }
    if (kind === 'limited') {
      const times = paused?.why === 'limited' ? paused.times + 1 : 0;
      paused = { until: at + Math.min(HOUR * 2 ** times, DAY), why: 'limited', times };
      return;
    }
    entries[id] = { ...entries[id], failed: kind, retryAt: at + (error instanceof TiingoError && kind !== 'network' ? DAY : RETRY) };
    if (kind === 'network' && ++failsInRow >= FAILS_PAUSE) paused = { until: at + RETRY, why: 'network', times: 0 };
  };

  const run = async () => {
    let done = 0;
    let unsent = false;
    const send = () => { unsent = false; host.core.historyChanged(market); };
    try {
      for (;;) {
        const at = now();
        const secret = key();
        if (!secret || (refused?.key === secret && waiting(refused.until, at)) || waiting(paused?.until, at)) break;
        const id = due(at).find((one) => room(one, at));
        if (!id) break;
        // 隔一下再送下一個；關機時不等
        if (done++) await sleep(options.gapMs ?? GAP_MS, undefined, { signal: abort.signal }).catch(() => undefined);
        if (abort.signal.aborted) break;
        try {
          if (await fetchOne(id, secret)) unsent = true;
          paused = undefined; failsInRow = 0;
        } catch (error) {
          if (abort.signal.aborted) break;
          failedOn(id, error, secret);
        }
        await host.storage.setMarketMeta(TIINGO_META, JSON.stringify(entries));
        // 正在看的馬上叫裝置重拿；其他的整輪做完一次叫
        if (unsent && host.core.subscriptions.demandedList('viewing').includes(id)) send();
      }
    } finally {
      // 原因變了（存了金鑰、額度又有了）也叫裝置重拿，圖上才不會一直寫舊的
      // 只比上一輪也在的那幾檔：多看一檔不用叫（它打開時本來就會拿）
      const notes = new Map(watchedUs(host).filter((id) => !entries[id]?.through).map((id) => [id, noteOf(id)]));
      if (unsent || [...notes].some(([id, note]) => toldNotes.has(id) && toldNotes.get(id) !== note)) send();
      toldNotes = notes;
      if (done) host.log.info('tiingo.round', { requests: done });
    }
  };
  const tick = async () => {
    await loaded;
    if (running || abort.signal.aborted) return;
    running = run().catch((error: unknown) => host.log.warn('tiingo.round-failed', { kind: error instanceof Error ? error.name : 'unknown' })).finally(() => { running = undefined; });
    await running;
  };
  const timer = (options.setTimer ?? ((fn, ms) => setInterval(() => { void fn().catch(() => undefined); }, ms)))(tick, CHECK_EVERY_MS);
  host.onStop(async () => {
    (options.clearTimer ?? ((t) => clearInterval(t as ReturnType<typeof setInterval>)))(timer);
    abort.abort();
    await running;
  });

  const keyState = (at: Micros) => { const secret = key(); return !secret ? 'noKey' as const : refused?.key === secret && waiting(refused.until, at) ? 'badKey' as const : 'ok' as const; };
  /** 還沒有多年的日 K 的原因；馬上就會查的是 undefined。 */
  const noteOf = (id: InstrumentId): DailyNote | undefined => {
    const entry = entries[id];
    const at = now();
    const state = keyState(at);
    if (state !== 'ok') return state;
    if (entry?.failed === 'notFound') return 'notFound';
    if (waiting(paused?.until, at)) return paused!.why === 'limited' ? 'quota' : 'failed';
    return entry?.failed ? 'failed' : room(id, at) ? undefined : 'quota';
  };
  host.dailyHistory(async (id): Promise<DailyHistory | undefined> => {
    if (parseInstrumentId(id).venue !== 'US') return undefined;
    await loaded;
    const { through, gap } = entries[id] ?? {};
    if (through) return { through, ...(gap ? { gap } : {}) };
    const note = noteOf(id);
    return note && { note };
  });

  return {
    'tiingo-status': async (): Promise<TiingoStatus> => {
      await loaded;
      const at = now();
      const watched = watchedUs(host);
      const of = watched.map((id) => entries[id]);
      const sum = (pick: (e: TiingoEntry) => number | undefined) => of.reduce((n, e) => n + ((e && pick(e)) ?? 0), 0);
      return {
        key: keyState(at), running: running !== undefined, pausedUntil: paused && waiting(paused.until, at) ? paused.until : null, target: target(at),
        watched: watched.length, withHistory: of.filter((e) => e?.through).length, waiting: due(at).length,
        notFound: watched.filter((id) => entries[id]?.failed === 'notFound'), failed: of.filter((e) => e?.failed && e.failed !== 'notFound').length,
        bad: sum((e) => e.bad), adjusted: { days: sum((e) => e.adjusted?.days), off: sum((e) => e.adjusted?.off) }, closes: { days: sum((e) => e.closes?.days), off: sum((e) => e.closes?.off) },
        used: { ...used(at), total: ledger.total },
      };
    },
    'tiingo-check': async (args) => { await loaded; return tiingoCheck(host.storage, days, args.instrument, (id) => entries[id], lastFinished(days, now())); },
  };
}
