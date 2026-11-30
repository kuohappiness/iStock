// 核心服務（docs/tasks/skeleton.md 第 3 段）：把轉接器、匯流排、K 棒、快照、查詢的排程、訂閱、儲存與自選股接在一起。
// - 轉接器推來的資料蓋上收到的時間（recvTs），送進匯流排；逐筆同時交給 K 棒與快照，五檔交給快照。
// - 世代在這些時候換：啟動（新的匯流排）、換日、向來源新訂閱（不是從保留中接回來的）、來源斷線後重連。
// - 換日：行情時鐘過了台北時間 08:00、而且是交易日（或表上不知道的日子）才換；換世代、清掉前一天的即時狀態、載入新的商品資料。
// - 回補：交接與斷線留下的缺口，盤中只補「正在看的那一檔」、每檔每天最多 1 次；其餘的在收盤後（14:00 加寬限）補。都經過查詢的排程。
// - 重開：資料庫的水位告訴 K 棒「已經寫到哪一根」，訂閱之後從下一分鐘算缺口；還沒補好的缺口一起帶回來。
// - 市場狀態：交易日到 💡 09:10 都沒有開盤的資料時，是「市場狀態不明」（來源斷著時是「來源失聯」），不自己判定成休市。
import { AFTER_CLOSE_LIMIT, localParts, localToMicros, mergeBars } from '@istock/model';
import type { Adapter, Bar, Instrument, InstrumentDay, InstrumentId, MarketClock, MarketData, Micros, SourceStatus, TradingDay, Venue } from '@istock/sdk';
import { createBarSynthesizer } from './bars.ts';
import type { BarSynthesizer, GapRange } from './bars.ts';
import { createBus } from './bus.ts';
import type { Bus } from './bus.ts';
import type { TradingCalendar } from './calendar.ts';
import type { Logger } from './log.ts';
import { createScheduler, realTimers } from './scheduler.ts';
import type { Scheduler, SchedulerLimits, SchedulerStatus, Timers } from './scheduler.ts';
import { createSnapshotStore } from './snapshots.ts';
import type { SnapshotStore } from './snapshots.ts';
import { createSubscriptionManager } from './subscriptions.ts';
import type { Mode, Purpose, SubscriptionManager } from './subscriptions.ts';
import { createWatchlistService } from './watchlist.ts';
import type { WatchlistService } from './watchlist.ts';
import type { Storage, StorageStats } from '../storage/storage.ts';
import type { GapRecord } from '../storage/market-db.ts';

/** 自選股的需求用這個名字記（整份清單一份，不分裝置）。 */
const WATCHLIST_DEVICE = 'watchlist';
/** 💡 交易日到這個時間（台北時間）都沒有開盤的資料，狀態是「市場狀態不明」。 */
const NO_DATA_MINUTE = 9 * 60 + 10;
/** 回補失敗之後隔多久再試（系統時鐘，微秒）。 */
const BACKFILL_RETRY_MICROS = 60 * 1_000_000;
/** 收盤後同一檔最多真的查幾次歷史 K（查到了卻還沒補齊、或查詢失敗都算一次）；之後留給 30 天的回補（backlog）。 */
const AFTER_CLOSE_TRIES = 2;
/** 一檔一天的 1 分 K 歷史，估計的流量（位元組）。 */
const HISTORY_BYTES = 270 * 250;
/** 💡 快照推給裝置，每檔每秒最多 4 次。 */
const SNAPSHOT_FLUSH_MICROS = 250_000;
/** 關機時等每一件事最多幾毫秒（真實時間）：等不到就往下做，排著的 K 棒照樣寫完、儲存照樣關。 */
const STOP_WAIT_MS = 5_000;

/** 等 promise 最多 ms 毫秒；逾時回 false（promise 本身不會停下，結果丟掉）。 */
async function waitAtMost(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try {
    return await Promise.race([promise.then(() => true, () => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export type MarketState = 'normal' | 'closed' | 'unknown' | 'sourceDown';

export interface CoreStatus {
  bootId: string;
  tradingDay: TradingDay | undefined;
  market: MarketState;
  source: SourceStatus['state'] | undefined;
  scheduler: SchedulerStatus | undefined;
  lateBars: number;
  storage: StorageStats;
  snapshotRefreshes: number;
}

export interface CoreOptions {
  /** 建轉接器：推來的資料交給 emit。 */
  createAdapter(emit: (data: MarketData) => void): Adapter;
  /** 行情時鐘（模擬行情用轉接器自己的）。 */
  clock: MarketClock;
  venue: Venue;
  calendar: TradingCalendar;
  storage: Storage;
  /** 額度：說明書的 quotas 與使用者的設定取小的。 */
  quota: number;
  systemNow?: () => Micros;
  timers?: Timers;
  schedulerLimits?: Partial<SchedulerLimits>;
  graceMicros?: number;
  retentionMicros?: number;
  bootId?: string;
  log?: Logger | undefined;
  /** 自己每 50 毫秒跑一次 tick（測試不開，手動呼叫）。 */
  autoTick?: boolean;
}

export interface Core {
  readonly bus: Bus;
  readonly adapter: Adapter;
  readonly bars: BarSynthesizer;
  readonly snapshots: SnapshotStore;
  readonly subscriptions: SubscriptionManager;
  readonly watchlist: WatchlistService;
  /** start() 之後才有。 */
  readonly scheduler: Scheduler;
  readonly tradingDay: TradingDay | undefined;
  start(): Promise<void>;
  /** 行情時鐘走到現在：換日、收完 K 棒、刷新快照、退訂保留過期的、回補、市場狀態。 */
  tick(): Promise<void>;
  /** 這台裝置這個用途要的那幾檔。 */
  setDemand(device: string, purpose: Purpose, instruments: readonly InstrumentId[]): void;
  removeDevice(device: string): void;
  /** 這個用途的裝置要收哪幾條資料流（第 3 段第 2 點的表）。 */
  streamsFor(purpose: Purpose | 'watchlist', instrument: InstrumentId): string[];
  mode(instrument: InstrumentId): Mode | undefined;
  instrument(id: InstrumentId): Instrument | undefined;
  status(): CoreStatus;
  /** 正常關機：停掉轉接器與計時器，排著的 K 棒都寫完再關儲存。 */
  stop(): Promise<void>;
}

export function createCore(options: CoreOptions): Core {
  const { clock, venue, calendar, storage, log } = options;
  const systemNow = options.systemNow ?? (() => Date.now() * 1000);
  const timers = options.timers ?? realTimers;
  const grace = options.graceMicros ?? 2_000_000;
  const bus = createBus(options.bootId === undefined ? {} : { bootId: options.bootId });

  const instruments = new Map<InstrumentId, Instrument>();
  let days: InstrumentDay[] = [];
  let tradingDay: TradingDay | undefined;
  let scheduler: Scheduler | undefined;
  let sourceState: SourceStatus['state'] | undefined;
  let marketSeen = false;
  let marketState: MarketState = 'normal';
  let lastSnapshotFlush = -Infinity;
  let rolling: Promise<void> | undefined;
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  /** 正在回補、等下一次再試、今天盤中已經不能補的。 */
  const backfilling = new Set<InstrumentId>();
  const retryAt = new Map<InstrumentId, Micros>();
  const noIntraday = new Set<InstrumentId>();
  /** 今天的日 K 已經寫了、正在合的。 */
  const dailyWritten = new Set<InstrumentId>();
  const dailyWriting = new Set<InstrumentId>();
  /** 收盤後真的查過幾次歷史 K。 */
  const afterCloseTries = new Map<InstrumentId, number>();
  /** 正在看的（任何一台裝置）。 */
  const viewing = new Map<string, Set<InstrumentId>>();

  const instrumentStreams = (instrument: InstrumentId, kind: 'trade' | 'book') => (kind === 'trade'
    ? [`trade|${instrument}|regular`, `bar|${instrument}|regular|1m`]
    : [`book|${instrument}|regular`]);

  const toGapRecord = (gap: GapRange, reason: GapRecord['reason']): GapRecord => ({ ...gap, interval: '1m', reason });

  const bars = createBarSynthesizer({
    priceDecimals: (id) => instruments.get(id)?.priceDecimals ?? 2,
    graceMicros: grace,
    events: {
      onBar(bar, change) {
        bus.publish(bar);
        if (change !== 'forming') storage.enqueueBars([{ table: 'bar', bar }]);
      },
      onLiveBar(bar) { storage.enqueueBars([{ table: 'bar_live', bar }]); },
      onGap(gap) { storage.recordGaps([toGapRecord(gap, 'handoff')]); },
      onGapResolved(gap) {
        storage.resolveGaps([toGapRecord(gap, 'handoff'), toGapRecord(gap, 'queue')]);
        // 補好了之後日 K 重寫（例如寫好日 K 之後才發現丟掉的那一段）。
        dailyWritten.delete(gap.instrument);
      },
    },
  });

  // 寫入的佇列滿了丟掉的那幾分鐘：和交接的缺口一樣用歷史 K 補。
  // 日 K 是從資料庫裡整天的 1 分 K 合出來的：丟掉了就再合、再寫一次（寫的時候把日 K 的缺口標成補好）。
  storage.onDropped((gaps) => {
    for (const gap of gaps) {
      if (gap.interval === '1m') bars.addPending(gap);
      else if (gap.interval === '1d') dailyWritten.delete(gap.instrument);
    }
  });

  let adapter: Adapter;
  const subscriptions = createSubscriptionManager({
    adapter: { subscribe: (i, k) => adapter.subscribe(i, k), unsubscribe: (i, k) => adapter.unsubscribe(i, k) },
    limit: options.quota,
    systemNow,
    timers,
    ...(options.retentionMicros === undefined ? {} : { retentionMicros: options.retentionMicros }),
    log,
    events: {
      onStarted(instrument, kind) {
        // 向來源新訂到：換世代（保留中接回來的不會到這裡）。
        bus.renew(instrumentStreams(instrument, kind));
        if (kind === 'trade') bars.liveStarted(instrument, clock.now());
      },
      onStopped(instrument, kind) {
        if (kind === 'trade') bars.liveStopped(instrument, clock.now());
      },
      onMode(instrument, mode) { bus.broadcast(`mode|${instrument}`, { instrument, mode }); },
    },
  });

  const activeTrades = () => subscriptions.units().filter((u) => u.kind === 'trade' && u.state === 'active').map((u) => u.instrument);

  const onData = (incoming: MarketData) => {
    if (stopped) return;
    const data = { ...incoming, recvTs: systemNow() } as MarketData;
    switch (data.type) {
      case 'trade':
        if (!data.trial && (data.session ?? 'regular') === 'regular') marketSeen = true;
        bus.publish(data);
        bars.trade(data);
        snapshots.applyTrade(data);
        break;
      case 'book':
        bus.publish(data);
        snapshots.applyBook(data);
        break;
      case 'sourceStatus': {
        const previous = sourceState;
        sourceState = data.state;
        bus.publish(data);
        if (previous === 'connected' && data.state !== 'connected') {
          log?.warn('core.source-down', { source: data.source, state: data.state });
          for (const instrument of activeTrades()) bars.liveStopped(instrument, data.ts);
        } else if (previous !== undefined && previous !== 'connected' && data.state === 'connected') {
          // 重連：這個來源的每一檔換世代，K 棒從第一筆即時成交開始交接。
          log?.info('core.source-reconnected', { source: data.source });
          const subscribed = new Set(subscriptions.units().map((u) => u.instrument));
          bus.renewWhere((stream) => subscribed.has(stream.split('|')[1] ?? ''));
          for (const instrument of activeTrades()) bars.liveStarted(instrument, data.ts);
        }
        break;
      }
      default:
        bus.publish(data);
    }
  };

  adapter = options.createAdapter(onData);

  const snapshots = createSnapshotStore({
    source: adapter.source,
    venue,
    adapter: { snapshots: (ids) => adapter.snapshots(ids) },
    get scheduler() { return scheduler!; },
    publish: (snapshot) => bus.publish(snapshot),
    persist: (day, list) => storage.saveSnapshots(day, list),
    onVersion(version) {
      if (snapshots.all().some((s) => s.volume > 0)) marketSeen = true;
      bus.broadcast('snapshot.version', { version });
    },
    log,
  });

  const watchlist = createWatchlistService({
    storage,
    systemNow,
    log,
    onInstruments(list) {
      subscriptions.setWatchlistOrder(list);
      subscriptions.setDemand(WATCHLIST_DEVICE, 'watchlist', list);
    },
  });

  const sessionAt = (day: TradingDay, minute: number) => localToMicros(venue, day, Math.floor(minute / 60), minute % 60);

  /**
   * 當天的商品資料與參考價：market.sqlite 裡有這一天的就用（重開不再查一次；查詢停掉的那天重開也有參考價，
   * 自選股的列照樣用即時的成交更新），沒有才向來源查，查到了存起來。
   */
  const loadInstruments = async (day: TradingDay) => {
    let value = await storage.loadInstruments(day).catch((error: unknown) => { log?.error('core.instruments-cache-failed', error); return undefined; });
    if (value) log?.info('core.instruments-cached', { instruments: value.instruments.length });
    else {
      const outcome = await scheduler!.request<{ instruments: Instrument[]; days: InstrumentDay[] }>({
        kind: 'instrument.list', key: `instrument.list|${day}`, estimateBytes: 2_000_000, expectData: true,
        isEmpty: (v) => v.instruments.length === 0,
        run: () => adapter.instruments(),
      });
      if (!outcome.ok) {
        log?.warn('core.instruments-failed', { reason: outcome.reason, code: outcome.code });
        return;
      }
      value = { instruments: outcome.value.instruments, days: outcome.value.days.filter((d) => d.tradingDay === day) };
      // 參考價是空的（來源還沒換成這一天的）不存：重開時再查一次，不整天沿用沒有參考價的那一份。
      if (value.days.length) storage.saveInstruments(day, value).catch((error: unknown) => log?.error('core.instruments-cache-failed', error));
    }
    for (const instrument of value.instruments) instruments.set(instrument.instrument, instrument);
    days = value.days;
  };

  /** 換到這個交易日。 */
  const rollover = async (day: TradingDay, now: Micros) => {
    const first = tradingDay === undefined;
    tradingDay = day;
    log?.info('core.rollover', { tradingDay: day });
    // 換世代：裝置佇列裡前一天還沒送出的一律丟掉。
    if (!first) bus.renewWhere(() => true);
    bars.reset(day);
    backfilling.clear();
    retryAt.clear();
    noIntraday.clear();
    dailyWritten.clear();
    afterCloseTries.clear();
    marketSeen = false;
    if (scheduler) await scheduler.newTradingDay(day);
    else {
      scheduler = createScheduler({
        source: adapter.source, systemNow, timers, tradingDay: day, usage: () => adapter.usage(), log,
        ...(options.schedulerLimits ? { limits: options.schedulerLimits } : {}),
        halts: {
          load: () => storage.loadHalt(adapter.source),
          save: (state) => storage.saveHalt(state),
          clear: () => storage.clearHalt(adapter.source),
        },
        ledger: { load: () => storage.loadLedger(adapter.source), save: (ledger) => storage.saveLedger(ledger) },
      });
      await scheduler.start();
    }
    await loadInstruments(day);
    snapshots.reset(day, days);
    snapshots.setInstruments([...instruments.keys()].sort());
    // 同一個時段裡重開：先用存起來的那一份（這個時段不再查）。
    snapshots.restore(await storage.loadSnapshots(day).catch((error: unknown) => { log?.error('core.snapshots-cache-failed', error); return []; }));
    if (snapshots.all().some((s) => s.volume > 0)) marketSeen = true;
    // 訂著的那幾檔：K 棒從現在開始收（盤中才開始的有交接）。
    for (const instrument of activeTrades()) bars.liveStarted(instrument, now);
  };

  /** 重開：水位與還沒補好的缺口帶回來。 */
  const resume = async () => {
    if (tradingDay === undefined) return;
    const dayStart = localToMicros(venue, tradingDay);
    const dayEnd = dayStart + 24 * 3600 * 1_000_000;
    for (const mark of await storage.watermarks()) {
      if (mark.interval === '1m' && mark.lastStart >= dayStart && mark.lastStart < dayEnd) bars.resumeAfter(mark.instrument, mark.lastStart);
    }
    for (const gap of await storage.openGaps()) {
      if (gap.interval === '1m' && gap.tradingDay === tradingDay) bars.addPending(gap);
    }
  };

  const isViewing = (instrument: InstrumentId) => {
    for (const set of viewing.values()) if (set.has(instrument)) return true;
    return false;
  };

  const backfill = (now: Micros) => {
    if (!scheduler || scheduler.halted || tradingDay === undefined) return;
    const day = tradingDay;
    const afterClose = now >= sessionAt(day, AFTER_CLOSE_LIMIT) + grace;
    for (const range of bars.readyBackfills(now)) {
      const instrument = range.instrument;
      if (backfilling.has(instrument) || (retryAt.get(instrument) ?? -Infinity) > systemNow()) continue;
      // 盤中只補正在看的那一檔，每檔每天最多 1 次；其餘的收盤後補，每檔最多查 AFTER_CLOSE_TRIES 次。
      if (!afterClose && (!isViewing(instrument) || noIntraday.has(instrument))) continue;
      if (afterClose && (afterCloseTries.get(instrument) ?? 0) >= AFTER_CLOSE_TRIES) continue;
      backfilling.add(instrument);
      const volume = snapshots.get(instrument)?.volume ?? 0;
      void scheduler.request<Bar[]>({
        kind: 'history.bar', key: `history.bar|${instrument}|${day}`, estimateBytes: HISTORY_BYTES,
        ...(afterClose ? {} : { intradayBackfill: instrument }),
        // 今天有成交的才「該有資料」：一整天都沒成交的回空不算來源出問題。
        expectData: volume > 0,
        isEmpty: (value) => value.length === 0,
        run: () => adapter.historyBars({ instrument, interval: '1m', start: day, end: day }),
      }).then((outcome) => {
        if (bars.tradingDay !== day) return;
        // 真的查了（有結果或查詢失敗）才算一次；預算不夠、停掉的沒有查。
        if (afterClose && (outcome.ok || outcome.reason === 'failed')) {
          const tries = (afterCloseTries.get(instrument) ?? 0) + 1;
          afterCloseTries.set(instrument, tries);
          if (tries >= AFTER_CLOSE_TRIES && (!outcome.ok || bars.pending(instrument))) log?.warn('core.backfill-gave-up', { instrument, tries });
        }
        if (outcome.ok) {
          const replaced = bars.applyHistory(range, outcome.value);
          log?.info('core.backfilled', { minutes: replaced, intraday: !afterClose, complete: !bars.pending(instrument) });
          // 還沒補齊（來源的歷史 K 還沒更新到那裡）：隔一段時間再查。
          if (bars.pending(instrument)) retryAt.set(instrument, systemNow() + BACKFILL_RETRY_MICROS);
        } else if (outcome.reason === 'backfillUsed') {
          noIntraday.add(instrument);
        } else if (afterClose && outcome.reason === 'budget') {
          // 收盤後今天的次數或流量用完了：今天不會再有（隔一個交易日帳才歸零），不再試，只記一行。缺口留著。
          afterCloseTries.set(instrument, AFTER_CLOSE_TRIES);
          log?.warn('core.backfill-gave-up', { instrument, reason: outcome.reason, code: outcome.code });
        } else {
          if (outcome.reason === 'budget') noIntraday.add(instrument);
          retryAt.set(instrument, systemNow() + BACKFILL_RETRY_MICROS);
          log?.warn('core.backfill-skipped', { instrument, reason: outcome.reason, code: outcome.code, intraday: !afterClose });
        }
      }).finally(() => backfilling.delete(instrument));
    }
  };

  /**
   * 收盤之後，整天的 1 分 K 都齊了的那幾檔寫一根日 K：收盤時缺的那一段都記成缺口了（bars.closed），缺口都補好了（沒有 pending），
   * 才從資料庫讀整天的 1 分 K 合（重開之前寫進去的也算）。補不齊的那幾檔今天不寫（留給 30 天的回補）。
   */
  const writeDailyBars = (now: Micros) => {
    if (tradingDay === undefined || now < sessionAt(tradingDay, AFTER_CLOSE_LIMIT) + grace) return;
    const day = tradingDay;
    for (const instrument of bars.instruments()) {
      if (dailyWritten.has(instrument) || dailyWriting.has(instrument) || backfilling.has(instrument)) continue;
      if (!bars.closed(instrument) || bars.pending(instrument)) continue;
      dailyWriting.add(instrument);
      void (async () => {
        // 補上的 1 分 K 先寫進去，再讀整天的。
        await storage.flush();
        const from = localToMicros(venue, day);
        const { bars: minutes, truncated } = await storage.readBars({ instrument, interval: '1m', from, to: from + 24 * 3600 * 1_000_000 });
        // 讀的這段時間又多了要補的，或換日了：下一次再合。
        if (tradingDay !== day || bars.pending(instrument) || truncated) return;
        dailyWritten.add(instrument);
        const [daily] = mergeBars(minutes, '1d');
        if (!daily) return;
        const bar: Bar = { ...daily, source: 'core', final: true };
        if (minutes.some((b) => b.incomplete)) bar.incomplete = true;
        storage.enqueueBars([{ table: 'bar', bar }]);
        // 之前丟掉的那一根（日 K 的缺口）這次寫進去了。
        storage.resolveGaps([{ instrument, interval: '1d', tradingDay: day, from: bar.start, to: bar.start, reason: 'queue' }]);
        bus.publish(bar);
      })().catch((error: unknown) => {
        // 讀不到：今天不再試（不然每次 tick 都再試一次），留給 30 天的回補。換日了就不記（新的一天照樣寫）。
        if (tradingDay === day) dailyWritten.add(instrument);
        log?.error('core.daily-failed', error, { instrument });
      }).finally(() => dailyWriting.delete(instrument));
    }
  };

  const updateMarketState = (now: Micros) => {
    let next: MarketState = 'normal';
    const today = localParts(now, venue).day;
    if (calendar.isTradingDay(venue, today) === false) next = 'closed';
    else if (tradingDay === today && !marketSeen && now >= sessionAt(today, NO_DATA_MINUTE) && now < sessionAt(today, AFTER_CLOSE_LIMIT)) {
      next = sourceState !== undefined && sourceState !== 'connected' ? 'sourceDown' : 'unknown';
    }
    if (next !== marketState) {
      marketState = next;
      log?.info('core.market-state', { state: next });
      bus.broadcast('market.state', { state: next });
    }
  };

  const tick = async () => {
    if (stopped || tradingDay === undefined) return;
    if (rolling) { await rolling; return; }
    const now = clock.now();
    const day = calendar.tradingDayAt(venue, now);
    if (day > tradingDay) {
      rolling = rollover(day, now).finally(() => { rolling = undefined; });
      await rolling;
    }
    bars.tick(now);
    snapshots.tick(now);
    subscriptions.tick();
    const system = systemNow();
    if (system - lastSnapshotFlush >= SNAPSHOT_FLUSH_MICROS) { snapshots.flush(); lastSnapshotFlush = system; }
    backfill(now);
    writeDailyBars(now);
    updateMarketState(now);
  };

  return {
    bus, bars, snapshots, subscriptions, watchlist,
    get adapter() { return adapter; },
    get scheduler() { return scheduler!; },
    get tradingDay() { return tradingDay; },

    async start() {
      const now = clock.now();
      log?.info('core.start', { bootId: bus.bootId, source: adapter.source });
      // 每一步之後看一次：啟動到一半就關機時（收到結束的訊號），stop() 做完之後不再往下（不再啟動轉接器、不裝計時器）。
      await rollover(calendar.tradingDayAt(venue, now), now);
      if (stopped) return;
      await resume();
      if (stopped) return;
      await watchlist.load();
      if (stopped) return;
      // 啟動時刷新一次（算在現在這個時段裡；重開時這個時段已經刷新過就用存起來的那一份）。
      await snapshots.refresh(now);
      if (stopped) return;
      adapter.start();
      if (options.autoTick) {
        tickTimer = setInterval(() => { void tick().catch((error: unknown) => log?.error('core.tick-failed', error)); }, 50);
        tickTimer.unref?.();
      }
    },

    tick,

    setDemand(device, purpose, list) {
      if (purpose === 'viewing') viewing.set(device, new Set(list));
      subscriptions.setDemand(device, purpose, list);
    },
    removeDevice(device) {
      viewing.delete(device);
      subscriptions.removeDevice(device);
    },
    streamsFor(purpose, instrument) {
      if (purpose === 'watchlist') return [`snapshot|${instrument}|regular`];
      return [`snapshot|${instrument}|regular`, `book|${instrument}|regular`, `trade|${instrument}|regular`, `bar|${instrument}|regular|1m`];
    },
    mode: (instrument) => subscriptions.mode(instrument),
    instrument: (id) => instruments.get(id),

    status: () => ({
      bootId: bus.bootId, tradingDay, market: marketState, source: sourceState, scheduler: scheduler?.status(),
      lateBars: bars.lateCount, storage: storage.stats(), snapshotRefreshes: snapshots.refreshCount,
    }),

    async stop() {
      if (stopped) return;
      stopped = true;
      if (tickTimer) clearInterval(tickTimer);
      adapter.stop();
      // 排程器先停：排著的與之後進來的查詢都回失敗，刷新到一半的快照與換日就不再等新的查詢。
      scheduler?.stop();
      // 每一件最多等 STOP_WAIT_MS：已經送出去、來源一直不回的查詢不會讓關機卡住。
      const waits: [string, () => Promise<unknown> | undefined][] = [['rollover', () => rolling], ['snapshots', () => snapshots.idle()], ['subscriptions', () => subscriptions.stop()]];
      for (const [what, start] of waits) {
        const promise = start();
        if (promise && !(await waitAtMost(promise, STOP_WAIT_MS))) log?.warn('core.stop-timeout', { what });
      }
      // 背景執行緒當掉之後關不乾淨：照樣往下（log 寫一行）。
      await storage.close().catch((error: unknown) => log?.error('core.storage-close-failed', error));
      log?.info('core.stopped');
    },
  };
}

