// 指數的歷史 K（docs/tasks/market-index.md 第 3 段）：加權、櫃買沒有交易所的日 K，也不在全市場 1 分 K 的收集裡（那邊照交易所日 K 的量挑要補的天），
// 所以這裡另外向來源查指數的 1 分 K，合成每一天的日 K。
// - 台北時間 14:30 到隔天 07:30（和全市場 1 分 K 一樣：14:00 以前的歷史 K 一天只能查 54 次），每 10 分鐘看一次，同時只有一輪；
//   預設開著（index-history-auto off 關掉；正在跑的那一輪照樣跑完）。和全市場 1 分 K 的收集不同時跑（流量的量測與預算），
//   今晚還有事要做時先輪到這裡（wantsTurn），也不和 K 棒資料模組的匯出同時跑。
// - 一次查一檔、最多 30 天（永豐的上限）。先每一檔往後：上次查到有資料的那天之後到最近收完的那天（第一次是最近 30 天）；
//   再輪流往前（一檔一段），一路查到來源最早（查到一整段空的，再查一次已知有資料的那天確認來源好好的）。
//   往後的某一段回空就停在那裡（不跳過去：來源補上了下一輪從那裡再查），還沒有往後的資料就不往前。
// - 每一天的 1 分 K 合成那一天的日 K 寫進去：蓋掉核心收盤後寫的那一根（source core），不蓋交易所的（storage 的 barRank）。
//   1 分 K 只寫最近一年的（刪舊的是全市場 1 分 K 那一輪，minute-kbars 3.9），更早的只寫日 K；指數的 1 分 K 不進 K 棒資料模組的匯出（沒有官方日 K 可以對）。
// - 💡 一個晚上最多用 NIGHT_BYTES 估計的流量（一檔一年約 1,700 萬位元組；兩檔七年約兩、三個晚上），其餘留給全市場 1 分 K；排程的預算不夠也停。
// - 某一檔查失敗（斷線、來源回錯）這一輪先跳過它，其他檔照做；失敗與被排程擋下的請求不算進今晚的上限。
// 管理指令：index-history（進度）、index-history-auto on|off、index-history-reset（進度從頭來，例如來源暫時回空讓最早的那天判斷錯了；
// 全部重查一次約兩、三個晚上，今晚已經用到上限的等下一個晚上）。
import type { AdapterResult, Bar, HistoryBarRequest, InstrumentId, TradingDay } from '@istock/sdk';
import { addDays, localParts, localToMicros, parseInstrumentId } from '@istock/sdk';
import { AdminError } from '../admin/channel.ts';
import type { AdminCommand } from '../admin/channel.ts';
import type { CommandHost } from '../server.ts';
import { minuteKeepFrom } from './kbars-minute.ts';
import { DEFAULT_DAY_BYTES, MINUTE_START, MINUTE_STOP } from './minute.ts';

/** 一次最多查幾天（永豐的歷史 K 上限，adapters/sinopac 的 KBARS_MAX_DAYS）。 */
export const CHUNK_DAYS = 30;
/** 💡 一個晚上最多用的估計流量（位元組）。 */
export const NIGHT_BYTES = 100_000_000;
/** 進度跟著資料放 market.sqlite（刪掉行情就從頭重抓）。 */
const STATE_META = 'index.history';
/** 'off' 是關掉（預設開著）。 */
const AUTO_SETTING = 'index.history.auto';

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
  /** fn 回傳的 promise 在這次檢查看完（開始了一輪，或決定不跑）時完成，不等那一輪做完。 */
  setTimer?: (fn: () => Promise<void>, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** K 棒資料模組正在匯出、全市場 1 分 K 正在收：這時候不開始（流量的量測與預算不互相干擾）。 */
  otherBusy?: () => boolean;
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
 * 一天的 1 分 K 合成那一天的日 K：開＝第一根的開、收＝最後一根的收、高低取最高最低、量加總；成交金額有一根有就加總（沒有的當 0：
 * 轉接器遇到 0 不寫，收盤前試撮那幾分鐘可能是 0）。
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
    if (list.some((b) => b.turnover !== undefined)) bar.turnover = list.reduce((sum, b) => sum + (b.turnover ?? 0), 0);
    out.push(bar);
  }
  return out.sort((a, b) => (a.instrument === b.instrument ? a.start - b.start : a.instrument < b.instrument ? -1 : 1));
}

/** 估一個請求的流量：天數的五分之七算交易日（偏大不偏小），一天照全市場 1 分 K 還沒量過時的估計。 */
const estimateOf = (start: TradingDay, end: TradingDay) => {
  const span = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000 + 1;
  return DEFAULT_DAY_BYTES * Math.max(1, Math.ceil((span * 5) / 7));
};

/**
 * 一輪停下的原因裡，這幾種下一個 10 分鐘再試；其他的（做完、這個晚上的流量用完、排程的預算用完、來源回空）等下一個晚上。
 * noDay、noIndexes：核心還沒有交易日或商品清單裡還沒有指數（剛開機）。
 */
const RETRY_SOON = new Set(['stopping', 'time', 'sourceFailed', 'noDay', 'noIndexes']);

export interface IndexHistory {
  commands: Record<string, AdminCommand>;
  busy(): boolean;
  /**
   * 今晚還有事要做、該先輪到它：全市場 1 分 K 看到就讓一次（指數一輪有上限、幾分鐘就完；全市場的那一輪會用到預算的九成）。
   * 這個晚上做完了、或已經停在 10 分鐘後再試的原因一次（例如來源斷線），就不再搶先。
   */
  wantsTurn(): boolean;
}

export function indexHistory(host: CommandHost, options: IndexHistoryOptions): IndexHistory {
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
    const day = host.core.tradingDay;
    const list = indexes();
    try {
      if (!day) { report.stopped = 'noDay'; return; }
      if (!list.length) { report.stopped = 'noIndexes'; return; }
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
        // 只算查到的（失敗、被排程擋下的不佔今晚的上限；逾時的可能已經用了流量，排程自己的帳照樣記著）。
        spent.bytes += estimate;
        const bars = outcome.value.filter((b) => b.instrument === instrument && b.interval === '1m' && b.final && b.tradingDay >= start && b.tradingDay <= end);
        if (!bars.length) { report.empty++; return { days: [] }; }
        const recent = bars.filter((b) => b.tradingDay >= keepFrom);
        if (recent.length) report.minute += (await host.storage.importMinuteBars(recent, { replaceCore: true })).written;
        report.daily += (await host.storage.importDailyBars(dailyFromMinutes(bars))).written;
        return { days: [...new Set(bars.map((b) => b.tradingDay))].sort() };
      };
      const save = async (instrument: InstrumentId, progress: IndexHistoryProgress) => { state[instrument] = progress; await saveState(state); };
      /** 這一輪查失敗（斷線、逾時、來源回錯）的那幾檔：這一輪不再查它，其他檔照做；最後記成 sourceFailed，10 分鐘後再試。 */
      const failed = new Set<InstrumentId>();

      // 往後：每一檔先做（使用者最常看的是最近的），上次有資料的那天之後到最近收完的那天，一次最多 30 天。
      for (const instrument of list) {
        const progress = state[instrument] ?? {};
        // 還沒有往後的資料：從第一次定的起點查（不是每晚的最近 30 天，中間才不會漏）。
        let from = progress.through ? addDays(progress.through, 1) : (progress.cursor ?? addDays(newest, 1 - CHUNK_DAYS));
        progress.cursor ??= from;
        await save(instrument, progress);
        while (from <= newest) {
          const to = addDays(from, CHUNK_DAYS - 1) < newest ? addDays(from, CHUNK_DAYS - 1) : newest;
          const r = await pull(instrument, from, to, false);
          if ('stop' in r) {
            if (r.stop !== 'sourceFailed') { report.stopped = r.stop; return; }
            failed.add(instrument);
            break;
          }
          // 回空（來源還沒更新到那裡，或剛好都休市）：停在這裡，下一個晚上從這一段再查，不跳過去留下洞。
          if (!r.days.length) break;
          progress.through = r.days.at(-1)!;
          await save(instrument, progress);
          from = addDays(to, 1);
        }
      }

      // 往前：還沒到最早的那幾檔輪流，一檔一段；還沒有往後的資料（不知道來源好不好）的先不做。
      for (;;) {
        const active = list.filter((id) => state[id]?.through && !state[id]?.earliest && !failed.has(id));
        if (!active.length) break;
        for (const instrument of active) {
          const progress = state[instrument]!;
          const end = addDays(progress.cursor!, -1);
          const start = addDays(end, 1 - CHUNK_DAYS);
          const r = await pull(instrument, start, end, false);
          if ('stop' in r) {
            if (r.stop !== 'sourceFailed') { report.stopped = r.stop; return; }
            failed.add(instrument);
            continue;
          }
          if (r.days.length) progress.cursor = start;
          else {
            // 一整段（30 天）都沒有：先查一次已知有資料的那天，來源好好的才算到了最早（不然是流量用完之類回的空）。
            const control = await pull(instrument, progress.through!, progress.through!, true);
            // 已知有資料的那天也是空的：排程照「該有資料卻空」停掉今天的查詢（回 empty），這裡記成來源回空。
            if ('stop' in control) {
              if (control.stop === 'sourceFailed') { failed.add(instrument); continue; }
              report.stopped = control.stop === 'empty' ? 'sourceEmpty' : control.stop;
              return;
            }
            if (!control.days.length) { report.stopped = 'sourceEmpty'; return; }
            progress.earliest = progress.cursor!;
            host.log.info('index-history.earliest', { earliest: progress.earliest });
          }
          await save(instrument, progress);
        }
      }
      report.stopped = failed.size ? 'sourceFailed' : 'finished';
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
  /** 上一次讀到的設定是關著。 */
  let autoOff = false;
  /** 讓過一次的晚上：這一輪停在 10 分鐘後再試的原因時，下一次不再搶先（不一直擋住全市場 1 分 K）。 */
  let yieldedFor: string | undefined;
  const tick = async () => {
    if (running || stopping || !inWindow() || options.otherBusy?.()) return;
    autoOff = (await host.storage.getSetting(AUTO_SETTING).catch(() => undefined)) === 'off';
    if (autoOff) return;
    const night = nightOf(now());
    // 讀設定的那一下，別的可能剛開始：再看一次。
    if (doneFor === night || running || stopping || options.otherBusy?.() || start() !== 'started') return;
    void current?.then(() => {
      if (last?.stopped && !RETRY_SOON.has(last.stopped)) doneFor = night;
      // 來源斷線之類的：讓給全市場的（剛開機還沒有交易日或指數的不算，下一次照樣先輪到這裡）。
      else if (last?.stopped === 'sourceFailed') yieldedFor = night;
    });
  };
  // 先讀一次設定：關著的話，第一次檢查之前也不叫全市場的讓。
  void host.storage.getSetting(AUTO_SETTING).then((v) => { autoOff = v === 'off'; }, () => undefined);
  if (options.autoStart !== false) timer = (options.setTimer ?? ((fn, ms) => setInterval(fn, ms)))(tick, options.checkEveryMs ?? 10 * 60_000);

  return {
    busy: () => running,
    wantsTurn: () => {
      if (stopping || autoOff || !inWindow()) return false;
      const night = nightOf(now());
      return doneFor !== night && yieldedFor !== night;
    },
    commands: {
      'index-history': async () => ({
        running, auto: (await host.storage.getSetting(AUTO_SETTING)) !== 'off', last: last ?? null, progress: await loadState(), night: { bytes: spent.bytes, limit: NIGHT_BYTES },
      }),
      'index-history-auto': async (args) => {
        if (args.on !== true && args.on !== false) throw new AdminError('要給 on 或 off');
        await host.storage.setSetting(AUTO_SETTING, args.on ? undefined : 'off');
        autoOff = !args.on;
        return { result: args.on ? 'on' : 'off' };
      },
      'index-history-reset': async () => {
        if (running) throw new AdminError('正在跑一輪：等它停了再重設');
        await host.storage.setMarketMeta(STATE_META, undefined);
        doneFor = undefined;
        yieldedFor = undefined;
        return { result: 'ok' };
      },
    },
  };
}
