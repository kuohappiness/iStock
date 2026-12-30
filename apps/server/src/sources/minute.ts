// 全市場 1 分 K（docs/tasks/minute-kbars.md）：收盤後用來源的歷史 1 分 K 把當天全市場的存下來，再用剩下的額度往前回補。
// - 💡 台北時間 14:30 到隔天 07:30，每 10 分鐘看一次；同時只有一輪。先做當天的（3.4），再往前（3.5）。自動收集要用 minute-auto on 打開。
// - 每一個請求都經過核心的查詢排程（收盤後不算一天 54 次，只受短時間窗與每日流量兩成：3.1）；這裡另外只用到預算的九成（3.2）。
// - 已經有的不重查：資料庫裡那一天有來源的 1 分 K、沒有伺服器自己合成的，就算有了（寫進去時那一天合成的先刪掉）。
// - 回補一次查「一檔 × 半個月」，從昨天往前；最近幾段每一輪都再看一次（伺服器關著的那幾天），有幾檔查失敗的段之後再看。
// - 回空的不直接相信：連續幾個空的就查一次成交量最大的那一檔確認來源好好的（3.6），不然停下。
// - 每 20 個請求讀一次來源的用量，算出每檔每天真正的流量，之後拿來估（3.2、3.6）；讀不到用量就停。
// - 只留最近一年（3.9）：更早的刪掉，往前回補也只補到那裡。
// - 寫過的月份記進「要重出」的清單，K 棒資料模組的匯出照它重出 1 分 K 的檔（3.7）。
// 管理指令：minute-status、minute-run [最多幾個請求]（14:30 到隔天 07:30 才能跑）、minute-auto on|off、minute-reset（回補的進度從頭來）。
import type { AdapterResult, Bar, HistoryBarRequest, InstrumentId, SourceUsage, TradingDay } from '@istock/sdk';
import { addDays, localParts, localToMicros, parseInstrumentId } from '@istock/sdk';
import { AdminError } from '../admin/channel.ts';
import type { AdminCommand } from '../admin/channel.ts';
import type { CommandHost } from '../server.ts';
import { minuteKeepFrom } from './kbars-minute.ts';
import { markMinuteDirty } from './minute-dirty.ts';
import { isTw } from './tw.ts';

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
/** 💡 一段裡照成交量排前面的幾檔都查到空的（這一段還沒有任何一檔有資料），就看是不是到了來源最早的日子。 */
const EMPTY_STREAK = 20;
/** 💡 當天的那一輪連續幾檔「快照有量、查到空的」就查一次對照（冷門的商品可能真的沒有，不因為一檔就停）。 */
const TODAY_EMPTY_STREAK = 5;
/** 💡 連續幾個請求失敗（斷線、逾時）就停這一輪，下一個 10 分鐘再試（不把預算記光）。 */
const FAIL_STREAK = 5;
/** 💡 有失敗的段最多再看幾輪。 */
const RETRY_TRIES = 3;
/** 💡 當天的一個晚上做幾輪還沒做完（來源一直斷線）就不再擋住美股最近的一天；自己照樣再試。 */
const TODAY_TRIES = 3;
/** 💡 每一輪至少再看最近幾段。 */
const RECENT_WINDOWS = 2;

/** 回補的進度跟著資料放 market.sqlite（D-005 第 1、5 點：刪掉行情就從頭重抓）。 */
const BACKFILL_META = 'minute.backfill';
/** 上一次刪舊的 1 分 K 刪到哪一天以前（3.9；換月才再刪一次）。 */
const PRUNE_META = 'minute.prunedBefore';
/** 今晚已經做完（或預算用完）的那個晚上：伺服器晚上重開也不再來一輪。 */
const NIGHT_META = 'minute.night';
const COST_SETTING = 'minute.cost';
/** 自動收集開著（minute-auto on）。第一次在使用者的電腦上手動跑過、看過數字再打開（docs/tasks/minute-kbars.md M3）。 */
const AUTO_SETTING = 'minute.auto';

export interface BackfillState {
  /** 下一段要做的那一段的第一天（往前做）。 */
  cursor?: TradingDay;
  /** 來源最早有到哪一天（那一段的下一段的第一天）；有了就不再往前（minute-reset 清掉）。 */
  earliest?: TradingDay;
  windowsDone: number;
  /** 上一次「最近那幾段」整個看完時的昨天：下一輪從昨天那一段往前看到這一天那一段（伺服器關了很久也不漏）。 */
  recentThrough?: TradingDay;
  /** 做過、但有幾檔查失敗的段：之後每一輪再看一次，沒有失敗了才拿掉；再看了 💡 3 輪還有失敗的放掉（一直回錯的那一檔不卡住回補）。 */
  retry?: { start: TradingDay; tries: number; night?: TradingDay }[];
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

/**
 * 這一天這一檔的 1 分 K 已經有了：有來源的、沒有伺服器自己合成的。收集寫進去的是來源整天的結果（那幾天合成的會先刪掉），
 * 所以不看最後一根的時間（冷門的最後一筆成交可能很早）。
 */
export function dayComplete(row: { core: number; history: number } | undefined): boolean {
  return !!row && row.core === 0 && row.history > 0;
}

export interface MinuteOptions {
  /** 向來源查歷史 1 分 K（不經過排程；排程由這裡做）。 */
  historyBars: (request: HistoryBarRequest) => Promise<AdapterResult<Bar[]>>;
  usage: () => Promise<AdapterResult<SourceUsage>>;
  /** 系統時鐘，epoch 微秒。 */
  systemNow?: () => number;
  autoStart?: boolean;
  checkEveryMs?: number;
  /** fn 回傳的 promise 在這次檢查看完（開始了一輪，或決定不跑）時完成，不等那一輪做完。 */
  setTimer?: (fn: () => Promise<void>, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** K 棒資料模組正在匯出：這時候不開始（兩邊不同時跑，要重出的月份才不會漏）。 */
  exportBusy?: () => boolean;
  /** 指數的歷史 K 正在收（index-history.ts）：這時候不開始（流量的量測只算自己查的、預算不互搶）。 */
  indexBusy?: () => boolean;
  /** 指數的歷史 K 今晚該先輪到它：自動的那一次讓它（手動的 minute-run 不讓）。 */
  indexFirst?: () => boolean;
  /** 當天的做完、往前補之前，還有別的該先做（美股最近的一天、指數與台指期往前補的）：自動的那一次停下來等（手動的不等）。 */
  holdOlder?: () => boolean;
}

interface RoundReport {
  startedAt: number;
  endedAt?: number;
  stopped?: string;
  today: { day?: TradingDay; requested: number; written: number; skipped: number; empty: number; failed: number };
  backfill: { windows: number; requested: number; written: number; empty: number; failed: number };
  /** 為了確認來源還好好的，查了幾次成交量最大的那一檔。 */
  controls: number;
}

export interface MinuteCollector {
  commands: Record<string, AdminCommand>;
  /** 正在跑一輪。 */
  busy(): boolean;
  /** 自動收集開著、今晚（14:30 起算）還沒做完：排在它後面的（美股的歷史，us-history.ts）等它，預算先給台股用。 */
  waiting(): boolean;
  /** 自動收集開著、今晚當天的還沒做完：補舊的都等它（整晚做不完就整晚不補舊的，流量留給它）。 */
  todayPending(): boolean;
  /** 同上，但試過 TODAY_TRIES 輪就不算：美股最近的一天等它，只用一小份流量，不必等一整晚。 */
  todayTurn(): boolean;
  /** 開始過幾輪（history-jobs.ts 照這個排誰先）。 */
  begun(): number;
}

/**
 * 一輪停下的原因裡，這幾種下一個 10 分鐘再試；其他的（預算用完、做完、來源回空、沒有官方日 K）等下一個晚上。
 * - stopping、time：伺服器要關、過了 07:30。
 * - sourceFailed：連續幾個請求失敗（斷線、逾時）。
 * - noUsage：讀不到來源的用量（3.2：讀不到就停）。
 * - turn：當天的做完了，往前補的等別的先做（holdOlder）。
 * 對照驗不了（noControl：那一天沒有有成交的快照，例如平日的休市日）等下一個晚上。
 */
const RETRY_SOON = new Set(['stopping', 'time', 'sourceFailed', 'noUsage', 'turn']);

export function minuteCollector(host: CommandHost, options: MinuteOptions): MinuteCollector {
  const now = options.systemNow ?? (() => Date.now() * 1000);
  let running = false;
  let stopping = false;
  let current: Promise<void> | undefined;
  let timer: unknown;
  let last: RoundReport | undefined;
  /** 當天的做完了的晚上，與今晚沒做完的有幾輪。 */
  let todayFor: string | undefined;
  let todayTries = { night: '', count: 0 };
  /** 今晚當天的查了回空的那幾檔。 */
  let todayEmpty = { night: '', ids: new Set<InstrumentId>() };
  let begun = 0;
  host.onStop(async () => {
    stopping = true;
    if (timer !== undefined) (options.clearTimer ?? ((t) => clearInterval(t as ReturnType<typeof setInterval>)))(timer);
    await current;
  });

  const parse = <T>(text: string | undefined, fallback: T): T => {
    try { return { ...fallback, ...(JSON.parse(text ?? '{}') as T) }; } catch { return fallback; }
  };
  const loadCost = async () => parse<CostState>(await host.storage.getSetting(COST_SETTING), { bytes: 0, stockDays: 0 });
  const loadBackfill = async () => parse<BackfillState>(await host.storage.getMarketMeta(BACKFILL_META), { windowsDone: 0 });
  const saveBackfill = (state: BackfillState) => host.storage.setMarketMeta(BACKFILL_META, JSON.stringify(state));
  const dayBytes = (cost: CostState) => (cost.stockDays > 0 ? Math.max(1_000, Math.ceil((cost.bytes / cost.stockDays) * ESTIMATE_MARGIN)) : DEFAULT_DAY_BYTES);

  /** 現在可以跑：收盤後到隔天早上（14:00 以前的歷史 K 一天只能查 54 次，盤中不跑：3.1）。 */
  const inWindow = () => { const m = taipeiMinute(now()); return m >= MINUTE_START || m < MINUTE_STOP; };
  /** 哪一個晚上（14:30 起算的那一天）。 */
  const nightOf = (micros: number) => localParts(micros - MINUTE_START * 60_000_000, 'TWSE').day;
  /** 那一天的資料收完了（當地 14:30 以後）。 */
  const settled = (day: TradingDay) => now() >= localToMicros('TWSE', day, Math.floor(MINUTE_START / 60), MINUTE_START % 60);

  const round = async (max: number | undefined, manual: boolean): Promise<void> => {
    const scheduler = host.core.scheduler;
    const report: RoundReport = {
      startedAt: now(), today: { requested: 0, written: 0, skipped: 0, empty: 0, failed: 0 }, backfill: { windows: 0, requested: 0, written: 0, empty: 0, failed: 0 }, controls: 0,
    };
    last = report;
    const cost = await loadCost();
    const months = new Set<string>();
    const day = host.core.tradingDay;
    // 只留最近一年（3.9）：更早的 1 分 K 刪掉，往前回補也只補到這裡。不用來源的額度；換月才真的刪。
    const keepFrom = minuteKeepFrom(day ?? localParts(now(), 'TWSE').day);
    if ((await host.storage.getMarketMeta(PRUNE_META)) !== keepFrom) {
      // 刪失敗不擋這一輪收集；記號不寫，下一輪再刪。
      try {
        const removed = await host.storage.pruneMinuteBars(keepFrom);
        await host.storage.setMarketMeta(PRUNE_META, keepFrom);
        host.log.info('minute.pruned', { before: keepFrom, removed });
      } catch (error) {
        host.log.warn('minute.prune-failed', { before: keepFrom, kind: error instanceof Error ? error.name : 'unknown' });
      }
    }
    let sent = 0;
    let sinceSample = 0;
    let sampleDays = 0;
    let usageBroken = false;
    let failStreak = 0;
    /** 連續幾個「該有資料卻是空的」（還沒確認來源好好的）。 */
    let emptyRun = 0;
    const readUsed = async () => { const u = await options.usage().catch(() => undefined); return u?.ok ? u.value.bytes : undefined; };

    /** 預算還夠不夠再送一個這麼大的。 */
    const budgetLeft = (estimate: number) => {
      const s = scheduler.status();
      if (s.halted) return 'halted';
      if (s.budgetBytes === undefined) return 'noBudget';
      return scheduler.bytesLeft(estimate, BUDGET_SHARE) ? undefined : 'budget';
    };
    /** 不用查來源就知道要停的（每一檔都看，沒東西要查時也不空轉）。 */
    const quickStop = (): string | undefined => (stopping ? 'stopping' : !inWindow() ? 'time' : undefined);
    const stopWhy = (estimate: number): string | undefined => {
      const q = quickStop();
      if (q) return q;
      if (max !== undefined && sent >= max) return 'max';
      if (usageBroken) return 'noUsage';
      return budgetLeft(estimate);
    };

    let sampleFrom = await readUsed();
    if (sampleFrom === undefined) { report.stopped = 'noUsage'; report.endedAt = now(); return; }

    /**
     * 查一次、寫進去；回傳查到幾根。stockDays 是這個請求涵蓋的有成交的天數（估流量用）。
     * 失敗的回傳原因與要不要停這一輪（停掉了、預算不夠、連續失敗好幾次）。
     */
    const pull = async (instrument: InstrumentId, start: TradingDay, end: TradingDay, stockDays: number, expectData: boolean): Promise<{ bars: number } | { failed: string; stop: boolean }> => {
      sent++;
      const outcome = await scheduler.request<Bar[]>({
        kind: 'history.bar', key: start === end ? `history.bar|${instrument}|${start}` : `minute.backfill|${instrument}|${start}|${end}`,
        estimateBytes: dayBytes(cost) * Math.max(1, stockDays), expectData,
        isEmpty: (v) => v.length === 0,
        run: () => options.historyBars({ instrument, interval: '1m', start, end }),
      });
      if (!outcome.ok) {
        if (outcome.reason === 'halted' || outcome.reason === 'budget') return { failed: outcome.code ?? outcome.reason, stop: true };
        // 其他的失敗（逾時、來源回錯）跳過這一檔；連續好幾個就是來源出了問題，停這一輪。
        return ++failStreak >= FAIL_STREAK ? { failed: 'sourceFailed', stop: true } : { failed: outcome.code ?? outcome.reason, stop: false };
      }
      failStreak = 0;
      const bars = outcome.value.filter((b) => b.instrument === instrument && b.interval === '1m' && b.tradingDay >= start && b.tradingDay <= end);
      // 只算真的回來的天數（回空的請求很小，算進分母會把估計值拉低：3.2「偏大不偏小」）。
      sampleDays += new Set(bars.map((b) => b.tradingDay)).size;
      if (++sinceSample >= (cost.stockDays > 0 ? COST_SAMPLE_EVERY : COST_FIRST_SAMPLE)) {
        const used = await readUsed();
        if (used === undefined) usageBroken = true;
        // 來源的用量可能晚更新：差是 0 的不算（不然估計值變成最小，送太快）。
        else if (sampleFrom !== undefined && used > sampleFrom && sampleDays > 0) {
          cost.bytes += used - sampleFrom;
          cost.stockDays += sampleDays;
          await host.storage.setSetting(COST_SETTING, JSON.stringify(cost));
        }
        sinceSample = 0;
        sampleDays = 0;
        sampleFrom = used;
      }
      if (bars.length) {
        // 寫之前先記「要重出」：寫到一半被強制結束，那個月照樣會重出。
        const fresh = [...new Set(bars.map((b) => b.tradingDay.slice(0, 7)))].filter((m) => !months.has(m));
        if (fresh.length) { for (const m of fresh) months.add(m); await markMinuteDirty(host.storage, fresh); }
        await host.storage.importMinuteBars(bars, { replaceCore: true });
      }
      return { bars: bars.length };
    };

    /** 台股照今天的成交量從大到小（沒有快照的排後面）。指數另外收（index-history.ts：沒有交易所的日 K，這裡挑不出要補的天）。 */
    const ranked = () => host.core.instrumentList().filter((i) => isTw(i.instrument) && i.kind !== 'index')
      .map((i) => ({ i, volume: host.core.snapshots.get(i.instrument)?.volume ?? 0 }))
      .sort((a, b) => b.volume - a.volume || (a.i.instrument < b.i.instrument ? -1 : 1));

    /**
     * 確認來源還好好的：查一次最近一個交易日成交量最大的那一檔（那一天收完了才查）。這一天一定有資料，回空就照排程的規則停掉當天的查詢。
     * 好好的回 undefined；不然回停下的原因：sourceEmpty（對照也是空的）、noControl（驗不了：還沒收完、沒有有成交的快照）、
     * 查失敗的原因（逾時、斷線：照失敗算）或預算、次數用完。
     */
    const control = async (): Promise<string | undefined> => {
      if (!day || !settled(day)) return 'noControl';
      const top = ranked().find(({ i }) => { const s = host.core.snapshots.get(i.instrument); return !!s && s.tradingDay === day && s.volume > 0; })?.i.instrument;
      if (!top) return 'noControl';
      const why = stopWhy(dayBytes(cost));
      if (why) return why;
      report.controls++;
      const r = await pull(top, day, day, 1, true);
      if ('failed' in r) return r.stop ? (r.failed === 'empty' ? 'sourceEmpty' : r.failed) : 'sourceFailed';
      if (r.bars === 0) return 'sourceEmpty';
      emptyRun = 0;
      return undefined;
    };
    /** 該有資料卻是空的：連續 limit 個就查一次對照；對照有資料就接著做，沒有就回傳停下的原因。 */
    const afterEmpty = async (limit: number): Promise<string | undefined> => (++emptyRun < limit ? undefined : control());

    try {
      // 當天的（3.4）：收盤那一份快照裡有成交的每一檔。
      // 停下來讓別的先做、再輪到時從頭再看一次：上次查失敗的、晚到的都收得到；今晚回空過的不再問。
      if (day && settled(day)) {
        const tonight = nightOf(report.startedAt);
        if (todayEmpty.night !== tonight) todayEmpty = { night: tonight, ids: new Set() };
        report.today.day = day;
        for (const { i } of ranked()) {
          const q = quickStop();
          if (q) { report.stopped = q; return; }
          const snap = host.core.snapshots.get(i.instrument);
          if (!snap || snap.tradingDay !== day || snap.volume <= 0 || (!manual && todayEmpty.ids.has(i.instrument))) continue;
          const venue = parseInstrumentId(i.instrument).venue;
          const cov = await host.storage.minuteCoverage(i.instrument, localToMicros(venue, day), localToMicros(venue, addDays(day, 1)));
          if (dayComplete(cov.minute.find((m) => m.day === day))) { report.today.skipped++; continue; }
          const why = stopWhy(dayBytes(cost));
          if (why) { report.stopped = why; return; }
          report.today.requested++;
          const r = await pull(i.instrument, day, day, 1, false);
          if ('failed' in r) { report.today.failed++; if (r.stop) { report.stopped = r.failed; return; } continue; }
          if (r.bars > 0) { emptyRun = 0; report.today.written += r.bars; continue; }
          report.today.empty++;
          todayEmpty.ids.add(i.instrument);
          const e = await afterEmpty(TODAY_EMPTY_STREAK);
          if (e) { report.stopped = e; return; }
        }
      }

      todayFor = nightOf(report.startedAt);
      if (!manual && options.holdOlder?.()) { report.stopped = 'turn'; return; }

      // 往前回補（3.5）。
      const base = day ?? localParts(now(), 'TWSE').day;
      const state = await loadBackfill();
      const yesterday = addDays(base, -1);
      // 最近幾段：至少 2 段，伺服器關了很久的話一直看到上次看完的那一段。
      const recent: { start: TradingDay; end: TradingDay }[] = [];
      for (let w = windowOf(yesterday); ; w = previousWindow(w.start)) {
        if (recent.length && state.cursor && w.start <= state.cursor) break;
        if (recent.length && w.start < keepFrom) break;
        recent.push({ start: w.start, end: w.end < yesterday ? w.end : yesterday });
        if (recent.length >= RECENT_WINDOWS && (!state.recentThrough || w.start <= state.recentThrough)) break;
      }
      if (!state.cursor || state.cursor >= recent.at(-1)!.start) {
        state.cursor = previousWindow(recent.at(-1)!.start).start;
        await saveBackfill(state);
      }

      /**
       * 做一段；result 是 'done'（做完）、'earliest'（到了來源最早的日子）、'noDaily'（這一段沒有任何官方日 K：交易所的歷史還沒補到這裡，
       * 或已經早於它的起點，停在這裡、下一輪再看）或停下的原因。failed 是查失敗、跳過的檔數（之後再看這一段）。
       */
      const doWindow = async (win: { start: TradingDay; end: TradingDay }): Promise<{ result: string; failed: number }> => {
        report.backfill.windows++;
        let windowEmpty = 0;
        let hasData = false;
        let anyTraded = false;
        let failed = 0;
        // 連續失敗只在同一段裡算：一直回錯的那一檔散在好幾段時，不會每一輪都停在前面。
        failStreak = 0;
        for (const { i } of ranked()) {
          const q = quickStop();
          if (q) return { result: q, failed };
          const venue = parseInstrumentId(i.instrument).venue;
          const cov = await host.storage.minuteCoverage(i.instrument, localToMicros(venue, win.start), localToMicros(venue, addDays(win.end, 1)));
          const traded = cov.daily.filter((d) => d.official && d.volume > 0).map((d) => d.day);
          if (traded.length) anyTraded = true;
          const byDay = new Map(cov.minute.map((m) => [m.day, m]));
          const missing = traded.filter((d) => !dayComplete(byDay.get(d)));
          if (missing.length < traded.length) hasData = true;
          if (!missing.length) continue;
          const first = missing[0]!;
          const lastDay = missing.at(-1)!;
          const stockDays = traded.filter((d) => d >= first && d <= lastDay).length;
          const why = stopWhy(dayBytes(cost) * stockDays);
          if (why) return { result: why, failed };
          report.backfill.requested++;
          const r = await pull(i.instrument, first, lastDay, stockDays, false);
          if ('failed' in r) {
            report.backfill.failed++;
            failed++;
            if (r.stop) return { result: r.failed, failed };
            continue;
          }
          if (r.bars > 0) { hasData = true; emptyRun = 0; report.backfill.written += r.bars; continue; }
          report.backfill.empty++;
          windowEmpty++;
          if (!hasData) {
            // 這一段到現在沒有任何一檔有資料：照成交量排前面的 20 檔都空，再確認來源好好的，就是到了來源最早的日子。
            emptyRun++;
            if (windowEmpty < EMPTY_STREAK) continue;
            return { result: (await control()) ?? 'earliest', failed };
          }
          const e = await afterEmpty(EMPTY_STREAK);
          if (e) return { result: e, failed };
        }
        // 最後幾個是空的：推進之前先確認來源好好的（不然超過流量時回的空會被當成這一段做完）。
        if (emptyRun > 0) {
          const bad = await control();
          if (bad) return { result: bad, failed };
        }
        return { result: anyTraded ? 'done' : 'noDaily', failed };
      };
      const STOPS_WINDOW = (r: string) => r !== 'done' && r !== 'noDaily' && r !== 'earliest';
      /** 這一段有沒有失敗的：有就記著之後再看（再看的算一輪），沒有就拿掉；看了 RETRY_TRIES 輪還有就放掉。 */
      const noteRetry = (start: TradingDay, failed: number, retried: boolean) => {
        const old = (state.retry ?? []).find((r) => r.start === start);
        const rest = (state.retry ?? []).filter((r) => r.start !== start);
        // 一個晚上最多算一次（來源壞了一陣子、同一晚跑好幾輪時，不一下子就放掉）。
        const tonight = nightOf(now());
        const counted = retried && old?.night !== tonight;
        const tries = (old?.tries ?? 0) + (counted ? 1 : 0);
        if (failed && tries < RETRY_TRIES) rest.push({ start, tries, ...(counted ? { night: tonight } : old?.night ? { night: old.night } : {}) });
        else if (failed) host.log.warn('minute.retry-gave-up', { window: start, failed });
        state.retry = rest.sort((a, b) => (a.start < b.start ? 1 : -1));
        if (!state.retry.length) delete state.retry;
      };

      for (const win of recent) {
        const { result, failed } = await doWindow(win);
        if (STOPS_WINDOW(result)) { report.stopped = result; return; }
        noteRetry(win.start, failed, false);
      }
      state.recentThrough = yesterday;
      await saveBackfill(state);

      // 已經早於只留的範圍的段不再看。
      if (state.retry?.some((r) => r.start < keepFrom)) {
        state.retry = state.retry.filter((r) => r.start >= keepFrom);
        if (!state.retry.length) delete state.retry;
        await saveBackfill(state);
      }
      for (const { start } of [...(state.retry ?? [])]) {
        if (recent.some((w) => w.start === start)) continue;
        const { result, failed } = await doWindow(windowOf(start));
        if (STOPS_WINDOW(result)) { report.stopped = result; return; }
        noteRetry(start, failed, true);
        await saveBackfill(state);
      }

      // 往前補到只留的範圍為止（段從 1 日、16 日開始，和 keepFrom 對齊）。
      while (!state.earliest && state.cursor >= keepFrom) {
        const win = windowOf(state.cursor);
        const { result, failed } = await doWindow(win);
        if (result === 'earliest') {
          state.earliest = addDays(win.end, 1);
          host.log.info('minute.earliest', { earliest: state.earliest });
          await saveBackfill(state);
          break;
        }
        if (result !== 'done') { report.stopped = result; return; }
        noteRetry(win.start, failed, false);
        state.windowsDone++;
        state.cursor = previousWindow(win.start).start;
        await saveBackfill(state);
      }
      report.stopped = 'finished';
    } finally {
      report.endedAt = now();
      host.log.info('minute.round', { stopped: report.stopped, today: report.today.requested, backfill: report.backfill.requested, empty: report.backfill.empty, controls: report.controls });
    }
  };

  const start = (max?: number, manual = false): string => {
    if (running) return 'busy';
    if (stopping) return 'stopping';
    running = true;
    begun++;
    current = round(max, manual).catch((error: unknown) => {
      if (last) last.stopped = `error:${error instanceof Error ? error.name : 'unknown'}`;
      host.log.warn('minute.failed', { kind: error instanceof Error ? error.name : 'unknown' });
    }).finally(() => { running = false; });
    return 'started';
  };

  /** 有事做才開始：一輪停在預算用完、做完、來源回空之後，等下一個晚上（14:30 起算）。 */
  let doneFor: string | undefined;
  /** 上一次檢查時讀到的設定；還沒讀過當成開著（讓排在後面的多等一次）。 */
  let autoOn = true;
  let restored: Promise<void> | undefined;
  const restore = () => restored ??= host.storage.getMarketMeta(NIGHT_META).then((v) => { if (v !== undefined && v === nightOf(now())) doneFor = v; }, () => undefined);
  void restore();
  const tick = async () => {
    await restore();
    if (running || stopping || !inWindow() || options.exportBusy?.() || options.indexBusy?.() || options.indexFirst?.()) return;
    autoOn = (await host.storage.getSetting(AUTO_SETTING).catch(() => undefined)) === 'on';
    if (!autoOn) return;
    const night = nightOf(now());
    // 讀設定的那一下，匯出或指數可能剛開始：再看一次。
    if (doneFor === night || (todayFor === night && last?.stopped === 'turn' && options.holdOlder?.()) || running || stopping || options.exportBusy?.() || options.indexBusy?.() || options.indexFirst?.()) return;
    if (start() !== 'started') return;
    current = current?.then(async () => {
      if (todayFor !== night) todayTries = todayTries.night === night ? { night, count: todayTries.count + 1 } : { night, count: 1 };
      if (last?.stopped && !RETRY_SOON.has(last.stopped)) doneFor = night;
      if (last?.stopped === 'finished' || last?.stopped === 'budget') await host.storage.setMarketMeta(NIGHT_META, night).catch(() => undefined);
    });
  };
  if (options.autoStart !== false) timer = (options.setTimer ?? ((fn, ms) => setInterval(fn, ms)))(tick, options.checkEveryMs ?? 10 * 60_000);

  const todayPending = () => !stopping && autoOn && todayFor !== nightOf(now()) && doneFor !== nightOf(now());
  return {
    busy: () => running,
    begun: () => begun,
    todayPending,
    todayTurn: () => todayPending() && !(todayTries.night === nightOf(now()) && todayTries.count >= TODAY_TRIES),
    waiting: () => !stopping && autoOn && doneFor !== nightOf(now()),
    commands: {
      'minute-run': async (args) => {
        if (options.exportBusy?.()) return { result: 'exportBusy' };
        if (options.indexBusy?.()) return { result: 'indexBusy' };
        if (!inWindow()) return { result: 'notNow', why: '14:30 到隔天 07:30 才能跑（14:00 以前的歷史 K 一天只能查 54 次，留給盤中）' };
        const max = typeof args.max === 'number' && Number.isInteger(args.max) && args.max > 0 ? args.max : undefined;
        return { result: start(max, true) };
      },
      'minute-auto': async (args) => {
        if (args.on !== true && args.on !== false) throw new AdminError('要給 on 或 off');
        await host.storage.setSetting(AUTO_SETTING, args.on ? 'on' : undefined);
        autoOn = args.on;
        return { result: args.on ? 'on' : 'off' };
      },
      'minute-reset': async () => {
        if (running) throw new AdminError('正在跑一輪：等它停了再重設');
        await host.storage.setMarketMeta(BACKFILL_META, undefined);
        return { result: 'ok' };
      },
      'minute-status': async () => {
        const cost = await loadCost();
        const s = host.core.scheduler.status();
        const backfill = await loadBackfill();
        return {
          running, auto: (await host.storage.getSetting(AUTO_SETTING)) === 'on', last: last ?? null,
          cost: { bytesPerStockDay: cost.stockDays ? Math.round(cost.bytes / cost.stockDays) : null, stockDays: cost.stockDays, estimate: dayBytes(cost) },
          backfill: { ...backfill, retry: backfill.retry?.length ?? 0, keepFrom: minuteKeepFrom(host.core.tradingDay ?? localParts(now(), 'TWSE').day) },
          scheduler: { historyToday: s.historyToday, historyAfterClose: s.historyAfterClose, usedBytes: s.usedBytes ?? null, carriedBytes: s.carriedBytes ?? null, ledgerBytes: s.ledgerBytes, budgetBytes: s.budgetBytes ?? null, limitBytes: s.limitBytes ?? null },
        };
      },
    },
  };
}
