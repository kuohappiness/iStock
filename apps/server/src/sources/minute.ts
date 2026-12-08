// 全市場 1 分 K（docs/tasks/minute-kbars.md）：收盤後用來源的歷史 1 分 K 把當天全市場的存下來，再用剩下的額度往前回補。
// - 💡 台北時間 14:30 到隔天 07:30，每 10 分鐘看一次；同時只有一輪。先做當天的（3.4），再往前（3.5）。
// - 每一個請求都經過核心的查詢排程（收盤後不算一天 54 次，只受短時間窗與每日流量兩成：3.1）；這裡另外只用到預算的九成（3.2）。
// - 已經有的不重查：資料庫裡那一天有來源的 1 分 K、沒有伺服器自己合成的、而且到 13:25 以後，就算有了。
// - 回補一次查「一檔 × 半個月」，從昨天往前；最近兩段每一輪都再看一次（伺服器關著的那幾天）。
// - 每 20 個請求讀一次來源的用量，算出每檔每天真正的流量，之後拿來估（3.2、3.6）。
// - 寫過的月份記進「要重出」的清單，K 棒資料模組的匯出照它重出 1 分 K 的檔（3.7）。
// 管理指令：minute-status、minute-run（現在就跑一輪；還沒收盤的話只做往前回補）。
import type { AdapterResult, Bar, HistoryBarRequest, InstrumentId, SourceUsage, TradingDay, Venue } from '@istock/sdk';
import { addDays, localParts, localToMicros, parseInstrumentId } from '@istock/sdk';
import type { AdminCommand } from '../admin/channel.ts';
import type { CommandHost } from '../server.ts';
import { markMinuteDirty } from './minute-dirty.ts';

/** 💡 收盤後幾點（台北，當地午夜起的分鐘）開始、隔天幾點以前停。 */
export const MINUTE_START = 14 * 60 + 30;
export const MINUTE_STOP = 7 * 60 + 30;
/** 💡 收集最多用到每日預算的幾成（其餘留給核心補缺口與比對）。 */
export const BUDGET_SHARE = 0.9;
/** 一檔一天的 1 分 K 還沒量過時估的流量（位元組；和核心的一樣：270 根 × 250）。 */
export const DEFAULT_DAY_BYTES = 270 * 250;
/** 💡 量到的流量乘多少當估計值。 */
const ESTIMATE_MARGIN = 1.2;
/** 💡 每幾個請求讀一次用量（還沒量過時 5 個就先量一次，估計值早一點換成真的）。 */
const COST_SAMPLE_EVERY = 20;
const COST_FIRST_SAMPLE = 5;
/** 💡 一段裡連續幾檔「該有卻是空的」就看是不是到了來源最早的日子。 */
const EMPTY_STREAK = 20;
/** 💡 每一輪先再看最近幾段。 */
const RECENT_WINDOWS = 2;
/** 💡 那一天的歷史 K 要到這個時間（當地，分鐘）以後才算整天有了。 */
const COMPLETE_AFTER = 13 * 60 + 25;

const BACKFILL_SETTING = 'minute.backfill';
const COST_SETTING = 'minute.cost';

export interface BackfillState {
  /** 下一段要做的那一段的第一天（往前做）。 */
  cursor?: TradingDay;
  /** 來源最早有到哪一天（那一段的下一段的第一天）；有了就不再往前。 */
  earliest?: TradingDay;
  windowsDone: number;
}

export interface CostState { bytes: number; stockDays: number }

/** 半個月：1～15 日、16 日到月底。 */
export function windowOf(day: TradingDay): { start: TradingDay; end: TradingDay } {
  const month = day.slice(0, 8);
  if (Number(day.slice(8)) <= 15) return { start: `${month}01`, end: `${month}15` };
  const next = addDays(`${month}28`, 4).slice(0, 8);
  return { start: `${month}16`, end: addDays(`${next}01`, -1) };
}

/** 前一段（往前）。 */
export const previousWindow = (start: TradingDay) => windowOf(addDays(start, -1));

const taipeiMinute = (micros: number) => {
  const { microsOfDay } = localParts(micros, 'TWSE');
  return Math.floor(microsOfDay / 60_000_000);
};

/** 這一天這一檔的 1 分 K 已經有了：有來源的、沒有伺服器自己合成的、而且到收盤（13:25 以後）。 */
export function dayComplete(row: { core: number; history: number; lastHistory: number | null } | undefined, venue: Venue, day: TradingDay): boolean {
  if (!row || row.core > 0 || row.history <= 0 || row.lastHistory === null) return false;
  return row.lastHistory >= localToMicros(venue, day, Math.floor(COMPLETE_AFTER / 60), COMPLETE_AFTER % 60);
}

export interface MinuteOptions {
  /** 向來源查歷史 1 分 K（不經過排程；排程由這裡做）。 */
  historyBars: (request: HistoryBarRequest) => Promise<AdapterResult<Bar[]>>;
  usage: () => Promise<AdapterResult<SourceUsage>>;
  /** 系統時鐘，epoch 微秒。 */
  systemNow?: () => number;
  autoStart?: boolean;
  checkEveryMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** K 棒資料模組正在匯出：這時候不開始（兩邊不同時跑，要重出的月份才不會漏）。 */
  exportBusy?: () => boolean;
}

interface RoundReport {
  startedAt: number;
  endedAt?: number;
  stopped?: string;
  today: { day?: TradingDay; requested: number; written: number; skipped: number; failed: number };
  backfill: { windows: number; requested: number; written: number; empty: number; failed: number };
}

export interface MinuteCollector {
  commands: Record<string, AdminCommand>;
  /** 正在跑一輪。 */
  busy(): boolean;
}

export function minuteCollector(host: CommandHost, options: MinuteOptions): MinuteCollector {
  const now = options.systemNow ?? (() => Date.now() * 1000);
  let running = false;
  let stopping = false;
  let current: Promise<void> | undefined;
  let timer: unknown;
  let last: RoundReport | undefined;
  host.onStop(async () => {
    stopping = true;
    if (timer !== undefined) (options.clearTimer ?? ((t) => clearInterval(t as ReturnType<typeof setInterval>)))(timer);
    await current;
  });

  const readJson = async <T>(key: string, fallback: T): Promise<T> => {
    try { return { ...fallback, ...(JSON.parse((await host.storage.getSetting(key)) ?? '{}') as T) }; } catch { return fallback; }
  };
  const loadCost = () => readJson<CostState>(COST_SETTING, { bytes: 0, stockDays: 0 });
  const dayBytes = (cost: CostState) => (cost.stockDays > 0 ? Math.max(1_000, Math.ceil((cost.bytes / cost.stockDays) * ESTIMATE_MARGIN)) : DEFAULT_DAY_BYTES);

  /** 現在可以跑：收盤後到隔天早上。 */
  const inWindow = () => { const m = taipeiMinute(now()); return m >= MINUTE_START || m < MINUTE_STOP; };

  const round = async (manual: boolean): Promise<void> => {
    const scheduler = host.core.scheduler;
    const report: RoundReport = { startedAt: now(), today: { requested: 0, written: 0, skipped: 0, failed: 0 }, backfill: { windows: 0, requested: 0, written: 0, empty: 0, failed: 0 } };
    last = report;
    const cost = await loadCost();
    const months = new Set<string>();
    let sinceSample = 0;
    let sampleFrom: number | undefined;
    let sampleDays = 0;
    const readUsed = async () => { const u = await options.usage().catch(() => undefined); return u?.ok ? u.value.bytes : undefined; };

    /** 預算還夠不夠再送一個這麼大的。 */
    const budgetLeft = (estimate: number) => {
      const s = scheduler.status();
      if (s.halted) return 'halted';
      if (s.budgetBytes === undefined) return 'noBudget';
      const used = Math.max(s.usedBytes ?? 0, s.ledgerBytes);
      return used + estimate > s.budgetBytes * BUDGET_SHARE ? 'budget' : undefined;
    };
    const stopWhy = (estimate: number): string | undefined => {
      if (stopping) return 'stopping';
      if (!manual && !inWindow()) return 'time';
      return budgetLeft(estimate);
    };

    /** 查一次、寫進去；回傳查到幾根（查失敗是 undefined）。stockDays 是這個請求涵蓋的有成交的天數（量流量用）。 */
    const pull = async (instrument: InstrumentId, start: TradingDay, end: TradingDay, stockDays: number, expectData: boolean): Promise<{ bars: number } | { failed: string; stop: boolean }> => {
      if (sampleFrom === undefined) sampleFrom = await readUsed();
      const outcome = await scheduler.request<Bar[]>({
        kind: 'history.bar', key: start === end ? `history.bar|${instrument}|${start}` : `minute.backfill|${instrument}|${start}|${end}`,
        estimateBytes: dayBytes(cost) * Math.max(1, stockDays), expectData,
        isEmpty: (v) => v.length === 0,
        run: () => options.historyBars({ instrument, interval: '1m', start, end }),
      });
      // 停掉了、預算不夠：這一輪不再查。其他的失敗（逾時、來源回錯）跳過這一檔。
      if (!outcome.ok) return { failed: outcome.code ?? outcome.reason, stop: outcome.reason === 'halted' || outcome.reason === 'budget' };
      sampleDays += stockDays;
      if (++sinceSample >= (cost.stockDays > 0 ? COST_SAMPLE_EVERY : COST_FIRST_SAMPLE)) {
        const used = await readUsed();
        // 來源的用量可能晚更新：差是 0 的不算（不然估計值變成最小，送太快）。
        if (used !== undefined && sampleFrom !== undefined && used > sampleFrom && sampleDays > 0) {
          cost.bytes += used - sampleFrom;
          cost.stockDays += sampleDays;
          await host.storage.setSetting(COST_SETTING, JSON.stringify(cost));
        }
        sinceSample = 0;
        sampleDays = 0;
        sampleFrom = used;
      }
      const bars = outcome.value.filter((b) => b.instrument === instrument && b.interval === '1m' && b.tradingDay >= start && b.tradingDay <= end);
      if (bars.length) {
        await host.storage.importMinuteBars(bars);
        for (const b of bars) months.add(b.tradingDay.slice(0, 7));
      }
      return { bars: bars.length };
    };

    /** 照今天的成交量從大到小（沒有快照的排後面）。 */
    const ranked = () => host.core.instrumentList()
      .map((i) => ({ i, volume: host.core.snapshots.get(i.instrument)?.volume ?? 0 }))
      .sort((a, b) => b.volume - a.volume || (a.i.instrument < b.i.instrument ? -1 : 1));

    try {
      // 當天的（3.4）：收盤那一份快照裡有成交的每一檔。
      const day = host.core.tradingDay;
      if (day && now() >= localToMicros('TWSE', day, Math.floor(MINUTE_START / 60), MINUTE_START % 60)) {
        report.today.day = day;
        for (const { i } of ranked()) {
          const snap = host.core.snapshots.get(i.instrument);
          if (!snap || snap.tradingDay !== day || snap.volume <= 0) continue;
          const venue = parseInstrumentId(i.instrument).venue;
          const from = localToMicros(venue, day);
          const cov = await host.storage.minuteCoverage(i.instrument, from, localToMicros(venue, addDays(day, 1)));
          if (dayComplete(cov.minute.find((m) => m.day === day), venue, day)) { report.today.skipped++; continue; }
          const why = stopWhy(dayBytes(cost));
          if (why) { report.stopped = why; return; }
          report.today.requested++;
          const r = await pull(i.instrument, day, day, 1, true);
          if ('failed' in r) { report.today.failed++; if (r.stop) { report.stopped = r.failed; return; } continue; }
          report.today.written += r.bars;
        }
      }

      // 往前回補（3.5）。
      const base = day ?? localParts(now(), 'TWSE').day;
      const state = await readJson<BackfillState>(BACKFILL_SETTING, { windowsDone: 0 });
      const yesterday = addDays(base, -1);
      const recent: { start: TradingDay; end: TradingDay }[] = [];
      let w = windowOf(yesterday);
      for (let n = 0; n < RECENT_WINDOWS; n++) { recent.push({ start: w.start, end: w.end < yesterday ? w.end : yesterday }); w = previousWindow(w.start); }
      if (!state.cursor || state.cursor >= recent.at(-1)!.start) {
        state.cursor = w.start;
        await host.storage.setSetting(BACKFILL_SETTING, JSON.stringify(state));
      }

      /**
       * 做一段；回傳 'done'（做完）、'earliest'（到了來源最早的日子）、'noDaily'（這一段沒有任何官方日 K：交易所的歷史還沒補到這裡，
       * 或已經早於它的起點，停在這裡、下一輪再看）或停下的原因。
       */
      const doWindow = async (win: { start: TradingDay; end: TradingDay }): Promise<string> => {
        let streak = 0;
        let anyTraded = false;
        for (const { i } of ranked()) {
          const venue = parseInstrumentId(i.instrument).venue;
          const cov = await host.storage.minuteCoverage(i.instrument, localToMicros(venue, win.start), localToMicros(venue, addDays(win.end, 1)));
          const traded = cov.daily.filter((d) => d.official && d.volume > 0).map((d) => d.day);
          if (traded.length) anyTraded = true;
          const byDay = new Map(cov.minute.map((m) => [m.day, m]));
          const missing = traded.filter((d) => !dayComplete(byDay.get(d), venue, d));
          if (!missing.length) continue;
          const first = missing[0]!;
          const lastDay = missing.at(-1)!;
          const stockDays = traded.filter((d) => d >= first && d <= lastDay).length;
          const why = stopWhy(dayBytes(cost) * stockDays);
          if (why) return why;
          report.backfill.requested++;
          const r = await pull(i.instrument, first, lastDay, stockDays, false);
          if ('failed' in r) {
            report.backfill.failed++;
            if (r.stop) return r.failed;
            continue;
          }
          if (r.bars > 0) { streak = 0; report.backfill.written += r.bars; continue; }
          report.backfill.empty++;
          if (++streak < EMPTY_STREAK) continue;
          // 連續好幾檔都是空的：再查一次最近一個交易日成交量最大的那一檔，有資料就是到了來源最早的日子；沒有就是來源或額度的問題。
          const top = ranked()[0]?.i.instrument;
          if (!top || !day) return 'emptyStreak';
          const control = await pull(top, day, day, 1, false);
          if ('failed' in control || control.bars === 0) return 'sourceEmpty';
          return 'earliest';
        }
        return anyTraded ? 'done' : 'noDaily';
      };

      for (const win of recent) {
        report.backfill.windows++;
        const r = await doWindow(win);
        if (r === 'earliest') break;
        if (r !== 'done' && r !== 'noDaily') { report.stopped = r; return; }
      }
      while (!state.earliest) {
        const win = windowOf(state.cursor);
        report.backfill.windows++;
        const r = await doWindow(win);
        if (r === 'earliest') {
          state.earliest = addDays(win.end, 1);
          host.log.info('minute.earliest', { earliest: state.earliest });
          await host.storage.setSetting(BACKFILL_SETTING, JSON.stringify(state));
          break;
        }
        if (r !== 'done') { report.stopped = r; return; }
        state.windowsDone++;
        state.cursor = previousWindow(win.start).start;
        await host.storage.setSetting(BACKFILL_SETTING, JSON.stringify(state));
      }
      report.stopped = 'finished';
    } finally {
      report.endedAt = now();
      if (months.size) await markMinuteDirty(host.storage, [...months]);
      host.log.info('minute.round', { stopped: report.stopped, today: report.today.requested, backfill: report.backfill.requested, empty: report.backfill.empty });
    }
  };

  const start = (manual: boolean): string => {
    if (running) return 'busy';
    if (stopping) return 'stopping';
    running = true;
    current = round(manual).catch((error: unknown) => {
      if (last) last.stopped = `error:${error instanceof Error ? error.name : 'unknown'}`;
      host.log.warn('minute.failed', { kind: error instanceof Error ? error.name : 'unknown' });
    }).finally(() => { running = false; });
    return 'started';
  };

  /** 有事做才開始：一輪結束的原因是時間到、伺服器要關以外的（預算用完、做完）就等下一個晚上。 */
  let doneFor: string | undefined;
  const tick = () => {
    if (running || stopping || !inWindow() || options.exportBusy?.()) return;
    // 同一個「晚上」（14:30 起算）一輪停在預算或做完之後就不再開。
    const night = localParts(now() - MINUTE_START * 60_000_000, 'TWSE').day;
    if (doneFor === night) return;
    start(false);
    void current?.then(() => { if (last?.stopped && last.stopped !== 'stopping' && last.stopped !== 'time') doneFor = night; });
  };
  if (options.autoStart !== false) timer = (options.setTimer ?? ((fn, ms) => setInterval(fn, ms)))(tick, options.checkEveryMs ?? 10 * 60_000);

  return {
    busy: () => running,
    commands: {
      'minute-run': async () => ({ result: options.exportBusy?.() ? 'exportBusy' : start(true) }),
      'minute-status': async () => {
        const cost = await loadCost();
        const s = host.core.scheduler.status();
        return {
          running, last: last ?? null,
          cost: { bytesPerStockDay: cost.stockDays ? Math.round(cost.bytes / cost.stockDays) : null, stockDays: cost.stockDays, estimate: dayBytes(cost) },
          backfill: await readJson<BackfillState>(BACKFILL_SETTING, { windowsDone: 0 }),
          scheduler: { historyToday: s.historyToday, historyAfterClose: s.historyAfterClose, usedBytes: s.usedBytes ?? null, ledgerBytes: s.ledgerBytes, budgetBytes: s.budgetBytes ?? null, limitBytes: s.limitBytes ?? null },
        };
      },
    },
  };
}
