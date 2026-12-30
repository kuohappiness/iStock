// 自己向來源查歷史 1 分 K、合成日 K 的那幾檔（指數 index-history.ts、台指期 futures-history.ts、美股 us-history.ts）共用的做法：什麼時候查、一次查多少、進度怎麼記。
// 為什麼不在全市場 1 分 K 的收集裡：那邊照交易所日 K 的量挑要補的天，指數與期貨沒有交易所的日 K。
// - 台北時間 14:30 到隔天 07:30（和全市場 1 分 K 一樣：14:00 以前的歷史 K 一天只能查 54 次），每 10 分鐘看一次，同時只有一輪；
//   預設開著（<name>-auto off 關掉；正在跑的那一輪照樣跑完）。和全市場 1 分 K 的收集不同時跑（流量的量測與預算），
//   今晚還有事要做時先輪到這裡（wantsTurn），也不和 K 棒資料模組的匯出同時跑。
// - 一次查一檔、最多 chunkDays 天。先每一檔往後：上次查到有資料的那天之後到最近收完的那天（第一次是最近 chunkDays 天）；
//   再輪流往前（一檔一段），一路查到來源最早（查到一整段空的，再查一次已知有資料的那天確認來源好好的）。
//   往後的某一段回空就停在那裡（不跳過去：來源補上了下一輪從那裡再查），還沒有往後的資料就不往前。
// - 往後的是「當天的」，往前的是「補舊的」：和別的收集一起跑時（history-jobs.ts），往後做完先停（stopped 是 turn），等各市場當天的都做完
//   才輪到往前（holdOlder）。往前的只用到預算的九成（OLDER_SHARE，和全市場 1 分 K 同一條線），剩下的留給斷線時補缺口。
// - 💡 一個晚上最多用 NIGHT_BYTES 估計的流量，其餘留給全市場 1 分 K；排程的預算不夠也停。
// - 某一檔查失敗（斷線、來源回錯）這一輪先跳過它，其他檔照做；失敗與被排程擋下的請求不算進今晚的上限。
// - 1 分 K 只寫最近一年的（刪舊的是全市場 1 分 K 那一輪，minute-kbars 3.9），更早的只寫日 K：寫什麼由 spec.store 決定。
// 管理指令：<name>（進度）、<name>-auto on|off、<name>-reset（進度從頭來，今晚已經用到上限的等下一個晚上）。
import type { AdapterResult, Bar, HistoryBarRequest, InstrumentId, MarketDays, Micros, TradingDay } from '@istock/sdk';
import { addDays, daysBetween, localParts, localToMicros, parseInstrumentId } from '@istock/sdk';
import { AdminError } from '../admin/channel.ts';
import type { AdminCommand } from '../admin/channel.ts';
import type { CommandHost } from '../server.ts';
import { minuteKeepFrom } from './kbars-minute.ts';
import { BUDGET_SHARE, MINUTE_START, MINUTE_STOP } from './minute.ts';

/** 💡 一個晚上最多用的估計流量（位元組）。 */
export const NIGHT_BYTES = 100_000_000;
/** 補舊的最多用到每日預算的幾成（和全市場 1 分 K 一樣；其餘留給斷線時補缺口）。 */
const OLDER_SHARE = BUDGET_SHARE;
/** 💡 個股往後的（最近收完的那天）最多用到幾成：九成被用掉的晚上也還補得到。 */
const RECENT_SHARE = 0.95;

export interface HistoryProgress {
  /** 往後查到有資料的最後一天。 */
  through?: TradingDay;
  /** 往前做到的那一天（這一天和以後的都查過）。 */
  cursor?: TradingDay;
  /** 來源最早有資料的那一天（查到這裡就不再往前）。 */
  earliest?: TradingDay;
  /** 下面三個只有個股（spec.stocks）才記。最近一次往後查到結果的是哪一個晚上、連續幾次都回空。 */
  tried?: TradingDay;
  empties?: number;
  /** 隔太久才接上，中間還沒補的：往前補到 through 就接回這裡原來的進度。 */
  gap?: { through: TradingDay; cursor: TradingDay; earliest?: TradingDay };
}

/** 查一段：回查到的 1 分 K，或停下的原因。 */
export type AskMinutes = (instrument: InstrumentId, start: TradingDay, end: TradingDay, expectData: boolean) => Promise<{ bars: Bar[] } | { stop: string }>;

/** 寫好的一段：真的有資料的交易日（照日期排）與寫進去的根數。 */
export interface StoredMinutes { days: TradingDay[]; daily: number; minute: number }

/** 哪幾檔、怎麼寫：每一種商品不一樣的地方。 */
export interface MinuteHistorySpec {
  /** 管理指令與 log 的名稱，例如 index-history。 */
  name: string;
  /** 進度跟著資料放 market.sqlite（刪掉行情就從頭重抓）的 key。 */
  stateMeta: string;
  /** 自動收的設定（'off' 是關掉，預設開著）。 */
  autoSetting: string;
  /** 清單裡還沒有這種商品時，這一輪停下的原因。 */
  none: string;
  /** 清單裡可能長期沒有（金鑰沒有期貨的權限、對應的月份看不懂）：讓全市場 1 分 K 等過一次之後不再搶先。沒寫是剛開機才會沒有，一直等。 */
  mayStayUnlisted?: boolean;
  /** 已知有資料的那天也回空時，要不要讓排程停掉當天全部的查詢；只有主要市場的才算（台指期第 1 段 1b）。 */
  haltOnEmpty: boolean;
  /** 一次最多查幾天。 */
  chunkDays: number;
  /** 一個交易日的 1 分 K 估計多少流量（位元組）。 */
  dayBytes: number;
  instruments(): InstrumentId[];
  /** 流量另外有上限的市場（市場規則的 id；排程的 capped）：查詢算在它的帳上，還要留一份給它盤中補缺口（spareBytes）。沒寫是主要市場的帳。 */
  market?: string;
  /** 最近收完的是哪一天；沒寫是主要市場的：今天 14:30 以後算今天，不然算昨天。 */
  newest?(now: Micros): TradingDay;
  /** 一個請求來源會多給幾天（查到 end 的隔天）：估流量時算進去。 */
  extraDays?: number;
  /**
   * 個股：可能停牌、下市、來源沒有，檔數也可能多到一個晚上做不完。
   * - 往後一個晚上一檔只查一次，最多 recentDays 天（新加的先查最近收完的那天）；隔得更久的，中間的留給往前補。
   * - 往後的在還有別的在等時，全部加起來最多用預算的 recentShare，超過的下一個晚上再補。
   * - 輪流：往後從最久沒查的開始，往前從補得最少的開始。一直回空的排在最後，隔幾個晚上才再查，不擋住別檔。
   */
  stocks?: { recentDays: number; recentShare: number };
  /** 這一段寫進資料庫；keepFrom 以前的不留 1 分 K。start 是查的第一天。 */
  store(bars: Bar[], context: { instrument: InstrumentId; start: TradingDay; keepFrom: TradingDay }): Promise<StoredMinutes>;
  /**
   * 往前查時，把手上最早的那一天連著再查一次。休市日表沒有的年份，那一天前面的夜盤記在它之前的假日上，要連著那幾天一起看
   * 才知道是它的（futures-history.ts）。
   */
  overlap?: boolean;
  /** 往後做完、和往前的每一段寫好之後，順便要查的（換月的價差）；回停下的原因，或 undefined。 */
  extra?(ask: AskMinutes): Promise<string | undefined>;
  /** 一輪做完：這一輪寫了幾根。 */
  finished?(written: { daily: number; minute: number }): void;
  /** <name> 多印的。 */
  status?(): Promise<Record<string, unknown>>;
  /** <name>-reset 順便要清的。 */
  reset?(): Promise<void>;
}

export interface MinuteHistoryOptions {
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
  /** 還有別的（各市場當天的）該先做：往後的做完就停，往前補舊的等它們。 */
  holdOlder?: () => boolean;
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

/**
 * 這幾天的整個交易日從資料庫讀回來（來源的加核心自己合成、來源沒有的那幾分鐘）合日 K，來源少了頭尾也補得到；讀不完整就用來源給的。
 * recent 是同一檔、來源給的 1 分 K（已經寫進去了）。
 */
export async function withStored(storage: Pick<CommandHost['storage'], 'readBars'>, market: MarketDays, instrument: InstrumentId, recent: readonly Bar[]): Promise<readonly Bar[]> {
  if (!recent.length) return recent;
  const days = new Set(recent.map((b) => b.tradingDay));
  // 表沒有的年份，那天的夜盤可能在假日前一晚：從手上最早的那一根與那天的第一段開盤，取早的
  let from = Infinity;
  let to = -Infinity;
  for (const b of recent) { from = Math.min(from, b.start); to = Math.max(to, b.start + 1); }
  for (const d of days) { from = Math.min(from, market.startsAt(d)); to = Math.max(to, market.sessions(d).at(-1)!.lateEnd); }
  const read = await storage.readBars({ instrument, interval: '1m', from, to });
  if (read.truncated || read.cancelled) return recent;
  const source = recent[0]!.source;
  return read.bars.filter((b) => days.has(b.tradingDay)).map((b) => ({ ...b, source }));
}

/** 個股停在這麼多天以前、來源也不留那天了，才可能是到了最早（stoppedLong）。 */
const LONG_PAUSE = 29;
/** 💡 一直回空的那一檔，最多隔幾個晚上再查一次（第一次回空隔一個晚上，之後一次多隔一個）。 */
const EMPTY_WAIT = 7;
/** 💡 一個晚上看了幾次都還沒有商品（清單查不到），就不再擋住後面的；自己照樣再試。 */
const IDLE_TRIES = 3;

/** 屬於哪一個晚上：14:30 起算，過了午夜還是同一個。 */
export const nightOf = (micros: number) => localParts(micros - MINUTE_START * 60_000_000, 'TWSE').day;

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** 估一個請求的流量：天數的七分之五算交易日（偏大不偏小）。 */
const estimateOf = (start: TradingDay, end: TradingDay, dayBytes: number) => dayBytes * Math.max(1, Math.ceil(((daysBetween(start, end) + 1) * 5) / 7));

/**
 * 一輪停下的原因裡，這幾種下一個 10 分鐘再試；其他的（做完、這個晚上的流量用完、排程的預算用完、來源回空）等下一個晚上。
 * turn：往後的做完了，往前的等別的先做。noDay、spec.none：核心還沒有交易日或商品清單裡還沒有這種商品（剛開機）。
 */
const RETRY_SOON = new Set(['stopping', 'time', 'sourceFailed', 'noDay', 'turn']);

/** 這幾種停下的原因，重開之後也不用再來一輪（來源回空之類的，重開可能就好了，再試一次）。 */
export const KEEP_DONE: ReadonlySet<string> = new Set(['finished', 'budget', 'night']);

export interface MinuteHistory {
  commands: Record<string, AdminCommand>;
  busy(): boolean;
  /**
   * 今晚往後的（當天的）還沒做、該先輪到它：排在後面的看到就等。
   * 做完了、或已經停在 10 分鐘後再試的原因一次（例如來源斷線），就不再搶先。
   */
  wantsTurn(): boolean;
  /** 同上，連往前的也還沒做完。 */
  olderTurn(): boolean;
  /** 開始過幾輪（history-jobs.ts 照這個排誰先）。 */
  begun(): number;
}

export function minuteHistory(host: CommandHost, spec: MinuteHistorySpec, options: MinuteHistoryOptions): MinuteHistory {
  const now = options.systemNow ?? (() => Date.now() * 1000);
  let running = false;
  let stopping = false;
  let current: Promise<void> | undefined;
  let timer: unknown;
  let last: RoundReport | undefined;
  /** 這個晚上估計用掉的流量（換晚上歸零）；recent 是往後的。 */
  let spent = { night: '', bytes: 0, recent: 0 };
  host.onStop(async () => {
    stopping = true;
    if (timer !== undefined) (options.clearTimer ?? ((t) => clearInterval(t as ReturnType<typeof setInterval>)))(timer);
    await current;
  });

  const minuteOf = (micros: number) => Math.floor(localParts(micros, 'TWSE').microsOfDay / 60_000_000);
  const inWindow = () => { const m = minuteOf(now()); return m >= MINUTE_START || m < MINUTE_STOP; };
  const settled = (day: TradingDay) => now() >= localToMicros('TWSE', day, Math.floor(MINUTE_START / 60), MINUTE_START % 60);

  const loadState = async (): Promise<Record<string, HistoryProgress>> => {
    try {
      const value = JSON.parse((await host.storage.getMarketMeta(spec.stateMeta)) ?? '{}') as unknown;
      return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, HistoryProgress> : {};
    } catch { return {}; }
  };
  /** 今晚做到哪裡、用了多少：存起來，伺服器晚上重開（更新）也接著，不重新來一輪。 */
  const nightMeta = `${spec.stateMeta}.night`;
  let restored: Promise<void> | undefined;
  const restore = () => restored ??= (async () => {
    try {
      const saved = JSON.parse((await host.storage.getMarketMeta(nightMeta)) ?? '{}') as { night?: unknown; bytes?: unknown; recent?: unknown; done?: unknown; recentDone?: unknown };
      const night = nightOf(now());
      if (saved.night !== night) return;
      const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
      spent = { night, bytes: count(saved.bytes), recent: count(saved.recent) };
      if (saved.done === true) doneFor = night;
      if (saved.recentDone === true) recentFor = night;
    } catch { /* 讀不到、寫壞的：當成今晚還沒做 */ }
  })();
  const saveNight = () => host.storage.setMarketMeta(nightMeta, JSON.stringify({
    ...spent, ...(doneFor === spent.night && KEEP_DONE.has(last?.stopped ?? '') ? { done: true } : {}), ...(recentFor === spent.night ? { recentDone: true } : {}),
  }));
  const saveState = (state: Record<string, HistoryProgress>) => host.storage.setMarketMeta(spec.stateMeta, JSON.stringify(state));

  const round = async (): Promise<void> => {
    const report: RoundReport = { startedAt: now(), requested: 0, empty: 0, failed: 0, daily: 0, minute: 0 };
    const night = nightOf(now());
    if (spent.night !== night) spent = { night, bytes: 0, recent: 0 };
    const day = host.core.tradingDay;
    const list = spec.instruments();
    const none = last?.stopped === spec.none;
    last = report;
    try {
      if (!day) { report.stopped = 'noDay'; return; }
      if (!list.length) { report.stopped = spec.none; return; }
      const scheduler = spec.market === undefined ? undefined : host.core.scheduler.market(spec.market);
      const newest = spec.newest?.(now()) ?? (settled(day) ? day : addDays(day, -1));
      const keepFrom = minuteKeepFrom(day);
      const state = await loadState();

      const holding = options.holdOlder?.() ?? false;
      /** 正在往前補。 */
      let older = false;
      const stopWhy = (estimate: number): string | undefined => {
        if (stopping) return 'stopping';
        if (!inWindow()) return 'time';
        if (spent.bytes + estimate > NIGHT_BYTES) return 'night';
        const total = host.core.scheduler;
        // 補舊的停在九成。主要市場當天的不另外擋（排程自己有上限）。
        if (!scheduler) return older && !total.bytesLeft(estimate, OLDER_SHARE) ? 'budget' : undefined;
        // 個股最近的：有一小份可以用到九成以上（補舊的用光了也還有）；超過那一小份的，沒有別的在等時才和補舊的一樣算。
        const own = !older && !!spec.stocks && spent.recent + estimate <= (total.status().budgetBytes ?? 0) * spec.stocks.recentShare;
        if (own ? !scheduler.spareBytes(estimate, RECENT_SHARE) : (holding && !older) || !scheduler.spareBytes(estimate, OLDER_SHARE)) return 'budget';
        return undefined;
      };

      const ask: AskMinutes = async (instrument, start, end, expectData) => {
        const estimate = estimateOf(start, addDays(end, spec.extraDays ?? 0), spec.dayBytes);
        const why = stopWhy(estimate);
        if (why) return { stop: why };
        report.requested++;
        if (!older) spent.recent += estimate; // 失敗的也算：一直失敗的不會每 10 分鐘再花一次
        const outcome = await (scheduler ?? host.core.scheduler).request<Bar[]>({
          kind: 'history.bar', key: `${spec.stateMeta}|${instrument}|${start}|${end}`, estimateBytes: estimate, expectData,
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
        if (!bars.length) report.empty++;
        return { bars };
      };
      /** 查一段、寫進去；回傳那一段有資料的天，或停下的原因。 */
      let anyData = false;
      const pull = async (instrument: InstrumentId, start: TradingDay, end: TradingDay, expectData: boolean): Promise<{ days: TradingDay[] } | { stop: string }> => {
        const got = await ask(instrument, start, end, expectData);
        if ('stop' in got) return got;
        if (!got.bars.length) return { days: [] };
        anyData = true;
        const stored = await spec.store(got.bars, { instrument, start, keepFrom });
        report.daily += stored.daily;
        report.minute += stored.minute;
        return { days: stored.days };
      };
      let extraFailed = false;
      /** 順便要查的（spec.extra）；回停下的原因：查失敗的照其他檔一樣，這一輪繼續做別的，最後記成 sourceFailed。 */
      const extra = async (): Promise<string | undefined> => {
        if (extraFailed) return undefined;
        const why = await spec.extra?.(ask);
        if (why !== 'sourceFailed') return why;
        extraFailed = true;
        return undefined;
      };
      const save = async (instrument: InstrumentId, progress: HistoryProgress) => { state[instrument] = progress; await saveState(state); await saveNight(); };
      /** 這一輪查失敗（斷線、逾時、來源回錯）的那幾檔：這一輪不再查它，其他檔照做；最後記成 sourceFailed，10 分鐘後再試。 */
      const failed = new Set<InstrumentId>();

      /** 個股往後：一檔一個請求。 */
      const stockForward = async ({ recentDays }: { recentDays: number }): Promise<string | undefined> => {
        const waiting = (id: InstrumentId) => !!state[id]?.empties;
        const turn = [...list].sort((a, b) => Number(waiting(a)) - Number(waiting(b)) || compare(state[a]?.tried ?? '', state[b]?.tried ?? ''));
        for (const instrument of turn) {
          const progress = state[instrument] ?? {};
          if (progress.empties && progress.tried && daysBetween(progress.tried, night) < Math.min(progress.empties, EMPTY_WAIT)) continue;
          const next = progress.through ? addDays(progress.through, 1) : (progress.cursor ?? newest);
          if (next > newest) continue;
          const limit = addDays(newest, 1 - recentDays);
          const from = next < limit ? limit : next;
          const r = await pull(instrument, from, newest, false);
          if ('stop' in r) {
            if (r.stop !== 'sourceFailed') return r.stop;
            failed.add(instrument);
            // 查失敗的下次排後面；回空過的不算查過，10 分鐘後的重試還要輪得到它。
            if (!progress.empties) { progress.tried = night; await save(instrument, progress); }
            continue;
          }
          progress.tried = night;
          if (r.days.length) {
            delete progress.empties;
            // 中間隔著沒查的：從這裡往前補，補到原來有的那天再接回去（已經有一段還沒補完的，接回更早的那一段）。
            if (progress.through && from > next) {
              const { through, cursor, earliest } = progress as Required<HistoryProgress>;
              progress.gap ??= { through, cursor, ...(earliest ? { earliest } : {}) };
              delete progress.earliest;
              progress.cursor = from;
            }
            progress.cursor ??= from;
            if (!progress.through) progress.cursor = from;
            progress.through = r.days.at(-1)!;
          } else {
            progress.empties = (progress.empties ?? 0) + 1;
            progress.cursor ??= from;
          }
          await save(instrument, progress);
        }
        return undefined;
      };
      // 往後：每一檔先做（使用者最常看的是最近的），上次有資料的那天之後到最近收完的那天，一次最多 chunkDays 天。
      if (spec.stocks) {
        const stop = await stockForward(spec.stocks);
        // 只用一小份的那一份用完了：剩下的等別的都做完再補，或下一個晚上。
        if (stop && !(holding && stop === 'budget')) { report.stopped = stop; return; }
      // 今晚往後的做完過（停下來等別的先做，或伺服器重開）：不再查一次。
      } else if (recentFor !== night) for (const instrument of list) {
        const progress = state[instrument] ?? {};
        // 還沒有往後的資料：從第一次定的起點查（不是每晚的最近 30 天，中間才不會漏）。
        let from = progress.through ? addDays(progress.through, 1) : (progress.cursor ?? addDays(newest, 1 - spec.chunkDays));
        progress.cursor ??= from;
        await save(instrument, progress);
        while (from <= newest) {
          const to = addDays(from, spec.chunkDays - 1) < newest ? addDays(from, spec.chunkDays - 1) : newest;
          const r = await pull(instrument, from, to, false);
          if ('stop' in r) {
            if (r.stop !== 'sourceFailed') { report.stopped = r.stop; return; }
            failed.add(instrument);
            break;
          }
          // 回空（來源還沒更新到那裡，或剛好都休市）：停在這裡，下一個晚上從這一段再查，不跳過去留下洞。
          if (!r.days.length) break;
          // 還沒往前查過：從第一天真的有資料的那天往前（連著它再查一次）。
          if (spec.overlap && !progress.through) progress.cursor = r.days[0]!;
          progress.through = r.days.at(-1)!;
          await save(instrument, progress);
          // 夜盤可能還記在這一段最後的假日上（overlap）：從有資料的那天之後接，不是從查到的那天之後。
          if (to >= newest) break;
          from = addDays(spec.overlap ? progress.through : to, 1);
        }
      }
      const why = await extra();
      if (why) { report.stopped = why; return; }
      if (holding) { report.stopped = failed.size || extraFailed ? 'sourceFailed' : 'turn'; return; }
      older = true;

      // 往前：還沒到最早的那幾檔輪流，一檔一段；還沒有往後的資料（不知道來源好不好）的先不做。
      for (;;) {
        const active = list.filter((id) => state[id]?.through && !state[id]?.earliest && !failed.has(id));
        if (!active.length) break;
        if (spec.stocks) active.sort((a, b) => compare(state[b]!.cursor!, state[a]!.cursor!));
        for (const instrument of active) {
          const progress = state[instrument]!;
          const end = spec.overlap ? progress.cursor! : addDays(progress.cursor!, -1);
          const { gap } = progress;
          const start = gap && addDays(end, 1 - spec.chunkDays) <= gap.through ? addDays(gap.through, 1) : addDays(end, 1 - spec.chunkDays);
          if (gap && start > end) {
            // 補到原來有的那天了：接回原來的進度。
            progress.cursor = gap.cursor;
            if (gap.earliest) progress.earliest = gap.earliest;
            delete progress.gap;
            await save(instrument, progress);
            continue;
          }
          const r = await pull(instrument, start, end, false);
          if ('stop' in r) {
            if (r.stop !== 'sourceFailed') { report.stopped = r.stop; return; }
            failed.add(instrument);
            continue;
          }
          const earlier = r.days.filter((d) => d < progress.cursor!);
          if (earlier.length) progress.cursor = spec.overlap ? earlier[0]! : start;
          else {
            // 一整段都沒有更早的：先查一次已知有資料的那天，來源好好的才算到了最早（不然是流量用完之類回的空）。
            // 連著再查的那天（overlap）有回來，來源就是好的，不用另外查。
            if (!r.days.includes(progress.cursor!)) {
              const control = await pull(instrument, progress.through!, progress.through!, spec.haltOnEmpty);
              // 已知有資料的那天也是空的：排程照「該有資料卻空」停掉今天的查詢（回 empty），這裡記成來源回空。
              if ('stop' in control) {
                if (control.stop === 'sourceFailed') { failed.add(instrument); continue; }
                report.stopped = control.stop === 'empty' ? 'sourceEmpty' : control.stop;
                return;
              }
              // 停牌很久（好幾個晚上往後都回空）、來源已經不留它有資料的那天：這一輪別檔查得到，來源就是好的，算到了最早。
              const stoppedLong = (progress.empties ?? 0) >= 2 && progress.through! < addDays(newest, -LONG_PAUSE);
              if (!control.days.length && !(stoppedLong && anyData)) { report.stopped = 'sourceEmpty'; return; }
            }
            // 中間那段可能停牌好幾個月：來源好好的就接著往前，到原來有的那天為止。
            if (gap) progress.cursor = start;
            else {
              progress.earliest = progress.cursor!;
              host.log.info(`${spec.name}.earliest`, { earliest: progress.earliest });
            }
          }
          await save(instrument, progress);
          const stop = await extra();
          if (stop) { report.stopped = stop; return; }
        }
      }
      report.stopped = failed.size || extraFailed ? 'sourceFailed' : 'finished';
    } finally {
      report.endedAt = now();
      spec.finished?.({ daily: report.daily, minute: report.minute });
      // 一直沒有這種商品的（自選股裡沒有美股），每 10 分鐘一次的只記第一次
      if (!none || report.stopped !== spec.none) host.log.info(`${spec.name}.round`, { stopped: report.stopped, requested: report.requested, empty: report.empty, failed: report.failed, daily: report.daily, minute: report.minute });
    }
  };

  const start = (): string => {
    if (running) return 'busy';
    if (stopping) return 'stopping';
    running = true;
    begun++;
    current = round().catch((error: unknown) => {
      if (last) last.stopped = `error:${error instanceof Error ? error.name : 'unknown'}`;
      host.log.warn(`${spec.name}.failed`, { kind: error instanceof Error ? error.name : 'unknown' });
    }).finally(() => { running = false; });
    return 'started';
  };

  /** 有事做才開始：一輪做完、流量用完、來源回空之後，等下一個晚上（14:30 起算）。 */
  let doneFor: string | undefined;
  /** 上一次讀到的設定是關著。 */
  let autoOff = false;
  /** 讓過一次的晚上：這一輪停在 10 分鐘後再試的原因時，下一次不再搶先（不一直擋住全市場 1 分 K）。 */
  let yieldedFor: string | undefined;
  /** 今晚有幾輪還沒有商品可以查。 */
  let idle = { night: '', count: 0 };
  let begun = 0;
  /** 往後的做完、往前的在等別的先做的晚上。 */
  let recentFor: string | undefined;
  const tick = async () => {
    await restore();
    if (running || stopping || !inWindow() || options.otherBusy?.()) return;
    autoOff = (await host.storage.getSetting(spec.autoSetting).catch(() => undefined)) === 'off';
    if (autoOff) return;
    const night = nightOf(now());
    // 讀設定的那一下，別的可能剛開始：再看一次。
    if (doneFor === night || (recentFor === night && options.holdOlder?.()) || running || stopping || options.otherBusy?.() || start() !== 'started') return;
    current = current?.then(async () => {
      if (last?.stopped === 'turn') recentFor = night;
      if (last?.stopped && last.stopped !== spec.none && !RETRY_SOON.has(last.stopped)) doneFor = night;
      // 來源斷線之類的：讓給全市場的（剛開機還沒有交易日或商品的不算，下一次照樣先輪到這裡）。
      else if (last?.stopped === 'sourceFailed' || (spec.mayStayUnlisted && last?.stopped === spec.none)) yieldedFor = night;
      else if (last?.stopped === spec.none) {
        idle = { night, count: idle.night === night ? idle.count + 1 : 1 };
        if (idle.count >= IDLE_TRIES) yieldedFor = night;
      }
      await saveNight().catch(() => undefined);
    });
  };
  // 先讀一次設定：關著的話，第一次檢查之前也不叫全市場的讓。
  void restore();
  void host.storage.getSetting(spec.autoSetting).then((v) => { autoOff = v === 'off'; }, () => undefined);
  if (options.autoStart !== false) timer = (options.setTimer ?? ((fn, ms) => setInterval(fn, ms)))(tick, options.checkEveryMs ?? 10 * 60_000);

  const olderTurn = () => {
    if (stopping || autoOff || !inWindow()) return false;
    const night = nightOf(now());
    return doneFor !== night && yieldedFor !== night;
  };
  return {
    busy: () => running,
    begun: () => begun,
    wantsTurn: () => olderTurn() && recentFor !== nightOf(now()),
    olderTurn,
    commands: {
      [spec.name]: async () => (await restore(), {
        running, auto: (await host.storage.getSetting(spec.autoSetting)) !== 'off', last: last ?? null, progress: await loadState(), night: { bytes: spent.bytes, limit: NIGHT_BYTES }, ...(await spec.status?.()),
      }),
      [`${spec.name}-auto`]: async (args) => {
        if (args.on !== true && args.on !== false) throw new AdminError('要給 on 或 off');
        await host.storage.setSetting(spec.autoSetting, args.on ? undefined : 'off');
        autoOff = !args.on;
        return { result: args.on ? 'on' : 'off' };
      },
      [`${spec.name}-reset`]: async () => {
        if (running) throw new AdminError('正在跑一輪：等它停了再重設');
        await host.storage.setMarketMeta(spec.stateMeta, undefined);
        await restore();
        await spec.reset?.();
        doneFor = undefined;
        yieldedFor = undefined;
        recentFor = undefined;
        await saveNight(); // 今晚用掉的留著
        return { result: 'ok' };
      },
    },
  };
}
