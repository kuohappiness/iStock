// 指數的歷史 K（docs/tasks/market-index.md 第 3 段）：加權、櫃買沒有交易所的日 K，也不在全市場 1 分 K 的收集裡（那邊照交易所日 K 的量挑要補的天），
// 所以這裡另外向來源查指數的 1 分 K，合成每一天的日 K。
// - 台北時間 14:30 到隔天 07:30（和全市場 1 分 K 一樣：14:00 以前的歷史 K 一天只能查 54 次），每 10 分鐘看一次，同時只有一輪；不用另外打開。
// - 一次查一檔、最多 30 天（永豐的上限）。往後：上次查到有資料的那天之後到最近收完的那天（第一次是最近 30 天）；
//   往前：一路查到來源最早的那天（查到空的，再查一次已知有資料的那天確認來源好好的，就是到了最早）。
// - 每一天的 1 分 K 合成那一天的日 K 寫進去：比伺服器自己合成的優先、比交易所的不優先（storage 的 barRank）。
//   1 分 K 只留最近一年（和全市場 1 分 K 一樣，minute-kbars 3.9），更早的只寫日 K。
// - 💡 一個晚上最多用 NIGHT_BYTES 估計的流量（一檔一年約 1,700 萬位元組；兩檔七年約兩、三個晚上），其餘留給全市場 1 分 K；排程的預算不夠也停。
// 管理指令：index-history（進度）。
import type { AdapterResult, Bar, HistoryBarRequest, InstrumentId, TradingDay } from '@istock/sdk';
import { addDays, localParts, localToMicros, parseInstrumentId } from '@istock/sdk';
import type { AdminCommand } from '../admin/channel.ts';
import type { CommandHost } from '../server.ts';
import { minuteKeepFrom } from './kbars-minute.ts';
import { markMinuteDirty } from './minute-dirty.ts';
import { DEFAULT_DAY_BYTES, MINUTE_START, MINUTE_STOP } from './minute.ts';

/** 一次最多查幾天（永豐的歷史 K 上限，adapters/sinopac 的 KBARS_MAX_DAYS）。 */
export const CHUNK_DAYS = 30;
/** 💡 一個晚上最多用的估計流量（位元組）。 */
export const NIGHT_BYTES = 100_000_000;
/** 進度跟著資料放 market.sqlite（刪掉行情就從頭重抓）。 */
const STATE_META = 'index.history';

export interface IndexHistoryProgress {
  /** 往後查到有資料的最後一天。 */
  through?: TradingDay;
  /** 往前做到的那一天（這一天和以後的都查過）。 */
  cursor?: TradingDay;
  /** 來源最早有資料的那一天（查到這裡就不再往前）。 */
  earliest?: TradingDay;
}

export interface IndexHistoryOptions {
  /** 向來源查歷史 1 分 K（不經過排程；排程由這裡做）。 */
  historyBars: (request: HistoryBarRequest) => Promise<AdapterResult<Bar[]>>;
  /** 系統時鐘，epoch 微秒。 */
  systemNow?: () => number;
  autoStart?: boolean;
  checkEveryMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** K 棒資料模組正在匯出：這時候不開始（寫過的 1 分 K 月份要重出，和全市場 1 分 K 一樣）。 */
  exportBusy?: () => boolean;
}

interface RoundReport {
  startedAt: number;
  endedAt?: number;
  stopped?: string;
  requested: number;
  empty: number;
  failed: number;
  /** 寫進去的日 K 根數。 */
  daily: number;
  minute: number;
}

/**
 * 一天的 1 分 K 合成那一天的日 K：開＝第一根的開、收＝最後一根的收、高低取最高最低、量加總；每一根都有成交金額才加總成交金額。
 * 只用收完的 1 分 K；時間照 start 排。沒有 1 分 K 的天不出。
 */
export function dailyFromMinutes(bars: readonly Bar[]): Bar[] {
  const byKey = new Map<string, Bar[]>();
  for (const b of bars) {
    if (b.interval !== '1m' || !b.final) continue;
    const key = `${b.instrument}\u0000${b.tradingDay}`;
    let list = byKey.get(key);
    if (!list) byKey.set(key, (list = []));
    list.push(b);
  }
  const out: Bar[] = [];
  for (const list of byKey.values()) {
    list.sort((a, b) => a.start - b.start);
    const first = list[0]!;
    const last = list.at(-1)!;
    const bar: Bar = {
      type: 'bar', v: 0, instrument: first.instrument, source: first.source, interval: '1d',
      start: localToMicros(parseInstrumentId(first.instrument).venue, first.tradingDay), tradingDay: first.tradingDay, ts: last.ts,
      open: first.open, high: Math.max(...list.map((b) => b.high)), low: Math.min(...list.map((b) => b.low)), close: last.close,
      volume: list.reduce((sum, b) => sum + b.volume, 0), final: true,
    };
    if (list.every((b) => b.turnover !== undefined)) bar.turnover = list.reduce((sum, b) => sum + b.turnover!, 0);
    out.push(bar);
  }
  return out.sort((a, b) => (a.instrument === b.instrument ? a.start - b.start : a.instrument < b.instrument ? -1 : 1));
}

/** 估一個請求的流量：天數的五分之七算交易日（偏大不偏小），一天照全市場 1 分 K 還沒量過時的估計。 */
const estimateOf = (start: TradingDay, end: TradingDay) => {
  const span = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000 + 1;
  return DEFAULT_DAY_BYTES * Math.max(1, Math.ceil((span * 5) / 7));
};

/** 一輪停下的原因裡，這幾種下一個 10 分鐘再試；其他的（做完、流量用完、來源回空）等下一個晚上。 */
const RETRY_SOON = new Set(['stopping', 'time', 'sourceFailed']);

export function indexHistory(host: CommandHost, options: IndexHistoryOptions): { commands: Record<string, AdminCommand>; busy(): boolean } {
  const now = options.systemNow ?? (() => Date.now() * 1000);
  let running = false;
  let stopping = false;
  let current: Promise<void> | undefined;
  let timer: unknown;
  let last: RoundReport | undefined;
  /** 這個晚上估計用掉的流量（換晚上歸零）。 */
  let spent = { night: '', bytes: 0 };
  host.onStop(async () => {
    stopping = true;
    if (timer !== undefined) (options.clearTimer ?? ((t) => clearInterval(t as ReturnType<typeof setInterval>)))(timer);
    await current;
  });

  const minuteOf = (micros: number) => Math.floor(localParts(micros, 'TWSE').microsOfDay / 60_000_000);
  const inWindow = () => { const m = minuteOf(now()); return m >= MINUTE_START || m < MINUTE_STOP; };
  const nightOf = (micros: number) => localParts(micros - MINUTE_START * 60_000_000, 'TWSE').day;
  const settled = (day: TradingDay) => now() >= localToMicros('TWSE', day, Math.floor(MINUTE_START / 60), MINUTE_START % 60);

  const loadState = async (): Promise<Record<string, IndexHistoryProgress>> => {
    try {
      const value = JSON.parse((await host.storage.getMarketMeta(STATE_META)) ?? '{}') as unknown;
      return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, IndexHistoryProgress> : {};
    } catch { return {}; }
  };
  const saveState = (state: Record<string, IndexHistoryProgress>) => host.storage.setMarketMeta(STATE_META, JSON.stringify(state));
  const indexes = () => host.core.instrumentList().filter((i) => i.kind === 'index').map((i) => i.instrument).sort();

  const round = async (): Promise<void> => {
    const report: RoundReport = { startedAt: now(), requested: 0, empty: 0, failed: 0, daily: 0, minute: 0 };
    last = report;
    const night = nightOf(now());
    if (spent.night !== night) spent = { night, bytes: 0 };
    const day = host.core.tradingDay ?? localParts(now(), 'TWSE').day;
    // 最近收完的那一天：今天 14:30 以後算今天，不然算昨天。
    const newest = settled(day) ? day : addDays(day, -1);
    const keepFrom = minuteKeepFrom(day);
    const state = await loadState();

    const stopWhy = (estimate: number): string | undefined => {
      if (stopping) return 'stopping';
      if (!inWindow()) return 'time';
      if (spent.bytes + estimate > NIGHT_BYTES) return 'night';
      return undefined;
    };

    /** 查一段、寫進去；回傳那一段有資料的天，或停下的原因。 */
    const pull = async (instrument: InstrumentId, start: TradingDay, end: TradingDay, expectData: boolean): Promise<{ days: TradingDay[] } | { stop: string }> => {
      const estimate = estimateOf(start, end);
      const why = stopWhy(estimate);
      if (why) return { stop: why };
      spent.bytes += estimate;
      report.requested++;
      const outcome = await host.core.scheduler.request<Bar[]>({
        kind: 'history.bar', key: `index.history|${instrument}|${start}|${end}`, estimateBytes: estimate, expectData,
        isEmpty: (v) => v.length === 0,
        run: () => options.historyBars({ instrument, interval: '1m', start, end }),
      });
      if (!outcome.ok) {
        report.failed++;
        return { stop: outcome.reason === 'halted' || outcome.reason === 'budget' ? (outcome.code ?? outcome.reason) : 'sourceFailed' };
      }
      const bars = outcome.value.filter((b) => b.instrument === instrument && b.interval === '1m' && b.final && b.tradingDay >= start && b.tradingDay <= end);
      if (!bars.length) { report.empty++; return { days: [] }; }
      const recent = bars.filter((b) => b.tradingDay >= keepFrom);
      if (recent.length) {
        // 寫之前先記「要重出」：寫到一半被強制結束，那個月照樣會重出。
        await markMinuteDirty(host.storage, [...new Set(recent.map((b) => b.tradingDay.slice(0, 7)))]);
        report.minute += (await host.storage.importMinuteBars(recent, { replaceCore: true })).written;
      }
      report.daily += (await host.storage.importDailyBars(dailyFromMinutes(bars))).written;
      return { days: [...new Set(bars.map((b) => b.tradingDay))].sort() };
    };

    try {
      for (const instrument of indexes()) {
        const progress = state[instrument] ?? {};
        // 往後：上次有資料的那天之後到最近收完的那天，一次最多 30 天。
        let from = progress.through ? addDays(progress.through, 1) : addDays(newest, 1 - CHUNK_DAYS);
        progress.cursor ??= from;
        while (from <= newest) {
          const to = addDays(from, CHUNK_DAYS - 1) < newest ? addDays(from, CHUNK_DAYS - 1) : newest;
          const r = await pull(instrument, from, to, false);
          if ('stop' in r) { report.stopped = r.stop; return; }
          // 只推進到有資料的那一天：最近一段回空（來源還沒更新、或是休市）下一輪再查。
          if (r.days.length) { progress.through = r.days.at(-1)!; state[instrument] = progress; await saveState(state); }
          from = addDays(to, 1);
        }
        state[instrument] = progress;
        await saveState(state);
        // 往前：一段一段查到來源最早的那天。
        while (!progress.earliest) {
          const end = addDays(progress.cursor!, -1);
          const start = addDays(end, 1 - CHUNK_DAYS);
          const r = await pull(instrument, start, end, false);
          if ('stop' in r) { report.stopped = r.stop; return; }
          if (!r.days.length) {
            // 一整段（30 天）都沒有：先查一次已知有資料的那天，來源好好的才算到了最早（不然是流量用完之類回的空）。
            if (!progress.through) { report.stopped = 'sourceEmpty'; return; }
            const control = await pull(instrument, progress.through, progress.through, true);
            if ('stop' in control) { report.stopped = control.stop; return; }
            if (!control.days.length) { report.stopped = 'sourceEmpty'; return; }
            progress.earliest = progress.cursor!;
            host.log.info('index-history.earliest', { earliest: progress.earliest });
          } else progress.cursor = start;
          state[instrument] = progress;
          await saveState(state);
        }
      }
      report.stopped = 'finished';
    } finally {
      report.endedAt = now();
      host.log.info('index-history.round', { stopped: report.stopped, requested: report.requested, empty: report.empty, failed: report.failed, daily: report.daily, minute: report.minute });
    }
  };

  const start = (): string => {
    if (running) return 'busy';
    if (stopping) return 'stopping';
    running = true;
    current = round().catch((error: unknown) => {
      if (last) last.stopped = `error:${error instanceof Error ? error.name : 'unknown'}`;
      host.log.warn('index-history.failed', { kind: error instanceof Error ? error.name : 'unknown' });
    }).finally(() => { running = false; });
    return 'started';
  };

  /** 有事做才開始：一輪做完、流量用完、來源回空之後，等下一個晚上（14:30 起算）。 */
  let doneFor: string | undefined;
  const tick = () => {
    if (running || stopping || !inWindow() || options.exportBusy?.()) return;
    const night = nightOf(now());
    if (doneFor === night || start() !== 'started') return;
    void current?.then(() => { if (last?.stopped && !RETRY_SOON.has(last.stopped)) doneFor = night; });
  };
  if (options.autoStart !== false) timer = (options.setTimer ?? ((fn, ms) => setInterval(fn, ms)))(tick, options.checkEveryMs ?? 10 * 60_000);

  return {
    busy: () => running,
    commands: {
      'index-history': async () => ({ running, last: last ?? null, progress: await loadState(), night: { bytes: spent.bytes, limit: NIGHT_BYTES } }),
    },
  };
}
