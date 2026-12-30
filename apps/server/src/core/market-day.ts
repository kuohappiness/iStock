// 一個市場的「市場日」（docs/tasks/taifex-futures.md〈第 1 段的介面〉，1b）：這個市場的交易日、商品與參考價、K 棒、快照、日 K、
// 回補與市場狀態都在這裡，每個市場一份；換日只動自己那一份，互不等。來源的連線、訂閱名額、查詢的帳、自選股、到價提醒是全部市場
// 共用的，在 core.ts。這裡的規則（換日、回補、日 K、除權息、參考價重查）寫在 core.ts 檔頭。
// 臨時休市（dayChanged）：夜盤算下一個交易日，休市常常在夜盤開始之後才宣布，那一晚要改算進再下一個交易日。手上的成交、K 棒、快照、
// 提醒的邊都不清掉，只改日期；已經寫進資料庫的 1 分 K 與缺口一起改。取消標記（標錯了）照同一條路改回來。
import { addDays, kindRules, localParts, localToMicros, marketOf, MICROS_PER_MINUTE, parseInstrumentId, tickRule } from '@istock/model';
import type { MarketDayInfo } from '@istock/model';
import type { Adapter, AdapterDetails, Bar, CatalogEntry, CorporateAction, DetailRequest, Instrument, InstrumentDay, InstrumentId, MarketData, Micros, SessionTime, Snapshot, SourceStatus, Trade, TradingDay, Venue } from '@istock/sdk';
import type { AlertService } from './alerts.ts';
import { createBarSynthesizer } from './bars.ts';
import type { Backfill, BarSynthesizer, GapRange } from './bars.ts';
import type { Bus } from './bus.ts';
import { openedAt, stageOf } from './calendar.ts';
import type { TradingCalendar } from './calendar.ts';
import { createCatalog, instrumentInfo } from './catalog.ts';
import type { Catalog } from './catalog.ts';
import { dailyFromMinutes } from './daily.ts';
import type { Logger } from './log.ts';
import type { QueryOutcome, Scheduler } from './scheduler.ts';
import { createSnapshotStore } from './snapshots.ts';
import type { SnapshotBook, SnapshotStore } from './snapshots.ts';
import type { BarRow, GapRecord, InstrumentCache, Watermark } from '../storage/market-db.ts';
import type { Storage } from '../storage/storage.ts';

/** 💡 開盤之後這麼久都沒有開盤的資料，狀態是「市場狀態不明」。 */
const NO_DATA_AFTER = 10 * MICROS_PER_MINUTE;
/** 換日途中快照與提醒最多先記幾筆（清單查很久時，不把記憶體吃光）；丟掉的由累計量與下一次刷新補回來。 */
const HELD_LIMIT = 200_000;
/** 成交的時間比行情時鐘早到多久以內算是電腦的時鐘慢了一點；再多就是來源的時間壞了。 */
const CLOCK_BEHIND = MICROS_PER_MINUTE;
/** 💡 回補失敗、或來源的歷史 K 還沒更新到那裡時，隔多久再試（系統時鐘，微秒）；同一檔連續沒補齊就每次加倍，一檔補不回來時不會很快用完一天的次數。 */
const BACKFILL_RETRY_MICROS = 60 * 1_000_000;
const BACKFILL_RETRY_MAX_MICROS = 16 * BACKFILL_RETRY_MICROS;
/** 💡 接上之後這麼久還沒有新的成交（冷門股）：次數不多時也先補一次，不等到有成交。 */
const QUIET_MICROS = 2 * MICROS_PER_MINUTE;
/** 收盤後同一檔最多真的查幾次歷史 K（查到了卻還沒補齊、或查詢失敗都算一次）；之後留給 30 天的回補（backlog）。 */
const AFTER_CLOSE_TRIES = 2;
/** 💡 重新連上時沒查成的從頭算（上面那 2 次），但同一檔收盤後一天最多真的送幾次：一直斷線重連時不會把每日流量用完。 */
const AFTER_CLOSE_DAILY = 10;
/** 一檔一天的 1 分 K 歷史，估計的流量（位元組）。 */
const HISTORY_BYTES = 270 * 250;
/** 💡 有盤外時段的市場補一檔今天的，回來的是台股的幾倍：一天最多 1,380 根，而且要從前一個日曆日查起。 */
const EXTENDED_DAY_FACTOR = 10;
/** 💡 日 K 每批幾根（每批等寫完再排下一批）。 */
const DAILY_BATCH = 1_000;
/** 💡 重開時往前找幾天有沒有記在休市日上的 1 分 K（事後才補進休市日表的；adopt）。 */
const ADOPT_DAYS = 90;
/** 日 K 連續幾輪一根都沒寫進去就不再試（缺口留著）。 */
const DAILY_TRIES = 3;
/** 💡 快照推給裝置，每檔每秒最多 4 次。 */
const SNAPSHOT_FLUSH_MICROS = 250_000;
/** 商品清單查不到時，多久再查（毫秒；每次加倍，最多 5 分鐘）。 */
const INSTRUMENTS_RETRY_MS = 30_000;
const INSTRUMENTS_RETRY_MAX_MS = 300_000;
/** 主要市場以外的：每查一次都算一整份清單的流量，一直查不到時不能吃掉主要市場的。 */
const OTHER_INSTRUMENTS_RETRY_MAX_MS = 30 * 60_000;
/**
 * 清單有了、當天的參考價還沒有（換日時來源的商品資料還是前一天的：換日那一刻的 shioaji 是這樣，之後會不會自己換 💡 還不知道，〈平台事實〉）：
 * 開盤前請轉接器重新登入一次（relogin，一天成功一次，條件見 askRelogin），再前 REFERENCES_FAST_TRIES 次每 10 分鐘再查，之後每 30 分鐘，到收盤為止
 * （一天最多十幾次，每次照清單的流量記帳）。
 */
const REFERENCES_RETRY_MS = 10 * 60_000;
const REFERENCES_SLOW_RETRY_MS = 30 * 60_000;
/** 💡 清單留在伺服器的市場，一次最多查幾檔的商品資料（換日時也是）；多的接著查。 */
const LOOKUP_BATCH = 100;
const REFERENCES_FAST_TRIES = 6;
/** 今天的參考價至少要有來源給的（有日期的）幾成才算換好了。 */
const REFERENCES_COMPLETE = 0.9;

/** 換日前記憶體裡的快照（前一天的）：看參考價有沒有變用。 */
type PreviousSnapshots = ReadonlyMap<InstrumentId, { tradingDay: TradingDay; volume: number; last?: number | undefined }>;

/** 核心自己帶到新的一天的參考價（有盤外時段的市場，見 carry 與 earlyDays）寫的來源：不算來源給的，還是要問。 */
const CARRIED = 'core';
/** 看過公司行動的紀錄留幾天；更早的靠交易所的事件表。 */
const ACTION_CHECK_DAYS = 5;

export type ActionCheck = 'compared' | 'unsure';

export type MarketState = 'normal' | 'closed' | 'unknown' | 'sourceDown';

/** 一個市場的現況（status 用）。 */
export interface MarketDayStatus {
  tradingDay: TradingDay | undefined;
  market: MarketState;
  lateBars: number;
  snapshotRefreshes: number;
  /** 商品清單有幾檔（0 是還沒查到）。 */
  instruments: number;
  /** 商品清單最後一次查不到的原因；查到了就沒有。 */
  instrumentsFailure: { reason: string; code: string | undefined; message?: string | undefined } | undefined;
  /** 清單有了、今天的參考價還沒拿到：再查了幾次、是不是已經不再查（收盤了）；拿到了就沒有。 */
  referencesMissing?: { tries: number; gaveUp: boolean } | undefined;
}

/** 市場日要用到的、全部市場共用的東西。 */
export interface MarketDayDeps {
  venue: Venue;
  /** 快取用的名稱（市場規則的 id）；主要市場沒有，存法和只有一個市場時一樣。 */
  cacheId?: string | undefined;
  calendar: TradingCalendar;
  storage: Storage;
  bus: Bus;
  log: Logger | undefined;
  systemNow: () => Micros;
  now: () => Micros;
  grace: Micros;
  readonly adapter: Adapter;
  readonly alerts: AlertService;
  /** 查詢的排程：全部市場共用一份；第一次換日之後才有。 */
  readonly scheduler: Scheduler | undefined;
  readonly sourceState: SourceStatus['state'] | undefined;
  /** 來源接上（或電腦醒來）之後收到過新的資料了。 */
  readonly flowing: boolean;
  readonly stopped: boolean;
  /** 這一檔歸不歸這個市場。 */
  owns(instrument: InstrumentId): boolean;
  /** 這個市場訂到即時成交的那幾檔。 */
  activeTrades(): InstrumentId[];
  /** 這一檔從什麼時候起沒有斷過（來源連上、訂到，兩者裡晚的）。 */
  liveSince(instrument: InstrumentId): Micros;
  /** 任何一台裝置正在看的那幾檔（全部市場的）。 */
  viewed(): InstrumentId[];
  /** 儲存關了（關機等不到的背景工作回來時看）。 */
  readonly closed: boolean;
  /** 收到資料時看電腦有沒有睡著過。 */
  noteSleep(): void;
  /** 別的市場現在在盤中。 */
  othersOpen(now: Micros): boolean;
  /** 查一次整份商品清單（全部市場的）。retry：重查（清單或參考價還沒有），一定再問來源；啟動與換日的可以和別的市場用同一份。expectData：回空算來源出問題。 */
  queryInstruments(retry: boolean, expectData: boolean): Promise<QueryOutcome<InstrumentCache>>;
  /** 清單留在伺服器的市場（說明書的 listing 是 search）：整個市場只有代號與交易所的清單、指定那幾檔的商品資料。 */
  queryCatalog(venue: Venue): Promise<QueryOutcome<CatalogEntry[]>>;
  queryDetails(instruments: readonly DetailRequest[]): Promise<QueryOutcome<AdapterDetails>>;
  /** 有人要的那幾檔（自選股、到價提醒、正在看與最近看過的）裡這個市場的。 */
  demanded(): InstrumentId[];
  /** 換日的一開始（還沒清掉前一天的）：first 是啟動後的第一次。 */
  dayStarting(day: TradingDay, first: boolean): void;
  /** 同一個交易日改了日期：帳上這個市場那一格跟著改。 */
  reassignBook(day: TradingDay): Promise<void>;
  /** 換日：來源那邊的帳換好、可以查詢了才回來。 */
  bookDay(day: TradingDay): Promise<void>;
  /** 同一個交易日改了日期（臨時休市）：換世代（只有自己的資料流）、到價提醒跟著改。 */
  dayReassigned(from: TradingDay, to: TradingDay): void;
  /** 換日做完了（參考價不一定拿到）。 */
  dayReady(first: boolean): void;
  /** 告訴連著的裝置重新拿清單與快照。 */
  announce(): void;
  /** 市場狀態變了。 */
  onState(state: MarketState): void;
  /** 全市場快照有新版。 */
  onVersion(fresh: ReadonlyMap<InstrumentId, Micros>): void;
}

export type MarketDay = ReturnType<typeof createMarketDay>;

export function createMarketDay(deps: MarketDayDeps) {
  const { venue, calendar, storage, bus, log, systemNow, grace } = deps;
  const primary = deps.cacheId === undefined;
  /** 這個市場的時段與交易日（含使用者標的臨時休市）。 */
  const market = calendar.days(venue);
  const lastSession = (day: TradingDay) => market.sessions(day).at(-1)!;
  /** 有開在前一個交易日晚上的時段：臨時休市會改變那一晚算哪一天。台股沒有，標記之後只是那一天不換日。 */
  const nights = marketOf(venue).sessions.some((s) => s.previous);
  /** 夜盤開在前一個日曆日（美股）：隔天標了臨時休市，那一晚不屬於任何一天，不改算進別的交易日（見 dayChanged）。 */
  const voidNights = marketOf(venue).sessions.some((s) => s.dayBefore);
  /** 一天有好幾段：日 K 由當天的 1 分 K 合（writeMinuteDaily），不用收盤後那一份快照。 */
  const dailyFromBars = marketOf(venue).sessions.length > 1;

  /** 查過商品資料的；清單留在伺服器的市場只有有人要的那幾檔。 */
  const instruments = new Map<InstrumentId, Instrument>();
  /** 清單留在伺服器的市場才有。 */
  const catalog: Catalog | undefined = marketOf(venue).rules.listing === 'search'
    ? createCatalog({ venue, storage, query: deps.queryCatalog, systemNow, log }) : undefined;
  /** 這一檔的商品資料；清單留在伺服器的市場，還沒查過的是暫時的（名稱就是代號）。 */
  const known = (id: InstrumentId): Instrument | undefined => instruments.get(id) ?? catalog?.provisional(id);
  let days: InstrumentDay[] = [];
  let tradingDay: TradingDay | undefined;
  /** 換到（或改算到）這個交易日時它的那幾段：臨時休市改了時段之後，用第一段的開盤看手上這一天現在算哪一天。 */
  let entered: readonly SessionTime[] = [];
  /** 商品清單最後一次查不到的原因（查到了就清掉；status 印出來）。 */
  let instrumentsFailure: { reason: string; code: string | undefined; message?: string | undefined } | undefined;
  let instrumentsRetryMs = INSTRUMENTS_RETRY_MS;
  let nextInstrumentsAt = 0;
  let instrumentsRetrying: Promise<void> | undefined;
  /**
   * 今天的參考價還沒拿到（清單有了）：再查了幾次、下一次的時間（系統時鐘；Infinity 是不再查），和換日前記憶體裡的快照
   * （拿到之後看除權息用）。拿到了、換日或清單還沒有時是 undefined。
   */
  let referencesPending: { day: TradingDay; tries: number; nextAt: number; previous: PreviousSnapshots } | undefined;
  let referencesRetrying: Promise<void> | undefined;
  /** 還可以請轉接器重新登入的那一天（換日時設、重新登入了就清掉；開機那一天不設）。 */
  let reloginDay: TradingDay | undefined;
  /** 最後一次查清單時，今天的參考價只有一部分（來源換到一半）。 */
  let referencesPartial = false;
  /** 最後一次查的清單裡沒有這個市場的商品。 */
  let noneListed = false;
  /** 這一天的清單問到了，快照與到價提醒也換成這一天的了（前一天的清單還留著的不算）。 */
  let preparedDay: TradingDay | undefined;
  /**
   * 臨時休市讓手上這一天的時段變了幾次：改之前送出去的查詢與讀取都不算（日期的字串可能一樣）。和手上這一天無關的休市日不加：
   * 正在查的照用，不白白用掉盤中的次數。
   */
  let sessionsEpoch = 0;
  /** 休市日改過幾次（不管哪一天）：資料庫的改到一半又改了，看這個。 */
  let closedChanges = 0;
  /** 已經把起點記進資料庫、休市日還沒真的改的有幾個（expectChange）。 */
  let expected = 0;
  /** 這一次換日前記憶體裡的快照：清單換日時查不到、之後才查到時，看除權息用。 */
  let dayPrevious: PreviousSnapshots = new Map();
  /** 最近幾天，用參考價看過有沒有公司行動的：compared 比過了（不一樣的已經存成事件），unsure 有參考價、前一天沒成交所以沒比。庫存的損益要看（../accounting/holdings.ts）。 */
  const actionChecks = new Map<TradingDay, { compared: Set<InstrumentId>; unsure: Set<InstrumentId> }>();
  let actionChecksRevision = 0;
  /** 當天每一檔的參考價與漲跌停（到價提醒用）。 */
  let dayOf = new Map<InstrumentId, InstrumentDay>();
  let marketSeen = false;
  let marketState: MarketState = 'normal';
  let lastSnapshotFlush = -Infinity;
  let rolling: Promise<void> | undefined;
  /** 正在回補的那一次：換日清掉之後，前一次的回來時不會刪掉後一次的。 */
  const backfilling = new Map<InstrumentId, symbol>();
  /** 等下一次再試（連續幾次沒補齊；補齊了、重新接上就重來）、今天盤中已經不能補的。 */
  const retries = new Map<InstrumentId, { at: Micros; times: number }>();
  const noIntraday = new Set<InstrumentId>();
  /** 來源接上過幾次（電腦醒來也算）：看一次查詢是不是接上之前送出的。 */
  let connections = 0;
  let reconnectedAt = -Infinity;
  /** 日 K：收盤後那一份拿到了的交易日、還沒寫進去的那幾檔、正在寫的那一輪、連續幾輪一根都沒寫進去。 */
  let closingDay: TradingDay | undefined;
  const dailyTodo = new Set<InstrumentId>();
  let dailyRunning: Promise<void> | undefined;
  let dailyStalls = 0;
  /** 日 K 由 1 分 K 合的市場：今天合好的、連續幾輪寫不進去。 */
  const dailyDone = new Set<InstrumentId>();
  let dailyFailures = 0;
  /**
   * 收盤後真的查過歷史 K 的：tries 最多 AFTER_CLOSE_TRIES；最後一次沒查成的（failed，多半是斷著），來源重新連上時從頭算，不然斷到
   * 收盤後才接回的當天不會再補；sent 是今天總共送了幾次，不重算。
   */
  const afterClosed = new Map<InstrumentId, { tries: number; failed: boolean; sent: number }>();

  /** 等的期間換了日，或已經關機：這一天的不再往下做。 */
  const gone = (day: TradingDay) => deps.closed || tradingDay !== day;

  const toGapRecord = (gap: GapRange, reason: GapRecord['reason']): GapRecord => ({ ...gap, interval: '1m', reason });

  /** 指數（docs/tasks/market-index.md）：推播可能只有價格（量 0），有沒有成交改看價格；1 分 K 的量與成交金額用累計的差。 */
  const isIndex = (id: InstrumentId) => instruments.get(id)?.kind === 'index';
  /** 這一檔的種類在市場規則裡的那一份（交易單位、契約乘數、有沒有除權息）。 */
  const kindOf = (id: InstrumentId) => {
    const instrument = instruments.get(id);
    return instrument && kindRules(instrument.venue, instrument.kind);
  };
  /** 今天開盤了：有盤外時段的市場看正規盤。 */
  const openedToday = (s: Snapshot) => (market.hasExtended ? s.regularLast !== undefined : s.volume > 0);
  /** 這一份快照裡今天有成交：股票看量，指數看有沒有成交價。 */
  const traded = (s: Snapshot) => s.volume > 0 || (isIndex(s.instrument) && s.last !== undefined && s.last > 0);

  /** 連商品清單都沒有時：清單留在伺服器的市場照股票的升降單位（美股 4 位），別的照台股。 */
  const decimals = catalog ? tickRule(marketOf(venue).rules.kinds.stock!.tickRule).decimals : 2;
  const bars = createBarSynthesizer({
    priceDecimals: (id) => known(id)?.priceDecimals ?? decimals,
    isIndex,
    partialTrades: marketOf(venue).rules.partialTrades === true,
    graceMicros: grace,
    days: (v) => calendar.days(v),
    multiplier: (id) => kindOf(id)?.multiplier ?? 1,
    events: {
      onBar(bar, change) {
        bus.publish(bar);
        if (change === 'forming') return;
        storage.enqueueBars([{ table: 'bar', bar }]);
        // 收盤後才改的（晚到的成交、歷史 K 補上的）：日 K 重合。
        dailyDone.delete(bar.instrument);
      },
      onLiveBar(bar) { storage.enqueueBars([{ table: 'bar_live', bar }]); },
      onGap(gap) { storage.recordGaps([toGapRecord(gap, 'handoff')]); },
      onGapResolved(gap) {
        storage.resolveGaps([toGapRecord(gap, 'handoff'), toGapRecord(gap, 'queue')]);
      },
    },
  });

  /** 寫入的佇列滿了丟掉的（見 core.ts）：1 分 K 等歷史 K 補，收盤那一份的日 K 重寫。 */
  const dropped = (gap: GapRecord) => {
    // 臨時休市之前排進佇列的，日期還是舊的。
    if (gap.interval === '1m') bars.addPending(nights ? { ...gap, tradingDay: market.tradingDayOf(gap.from) } : gap);
    else if (gap.interval === '1d' && gap.tradingDay === closingDay) dailyTodo.add(gap.instrument);
  };

  /** 換日的那一刻就開盤（第一段沒有開盤前）：成交會和換日一起到。 */
  const startsAtOpen = (day: TradingDay) => market.startsAt(day) === market.sessions(day)[0]!.start;
  /** 有這種時段的市場才要看每一筆（台股 08:00 換日、09:00 開盤，不用）。 */
  const switchesAtOpen = marketOf(venue).sessions.some((s) => s.preopen === undefined);
  /** 換日前就丟掉過「明天的」成交的那幾檔（見 enterDay）。 */
  const missed = new Set<InstrumentId>();
  /**
   * 開始收這一檔的即時成交。來源沒連上時訂到了也收不到，不算在收：馬上記成停了，缺口留到說連上時一起算。不然斷著的時候走過收盤，
   * 會當成整天都收齊了；說連上時再開始一次，也看不出前面收到哪裡。
   */
  const liveStarted = (instrument: InstrumentId, at: Micros) => {
    bars.liveStarted(instrument, at);
    if (deps.sourceState !== undefined && deps.sourceState !== 'connected') bars.liveStopped(instrument, at);
  };

  const liveAt = (instrument: InstrumentId, ts: Micros) => !missed.has(instrument) && deps.liveSince(instrument) <= ts;

  /** 換日途中（還沒有參考價）收到的成交與五檔：快照與到價提醒換好再補。applied 是快照已經算過、只剩提醒的。 */
  const held: { data: MarketData; applied: boolean }[] = [];
  const releaseHeld = () => {
    for (const { data, applied } of held.splice(0)) {
      if (deps.stopped) return;
      if (!applied) applyToSnapshot(data);
      else if (data.type === 'trade') alertOn(data);
    }
  };
  /** 到價提醒在收到成交的那一刻判斷（快照的高低已經含這一筆，補查的基準用）。 */
  const alertOn = (trade: Trade) => deps.alerts.onTrade(trade);
  const applyToSnapshot = (data: MarketData) => {
    if (data.type === 'trade') {
      snapshots.applyTrade(data);
      alertOn(data);
    } else if (data.type === 'book') snapshots.applyBook(data);
  };

  /** 開始換日。前一個還沒換好又要換（電腦睡過頭）：前一個查完發現已經不是那一天就停下來，不擋後面的。 */
  const startRollover = (day: TradingDay, now: Micros, saved = true): Promise<void> => {
    held.length = 0;
    return roll(rollover(day, now, saved));
  };
  const roll = (work: Promise<void>): Promise<void> => {
    const current: Promise<void> = work.finally(() => {
      if (rolling !== current) return;
      rolling = undefined;
      applyOffered();
      releaseHeld();
    });
    rolling = current;
    return current;
  };

  /**
   * 換日就開盤的市場，成交與五檔先過這一關：新的一天的第一筆讓核心馬上換日。回傳要不要處理。
   * 不用的：前一天晚到的（那天的快照與 K 棒已經清掉了）、休市日來源照樣推來的、時間比現在晚很多的（來源的時間壞了）。
   */
  const enterDay = (data: Extract<MarketData, { type: 'trade' | 'book' }>): boolean => {
    deps.noteSleep();
    const day = (data.type === 'trade' ? market.place(data) : market.at(data.ts))?.tradingDay;
    // 有盤外時段的市場：不屬於任何一段的（隔天標了臨時休市的那一晚）不收，不能算進今天的最新價。
    if (day === undefined) return !market.hasExtended;
    if (day === tradingDay) return true;
    if (day < tradingDay! || !market.isOpen(day)) return false;
    if (data.ts > deps.now() + CLOCK_BEHIND) {
      // 也可能是電腦的時鐘慢太多、真的開盤了：這一檔換日時當成沒在收，第一根等歷史 K。
      if (data.type === 'trade' && !missed.has(data.instrument)) {
        missed.add(data.instrument);
        log?.warn('core.data-ahead', { venue: deps.venue, seconds: Math.round((data.ts - deps.now()) / 1_000_000) });
      }
      return false;
    }
    startRollover(day, deps.now()).catch((error: unknown) => log?.error('core.rollover-failed', error));
    return true;
  };

  const snapshotOf = (data: MarketData) => {
    if (!switchesAtOpen || !rolling) { applyToSnapshot(data); return; }
    // 帶著昨天的收盤換日的那幾檔：快照現在就算；到價提醒等來源的參考價問完，分割那天才不會照沒換的參考價響。
    const applied = (data.type === 'trade' || data.type === 'book') && carried(data.instrument);
    if (applied) {
      if (data.type === 'trade') snapshots.applyTrade(data);
      else { snapshots.applyBook(data); return; }
    }
    if (held.length < HELD_LIMIT) {
      held.push({ data, applied });
      if (held.length === HELD_LIMIT) log?.warn('core.held-full', { tradingDay });
    }
  };

  const snapshotBook = () => (deps.cacheId === undefined ? deps.scheduler! : deps.scheduler!.market(deps.cacheId));
  const snapshots = createSnapshotStore({
    source: deps.adapter.source,
    venue,
    days: market,
    adapter: { snapshots: (ids) => deps.adapter.snapshots(ids) },
    /** 刷新到哪個時段：每個市場在帳裡自己一格（台股 08:00 換日時，夜盤市場的那一格不歸零）。 */
    get scheduler() { return snapshotBook(); },
    mayBeEmpty: !primary,
    publish: (snapshot) => bus.publish(snapshot),
    persist: (day, list) => storage.saveSnapshots(day, list, deps.cacheId),
    onClosing(day, returned) {
      if (day !== tradingDay || dailyFromBars) return;
      closingDay = day;
      dailyStalls = 0;
      // 只寫這一次有回來的那幾檔：少回的那一檔手上是盤中的價量（R4-S3）。
      let missing = 0;
      for (const snapshot of snapshots.all()) {
        if (snapshot.tradingDay !== day || !traded(snapshot)) continue;
        if (returned.has(snapshot.instrument)) dailyTodo.add(snapshot.instrument); else missing++;
      }
      if (missing) log?.warn('core.daily-missing', { instruments: missing });
      writeDaily();
    },
    now: systemNow,
    onVersion(_version, fresh) {
      if (snapshots.all().some(openedToday)) marketSeen = true;
      deps.onVersion(fresh);
    },
    log,
  });

  /** 今天的盤（到價提醒 4c）；還沒換日過是 undefined。 */
  const phaseAt = (now: Micros) => (tradingDay === undefined ? undefined : stageOf(market, tradingDay, now));

  /**
   * 當天的商品資料與參考價：market.sqlite 裡有這一天的就用（重開不再查一次；查詢停掉的那天重開也有參考價，
   * 自選股的列照樣用即時的成交更新），沒有才向來源查，查到了存起來。查回來的是全部市場的，只拿自己的。
   * 回傳這一天的清單問到了沒有（裡面沒有這個市場的商品也算）。
   */
  const loadInstruments = async (day: TradingDay, retry = false): Promise<boolean> => {
    let value = await storage.loadInstruments(day, deps.cacheId).catch((error: unknown) => { log?.error('core.instruments-cache-failed', error); return undefined; });
    if (gone(day)) return false;
    // 舊版存的那一份不分市場：只拿自己的，沒有自己的就當成沒存過。
    if (value) value = { instruments: value.instruments.filter((i) => deps.owns(i.instrument)), days: value.days.filter((d) => deps.owns(d.instrument)) };
    noneListed = false;
    let queried = false;
    if (value?.instruments.length) log?.info('core.instruments-cached', { instruments: value.instruments.length });
    else {
      // 一次最多 LOOKUP_BATCH 檔，剩下的由 lookUp 接著查
      const ids = catalog && deps.demanded().slice(0, LOOKUP_BATCH);
      for (const id of ids ?? []) lookedUp.set(id, systemNow() + INSTRUMENTS_RETRY_MS * 1000);
      // 還沒有人要（開機時自選股還沒讀進來）：不查，之後有人要的由 lookUp 查。
      if (ids && !ids.length) { instrumentsFailure = undefined; referencesPartial = false; return true; }
      const outcome: QueryOutcome<AdapterDetails> = await (ids ? deps.queryDetails(ids.map(request)) : deps.queryInstruments(retry, primary));
      // 查的期間換了日：這一份是前一天的，不用，也不記成今天查不到（換日自己會再查）。
      if (gone(day)) return false;
      if (!outcome.ok) {
        referencesPartial = false;
        log?.warn('core.instruments-failed', { reason: outcome.reason, code: outcome.code, message: outcome.message, retryInMs: instrumentsRetryMs });
        instrumentsFailure = { reason: outcome.reason, code: outcome.code, message: outcome.message };
        return false;
      }
      instrumentsFailure = undefined;
      noteEarly(day, outcome.value.early);
      const listed = outcome.value.instruments.filter((i) => deps.owns(i.instrument));
      const dated = outcome.value.days.filter((d) => deps.owns(d.instrument));
      if (!listed.length) {
        // 清單查得到、裡面沒有這個市場的商品：不照查不到的辦法一直重查整份清單。
        referencesPartial = false;
        noneListed = true;
        nextInstrumentsAt = systemNow() + REFERENCES_SLOW_RETRY_MS * 1000;
        log?.warn('core.instruments-none-listed', { venue, retryInMs: REFERENCES_SLOW_RETRY_MS });
        return true;
      }
      const today = dated.filter((d) => d.tradingDay === day);
      // 清單留在伺服器的市場只查幾檔，一檔停著就不到九成：不算換到一半，有今天的就用，沒有的那幾檔由 lookUp 另外查。
      referencesPartial = !catalog && today.length > 0 && today.length < dated.length * REFERENCES_COMPLETE;
      // 來源剛好換到一半（今天的不到有日期的九成）：當成還沒換好，不用、不存，之後再查。
      if (referencesPartial) {
        log?.warn('core.references-partial', { tradingDay: day, references: today.length, dated: dated.length });
      }
      value = { instruments: listed, days: referencesPartial ? [] : today };
      queried = true;
    }
    for (const instrument of value.instruments) instruments.set(instrument.instrument, instrument);
    // 查的時候 lookUp 剛好補了別檔的，留著
    setDays(day, catalog ? [...sourcedDays(), ...value.days] : value.days);
    // 參考價是空的（來源還沒換成這一天的）不存：重開時再查一次，不整天沿用沒有參考價的那一份。
    if (queried && sourcedDays().length) storage.saveInstruments(day, { instruments: value.instruments, days: sourcedDays() }, deps.cacheId).catch((error: unknown) => log?.error('core.instruments-cache-failed', error));
    return true;
  };
  const request = (instrument: InstrumentId): DetailRequest => ({ instrument, exchange: catalog?.exchange(instrument) });

  /** 清單留在伺服器的市場：每一檔什麼時候可以（再）查商品資料；沒有的是還沒查過。換日重來。 */
  const lookedUp = new Map<InstrumentId, Micros>();
  let lookingUp: Promise<void> | undefined;
  /** 查不到時多久再試：每次加倍，最多 5 分鐘；查到了從頭算。 */
  let lookupRetryMs = INSTRUMENTS_RETRY_MS;
  /** 有人要的變了、或有查不到的要再試：下一次 tick 看一次。 */
  let lookAt = -Infinity;
  /** 還要查的：沒查過商品資料，或沒有今天的參考價。整批都還沒有的時候，這一天問過的由 retryReferences 重查，這裡只查還沒輪到的。 */
  const unknown = (now: Micros) => deps.demanded().filter((id) => (lookedUp.get(id) ?? -Infinity) <= now
    && (!instruments.has(id) || ((!referencesPending || !lookedUp.has(id)) && !sourced(dayOf.get(id)))));
  /** 查剛有人要的那幾檔：名稱與參考價補進手上的，告訴裝置，再查一次它們現在的快照。別檔的不動。 */
  const lookUp = async (day: TradingDay, ids: readonly InstrumentId[]) => {
    const failedUntil = systemNow() + lookupRetryMs * 1000;
    lookupRetryMs = Math.min(lookupRetryMs * 2, INSTRUMENTS_RETRY_MAX_MS);
    for (const id of ids) lookedUp.set(id, failedUntil);
    const outcome = await deps.queryDetails(ids.map(request));
    if (gone(day)) return;
    if (!outcome.ok) { log?.warn('core.lookup-failed', { instruments: ids.length, reason: outcome.reason, code: outcome.code }); return; }
    lookupRetryMs = INSTRUMENTS_RETRY_MS;
    noteEarly(day, outcome.value.early);
    const found = outcome.value.instruments;
    const today = outcome.value.days.filter((d) => d.tradingDay === day);
    for (const id of ids) lookedUp.set(id, systemNow() + REFERENCES_SLOW_RETRY_MS * 1000);
    log?.info('core.looked-up', { asked: ids.length, instruments: found.length, references: today.length });
    for (const instrument of found) instruments.set(instrument.instrument, instrument);
    setDays(day, [...sourcedDays(), ...today]);
    // 一檔都沒有今天的參考價（來源還沒換）：照整份重查的節奏再問
    if (!referencesPending) noteReferences(day);
    snapshots.setInstruments([...instruments.keys()].sort());
    snapshots.setReferences(day, days);
    // 只有這次問的、有參考價的那幾檔（商品資料給的，或來源在盤中先給的）：別檔的提醒記著的最新價、晚到的標記不動
    alertsOnDay(day, (id) => ids.includes(id) && dayOf.get(id)?.tradingDay === day);
    preparedDay = day;
    if (sourcedDays().length) storage.saveInstruments(day, { instruments: [...instruments.values()], days: sourcedDays() }, deps.cacheId).catch((error: unknown) => log?.error('core.instruments-cache-failed', error));
    for (const instrument of found) bus.broadcast(`instrument|${instrument.instrument}`, { instrument: instrumentInfo(instrument) });
    await snapshots.query(found.map((i) => i.instrument));
  };
  const lookUpDemanded = (system: Micros) => {
    if (!catalog || lookingUp || system < lookAt) return;
    const day = tradingDay!;
    void catalog.refresh(day);
    // 有要再試的也最多隔這麼久看一次；有人要的變了馬上看（demandChanged）
    lookAt = system + INSTRUMENTS_RETRY_MS * 1000;
    const ids = unknown(system).slice(0, LOOKUP_BATCH);
    if (!ids.length) return;
    if (ids.length === LOOKUP_BATCH) lookAt = -Infinity;
    lookingUp = lookUp(day, ids).catch((error: unknown) => log?.error('core.lookup-failed', error)).finally(() => { lookingUp = undefined; });
  };

  /**
   * 有盤外時段的市場（美股）換日就在交易：正規盤的收盤價是新的一天的參考價，換日時先用手上的，不等來源（docs/tasks/us-stocks.md
   * 第 1 段第 3 點）；沒有參考價的那一檔，成交進不了快照。
   */
  let closes: { day: TradingDay | undefined; prices: ReadonlyMap<InstrumentId, number> } = { day: undefined, prices: new Map() };
  const carry = (day: TradingDay) => {
    if (!market.hasExtended) return;
    const from = market.previous(day);
    closes = { day: from, prices: new Map(snapshots.all().flatMap((s) => (s.tradingDay === from && s.regularLast !== undefined ? [[s.instrument, s.regularLast] as const] : []))) };
  };
  const carriedDays = (day: TradingDay): InstrumentDay[] => (!market.hasExtended || closes.day !== market.previous(day) ? []
    : [...closes.prices].map(([instrument, referencePrice]) => ({ type: 'instrumentDay', v: 0, instrument, source: CARRIED, ts: market.startsAt(day), tradingDay: day, referencePrice })));
  /**
   * 來源的商品資料還沒換成今天的、但看得出今天的參考價（AdapterDetails 的 early）：先用。美股台北 10:00 開盤、來源 17:30 才換，
   * 這段時間才加進來的那一檔手上沒有昨天的收盤。和自己帶過來的一樣不算來源給的：照原本的節奏再問，來源換好了就用它的。
   */
  const earlyDays = new Map<InstrumentId, InstrumentDay>();
  const noteEarly = (day: TradingDay, list: readonly InstrumentDay[] = []) => {
    for (const d of list) if (d.tradingDay === day && deps.owns(d.instrument) && d.referencePrice > 0) earlyDays.set(d.instrument, { ...d, source: CARRIED });
  };
  /**
   * 上一個在用的交易日（只有 voidNights 的市場）：夜盤開始後才標隔天休市，換回去時手上的參考價與快照原樣放回來（資料庫只留最新一天的，
   * 來源這時也只有新的一天的）；標錯了又取消，那一晚已經收到的也是。重開過就沒有，照平常的路問來源。
   */
  let left: { day: TradingDay; days: readonly InstrumentDay[]; snapshots: readonly Snapshot[] } | undefined;
  let returned: readonly InstrumentDay[] = [];
  /** 今天的快照在換日那一刻就接著成交在算了（帶著昨天的收盤，或換回離開過的那一天）：清單查好時只換參考價，不清掉。 */
  let warm = false;
  const startSnapshots = (day: TradingDay) => { if (warm) snapshots.setReferences(day, days); else snapshots.reset(day, days); };

  /** 這一檔今天的參考價是帶過來的（或來源的蓋過它了）：換日途中快照就能算。 */
  const carried = (id: InstrumentId) => closes.prices.has(id) && tradingDay !== undefined && closes.day === market.previous(tradingDay);
  /** 來源給的（核心自己帶過來的不算）：存起來、看齊了沒有，只看這些。 */
  const sourced = (d: InstrumentDay | undefined) => d !== undefined && d.source !== CARRIED;
  const sourcedDays = () => (market.hasExtended ? days.filter(sourced) : days);

  /** 換上今天的參考價；來源在盤中給過的那幾檔用它給的。 */
  const setDays = (day: TradingDay, list: readonly InstrumentDay[]) => {
    const before = dayOf;
    dayOf = new Map([...carriedDays(day), ...earlyDays.values(), ...returned].map((d) => [d.instrument, d]));
    for (const d of list) dayOf.set(d.instrument, d);
    for (const d of offered.values()) if (d.tradingDay === day && instruments.has(d.instrument) && dayOf.get(d.instrument)?.referencePrice !== d.referencePrice) dayOf.set(d.instrument, d);
    days = [...dayOf.values()];
    if (!market.hasExtended) return;
    for (const d of days) { const old = before.get(d.instrument); if (old?.tradingDay === day && old.referencePrice !== d.referencePrice) corrected.add(d.instrument); }
  };
  /** 今天的參考價換過的那幾檔（先用昨天的收盤、來源給的不一樣）：到價提醒的漲跌幅要重新換算。 */
  const corrected = new Set<InstrumentId>();
  /** 到價提醒：這一天的參考價好了（或換了）。快照要先換好。 */
  const alertsOnDay = (day: TradingDay, owns = deps.owns) => {
    deps.alerts.onDay(day, owns);
    if (!corrected.size) return;
    deps.alerts.onReferences(new Set(corrected));
    corrected.clear();
  };

  /**
   * 來源在盤中給的參考價（期貨：每天第一筆成交的漲跌反推的；15:00 開盤時商品資料可能還沒換）。今天的馬上用；
   * 換日途中的、下一個交易日的先記著，換好再用。蓋過清單給的：換約之後清單那一份可能是舊月份的。
   */
  const offered = new Map<InstrumentId, InstrumentDay>();
  const offerReference = (d: InstrumentDay) => {
    if (tradingDay === undefined || d.tradingDay < tradingDay || !(d.referencePrice > 0)) return;
    offered.set(d.instrument, d);
    if (!rolling) applyOffered();
  };
  const applyOffered = () => {
    const day = tradingDay;
    if (day === undefined || deps.stopped) return;
    for (const [id, d] of offered) if (d.tradingDay < day) offered.delete(id);
    if (![...offered.values()].some((d) => d.tradingDay === day && instruments.has(d.instrument) && dayOf.get(d.instrument)?.referencePrice !== d.referencePrice)) return;
    setDays(day, days);
    // 今天的清單問到過、每一檔都有了：不用再向來源重查。
    if (referencesPending && preparedDay === day && [...instruments.keys()].every((id) => sourced(dayOf.get(id)))) {
      log?.info('core.references-offered', { tradingDay: day, tries: referencesPending.tries });
      referencesPending = undefined;
    }
    snapshots.setReferences(day, days);
    alertsOnDay(day);
    deps.announce();
    // 今天的清單還沒問到、手上是前一天的：不存，不然之後會一直拿它當今天的。
    if (preparedDay === day) storage.saveInstruments(day, { instruments: [...instruments.values()], days: sourcedDays() }, deps.cacheId).catch((error: unknown) => log?.error('core.instruments-cache-failed', error));
  };

  /** 資料庫裡的 1 分 K 照現在的休市日對過了（adopt）：之前不能用，可能是取消的那一晚的、日期卻一樣。 */
  let adopted = false;
  /**
   * 重開：今天的開高低用資料庫裡今天的 1 分 K 補回來（存著的快照是上一次刷新的，那之後的、或當天一直查不到的都不在裡面）。
   * 快照放回來、adopt 對完都會叫，兩樣都好了的那一次才做。
   */
  const fillToday = async (day: TradingDay) => {
    if (!adopted || snapshots.tradingDay !== day) return;
    const sessions = market.regular(day);
    if (deps.now() < sessions[0]!.start) return;
    try {
      const marks = (await storage.watermarks()).filter((m) => m.interval === '1m' && deps.owns(m.instrument) && m.lastStart >= sessions[0]!.start && market.tradingDayOf(m.lastStart) === day);
      // 收盤後全市場的 1 分 K 都收進來了（約 2,800 檔）：收盤的快照已經拿到的，只補沒有開盤價的，不拖慢開機。
      const closed = deps.now() >= sessions.at(-1)!.lateEnd && snapshotBook().closingFetched;
      for (const { instrument } of marks) {
        if (closed && snapshots.get(instrument)?.open !== undefined) continue;
        const { bars: minutes } = await storage.readBars({ instrument, interval: '1m', from: sessions[0]!.start, to: sessions.at(-1)!.end });
        if (gone(day)) return;
        snapshots.fillFromMinutes(instrument, minutes);
      }
    } catch (error) { log?.error('core.fill-today-failed', error); }
  };

  /**
   * 開機時來源常常還沒起來（shioaji 要登入、下載商品資料）：清單查不到就隔一段時間再查（30 秒起、加倍、最多 5 分鐘），
   * 查到了把快照換成這一份並告訴連著的裝置，不再整天沒有清單（8-1 實測）。
   */
  const retryInstruments = async (day: TradingDay) => {
    const listed = await loadInstruments(day, true);
    if (deps.stopped || tradingDay !== day) return;
    if (!instruments.size) {
      if (listed) preparedDay = day;
      if (!instrumentsFailure) return;
      instrumentsRetryMs = Math.min(instrumentsRetryMs * 2, primary ? INSTRUMENTS_RETRY_MAX_MS : OTHER_INSTRUMENTS_RETRY_MAX_MS);
      nextInstrumentsAt = systemNow() + instrumentsRetryMs * 1000;
      return;
    }
    log?.info('core.instruments-loaded', { instruments: instruments.size });
    noteReferences(day);
    startSnapshots(day);
    snapshots.setInstruments([...instruments.keys()].sort());
    const saved = await storage.loadSnapshots(day, deps.cacheId).catch((error: unknown) => { log?.error('core.snapshots-cache-failed', error); return []; });
    if (gone(day)) return;
    snapshots.restore(saved.filter((s) => deps.owns(s.instrument)));
    await fillToday(day);
    if (gone(day)) return;
    deps.announce();
    alertsOnDay(day);
    preparedDay = day;
    await snapshots.refresh(deps.now());
  };

  /** 清單有了、今天的參考價一筆都沒有（來源的商品資料還是前一天的）：隔一陣子再查；有了就不用。 */
  const noteReferences = (day: TradingDay) => {
    if (!instruments.size || sourcedDays().length) { referencesPending = undefined; return; }
    // 別的市場的清單整個沒查到（手上是前一天的）：到價提醒的補查在等，先快一點再查一次。台股照舊。
    const wait = noneListed ? REFERENCES_SLOW_RETRY_MS : !primary && instrumentsFailure ? INSTRUMENTS_RETRY_MS : REFERENCES_RETRY_MS;
    referencesPending = { day, tries: 0, nextAt: systemNow() + wait * 1000, previous: dayPrevious };
    log?.warn('core.references-missing', { tradingDay: day, tries: 0, retryInMs: wait });
  };

  /**
   * 換日後參考價還是前一天的：請轉接器重新登入一次（一天成功一次；開機那一天剛登入，不叫）。重新登入要一點時間，
   * 照常等下一次重查（開盤前都是每 10 分鐘）。只在確定是「查到了、整份都是前一天的」而且來源連著時叫：查不到（網路斷了、來源正在重啟）、
   * 或換到一半時重新登入，登入失敗會白白用掉一天的重啟次數，甚至把來源關到隔天；這時留到之後的重查再看。
   * 開盤之後不叫：重新登入會斷掉盤中的行情幾十秒（別的市場在盤中時也是），有成交的那幾檔快照也已經反推得出參考價。
   */
  const askRelogin = (day: TradingDay) => {
    if (reloginDay !== day || !referencesPending || referencesPending.day !== day || !deps.adapter.relogin) return;
    if (instrumentsFailure || referencesPartial || noneListed || deps.sourceState !== 'connected') return;
    if (deps.now() >= market.sessions(day)[0]!.start || deps.othersOpen(deps.now())) return;
    let requested = false;
    try { requested = deps.adapter.relogin(); } catch (error) { log?.error('core.references-relogin-failed', error); }
    log?.warn('core.references-relogin', { tradingDay: day, requested });
    if (requested) reloginDay = undefined;
  };

  /** 重查到清單（與參考價）了，換日那一次沒做到的都補上：快照認得的商品與參考價、提醒的價位、告訴裝置。已經收到的成交不動。 */
  const prepared = (day: TradingDay) => {
    snapshots.setInstruments([...instruments.keys()].sort());
    snapshots.setReferences(day, days);
    alertsOnDay(day);
    preparedDay = day;
    deps.announce();
  };

  /**
   * 再查一次今天的參考價。拿到了：補上快照的參考價（已經收到的成交不動）、到價提醒照今天的參考價換算、
   * 告訴連著的裝置重拿清單與快照，再看除權息。還是沒有：排下一次，下一次已經過了收盤就不再查（status 看得到）。
   */
  const retryReferences = async (pending: NonNullable<typeof referencesPending>) => {
    const { day } = pending;
    // 下一次從這一次開始查的時間算（查要花一點時間，不讓間隔越拖越長）。
    const startedAt = systemNow();
    const startedMarket = deps.now();
    pending.tries++;
    // 先排好下一次：這一次中途丟錯時，不會每個 tick 都再查（查詢的預算一下就用完）。
    pending.nextAt = startedAt + REFERENCES_SLOW_RETRY_MS * 1000;
    const listed = await loadInstruments(day, true);
    if (deps.stopped || tradingDay !== day || referencesPending !== pending) return;
    if (!sourcedDays().length) {
      // 換日那一次查不到、現在清單有了（參考價還沒有）：照換好了處理，參考價之後再補。台股照舊。
      if (listed && !primary && preparedDay !== day) prepared(day);
      const wait = !noneListed && pending.tries < REFERENCES_FAST_TRIES ? REFERENCES_RETRY_MS : REFERENCES_SLOW_RETRY_MS;
      if (startedMarket + wait * 1000 >= lastSession(day).end) {
        pending.nextAt = Infinity;
        log?.warn('core.references-gave-up', { tradingDay: day, tries: pending.tries });
      } else {
        pending.nextAt = startedAt + wait * 1000;
        log?.warn('core.references-missing', { tradingDay: day, tries: pending.tries, retryInMs: wait });
        askRelogin(day);
      }
      return;
    }
    // 先把拿到的用上（同步做完，status 才不會比快照早說拿到了），再看除權息（用的是換日時記下的快照，不依賴順序）。
    prepared(day);
    referencesPending = undefined;
    lookedUp.clear(); // 來源換好了：這一批以外的馬上接著問
    dayPrevious = new Map();
    log?.info('core.references-loaded', { tradingDay: day, tries: pending.tries, instruments: instruments.size, references: days.length });
    await detectActions(day, pending.previous).catch((error: unknown) => log?.error('core.corporate-actions-failed', error));
  };

  /**
   * 從參考價看出除權息（換日時，載入 instrumentDay 之後）。previous 是換日前記憶體裡的快照（前一天的）。
   * 只比前一個交易日有成交的：參考價和那天的收盤價不一樣才記。前一天沒成交、或不知道前一天有沒有成交的都不記。
   * 市場規則寫不算除權息的種類不記（指數沒有除權息；最後一份快照沒刷新到時參考價和留著的收盤對不上，會記成假的事件；大盤指數第 1 段審查第 1 輪）。
   */
  const detectActions = async (day: TradingDay, previous: PreviousSnapshots) => {
    if (!days.length) return;
    const prevDay = market.previous(day);
    let fromDb: Map<InstrumentId, { tradingDay: TradingDay; close: number }> | undefined;
    const prevDayClose = async (instrument: InstrumentId) => {
      fromDb ??= new Map((await storage.dailyClosesOn(prevDay, localToMicros(venue, prevDay))).map((c) => [c.instrument, c]));
      return fromDb.get(instrument);
    };
    const found: CorporateAction[] = [];
    const checked = { compared: new Set<InstrumentId>(), unsure: new Set<InstrumentId>() };
    for (const d of days) {
      if (d.tradingDay !== day || !(d.referencePrice > 0) || kindOf(d.instrument)?.corporateActions === false) continue;
      const snapshot = previous.get(d.instrument);
      let prevClose: number | undefined;
      if (snapshot && snapshot.tradingDay === prevDay && snapshot.volume > 0 && snapshot.last !== undefined) {
        // 前一天有成交的快照在記憶體裡：它的收盤。
        prevClose = snapshot.last;
      } else {
        // 記憶體裡沒有前一天有成交的快照（剛啟動，或只有換日時放的參考價、整天沒刷新到）：資料庫裡前一個交易日有成交的日 K
        // 才比。前一天沒成交的不比：交易所會用前一天收盤時最後揭示的最高買進或最低賣出價調整今天的參考價
        // （docs/tasks/results/skeleton.md 第 21 項），變了不一定是除權息；真的事件由交易所的事件表補。
        prevClose = (await prevDayClose(d.instrument))?.close;
      }
      (prevClose === undefined ? checked.unsure : checked.compared).add(d.instrument);
      if (prevClose === undefined || prevClose === d.referencePrice) continue;
      found.push({
        type: 'corporateAction', v: 0, instrument: d.instrument, source: 'core', ts: systemNow(),
        tradingDay: day, prevClose, referencePrice: d.referencePrice,
      });
    }
    // 存好了才算看過。
    if (found.length) await storage.saveCorporateActions(found);
    actionChecks.set(day, checked);
    for (const old of [...actionChecks.keys()].sort().slice(0, -ACTION_CHECK_DAYS)) actionChecks.delete(old);
    actionChecksRevision++;
    if (!found.length) return;
    log?.info('core.corporate-actions', { tradingDay: day, count: found.length });
    if (tradingDay !== day) return;
    for (const action of found) bus.broadcast(`corporateAction|${action.instrument}`, { action });
  };

  /**
   * 換到這個交易日：換交易日、清掉前一天的、K 棒開始收都當場做完（第一個 await 之前），其餘的在背景做；
   * 每等完一件就看一次，中間又換了一天的話，後面的留給那一次換日。
   * saved：這一天存過的商品資料與快照可以用；臨時休市改了這一天從哪裡開始時不行（見 dayChanged）。
   */
  const rollover = (day: TradingDay, now: Micros, saved = true): Promise<void> => {
    const first = tradingDay === undefined;
    // 臨時休市重來的，日期可能一樣、時段不一樣。
    if (!saved) sessionsEpoch++;
    // 換日前記憶體裡的快照（前一天的）：看參考價有沒有變用。
    const previous = new Map(snapshots.all().map((s) => [s.instrument, { tradingDay: s.tradingDay, volume: s.volume, last: s.last }]));
    carry(day);
    const back = left?.day === day ? left : undefined;
    if (voidNights && tradingDay !== undefined) left = { day: tradingDay, days, snapshots: snapshots.all() };
    returned = back?.days ?? [];
    earlyDays.clear();
    tradingDay = day;
    entered = market.sessions(day);
    dayPrevious = previous;
    referencesPending = undefined;
    preparedDay = undefined;
    // 查不到清單時隔到很久的，新的一天重新從短的算（主要市場的本來就不長）
    if (!primary) { instrumentsRetryMs = INSTRUMENTS_RETRY_MS; nextInstrumentsAt = Math.min(nextInstrumentsAt, systemNow() + INSTRUMENTS_RETRY_MS * 1000); }
    // 前一天的參考價不留：換日那一次查詢失敗時，才看得出今天的還沒有（之後照樣再查）。
    days = [];
    dayOf = new Map();
    log?.info('core.rollover', { tradingDay: day });
    // 換世代：裝置佇列裡前一天還沒送出的一律丟掉（只有自己的資料流）。
    deps.dayStarting(day, first);
    bars.reset(day);
    // 訂著的那幾檔：K 棒從現在開始收（盤中才開始的有交接）。清掉之後馬上開始：之後的幾件事要等（換日拖到開盤之後時，
    // 中間收到的成交不會被丟掉），而且其中一件丟錯時也不會整天都沒在收。
    // 換日就開盤、開盤那一刻起一直在收的：從開盤算，第一分鐘才不會每天都標成不完整。
    const open = market.startsAt(day);
    // 臨時休市重來的（saved 是 false）：收過的清掉了，從現在開始收。標錯了取消、回到離開過的那一天（back）也是：中間推來的都沒收。
    // 沒有的至少晚開盤一點點：剛好在開盤那一刻換日時，才不會當成從頭就在收。
    for (const instrument of deps.activeTrades()) liveStarted(instrument, !saved || back || !startsAtOpen(day) ? now : liveAt(instrument, open) ? open : Math.max(now, open + 1));
    missed.clear();
    backfilling.clear();
    retries.clear();
    noIntraday.clear();
    lookedUp.clear();
    closingDay = undefined;
    dailyTodo.clear();
    dailyStalls = 0;
    dailyDone.clear();
    dailyFailures = 0;
    afterClosed.clear();
    marketSeen = false;
    // 手上有昨天正規盤收盤價的那幾檔，現在就有參考價：快照馬上接著算（到價提醒等來源的參考價問完再判斷，見 snapshotOf）。
    warm = back !== undefined || carriedDays(day).length > 0;
    if (warm) {
      setDays(day, []);
      snapshots.reset(day, days);
      if (back) snapshots.restore(back.snapshots, true);
    }
    // 主要市場以外的：換日就開盤時成交緊跟著就到，等清單查好才說的話，裝置會先照自己的行事曆算錯天。換好再說一次。
    if (!primary && !first) deps.announce();
    return load(day, { first, previous, saved });
  };

  /** 換日在背景做的那一半。loading：做到一半時又標了臨時休市，要照新的日期重做（見 dayChanged）。 */
  interface Loading { first: boolean; previous: PreviousSnapshots; saved: boolean }
  let loading: Loading | undefined;
  const load = async (day: TradingDay, how: Loading) => {
    const mine = { ...how };
    loading = mine;
    try { await loadDay(day, mine); } finally { if (loading === mine) loading = undefined; }
  };
  const loadDay = async (day: TradingDay, mine: Loading) => {
    const { first, previous } = mine;
    // 上次標（或取消）臨時休市還沒改完就被強制結束：存著的快照與清單可能是改之前那一晚的，日期卻一樣，不用。先問再做別的：重開時改完了就會拿掉這個記號。
    const unfinished = first && nights ? storage.getMarketMeta(realignKey).catch((error: unknown) => { log?.error('core.reassign-failed', error); return undefined; }) : undefined;
    await deps.bookDay(day);
    if (unfinished && await unfinished !== undefined) mine.saved = false;
    if (gone(day)) return;
    const useSaved = mine.saved;
    // 臨時休市改了這一天從哪裡開始：存著的是前一晚的，先清掉。這一次查不到時，之後的重查與重開才不會又拿來用。
    if (!useSaved) {
      await Promise.all([storage.saveInstruments(day, { instruments: [], days: [] }, deps.cacheId), storage.saveSnapshots(day, [], deps.cacheId)])
        .catch((error: unknown) => log?.error('core.instruments-cache-failed', error));
      if (gone(day)) return;
    }
    // 只有開機時要讀：換日時手上的就是那一份
    if (first) await catalog?.load().catch((error: unknown) => log?.error('core.catalog-failed', error));
    if (gone(day)) return;
    // 清單留在伺服器的市場：沒有人要了的，換日之後不再查
    if (catalog && !first) { const wanted = new Set(deps.demanded()); for (const id of instruments.keys()) if (!wanted.has(id)) instruments.delete(id); }
    const listed = await loadInstruments(day, !useSaved);
    if (gone(day)) return;
    noteReferences(day);
    // 開機那一次來源剛登入，重新登入也拿不到更新的。
    reloginDay = first ? undefined : day;
    askRelogin(day);
    await detectActions(day, previous).catch((error: unknown) => log?.error('core.corporate-actions-failed', error));
    if (gone(day)) return;
    startSnapshots(day);
    snapshots.setInstruments([...instruments.keys()].sort());
    // 同一個時段裡重開：先用存起來的那一份（這個時段不再查）。
    const saved = await storage.loadSnapshots(day, deps.cacheId).catch((error: unknown) => { log?.error('core.snapshots-cache-failed', error); return []; });
    if (gone(day)) return;
    snapshots.restore(saved.filter((s) => deps.owns(s.instrument)));
    if (first) await fillToday(day);
    if (gone(day)) return;
    if (snapshots.all().some(openedToday)) marketSeen = true;
    // 到價提醒：漲跌幅照今天的參考價換算、每天重新啟用的重新定邊（啟動時提醒還沒讀進來，start() 讀完再做一次）。
    alertsOnDay(day);
    if (listed) preparedDay = day;
    deps.dayReady(first);
  };

  /** 這幾個交易日每一段的時間（休市的沒有）。 */
  const spansOf = (list: readonly TradingDay[]) => list.filter((day) => market.isOpen(day))
    .flatMap((day) => market.sessions(day).map((s) => ({ tradingDay: day, from: s.start, to: s.end })));
  const dailyStart = (day: TradingDay) => localToMicros(venue, day);
  /** 資料庫裡有 1 分 K 或缺口的（剛訂到、一根都還沒收完的只有缺口）。 */
  const minuteStreams = async () => {
    const rows = [...await storage.watermarks(), ...await storage.openGaps()];
    return [...new Set(rows.filter((r) => r.interval === '1m' && deps.owns(r.instrument)).map((r) => r.instrument))];
  };

  /**
   * 使用者標了（或取消）某一天臨時休市，那一天真的從交易日變成休市（或反過來）。現在這個交易日的第一段如果變成別天的：
   * - 變成的就是現在該在的那一天（夜盤中、白天、下午三點以前標的）：手上的都留著，只改日期。
   * - 不是（休市那天 15:00 之後才標，手上的是晚上又換過一次日的）：照換日重來，那一晚從資料庫與歷史 K 補。
   * - 夜盤開在前一個日曆日的（美股）：隔天休市的那一晚不屬於任何一天，換回前一個交易日。那一天自己的時段沒變，手上的參考價
   *   與快照照用（left）；之後推來的那一晚的成交不收（enterDay）。已經存好的那幾小時的 1 分 K 留在資料庫（標錯了、取消時接著用）。
   */
  const dayChanged = (day: TradingDay) => {
    if (!nights || tradingDay === undefined || deps.stopped) return;
    const now = deps.now();
    closedChanges++;
    noteRealign(day);
    const belongs = market.at(entered[0]!.start)?.tradingDay;
    const target = calendar.tradingDayAt(venue, now);
    if (belongs !== tradingDay) {
      if (belongs === target) reassign(target, now);
      else {
        // 手上那一段收到的時候響過的提醒，跟著那一段走：同一個交易日不再響一次，新的一天照常會響。
        // 隔天白天才取消的，那天早上響過的分不出來，也當成前一天的：寧可多響一次。
        if (belongs !== undefined) deps.alerts.reassignDay(tradingDay, belongs, deps.owns);
        else deps.alerts.reassignDay(day, target, deps.owns);
        startRollover(target, now, false).catch((error: unknown) => log?.error('core.rollover-failed', error));
      }
    }
    log?.warn('core.day-changed', { market: deps.cacheId, day, open: market.isOpen(day), tradingDay });
    reassigning = reassigning.then(storeReassigned).catch((error: unknown) => log?.error('core.reassign-failed', error));
  };

  /** 手上這一天改算成 to：什麼都不清掉（同步做完；換日還沒換好的，背景那一半照新的日期重做）。 */
  const reassign = (to: TradingDay, now: Micros) => {
    const from = tradingDay!;
    const before = new Set(entered.map((s) => s.start));
    tradingDay = to;
    entered = market.sessions(to);
    sessionsEpoch++;
    // 先說：後面馬上會有記成新日子的 K 棒。資料庫改完（storeReassigned）再說一次，裝置才重拿存著的。
    if (!primary) deps.announce();
    bars.reassign(to, now);
    // 取消標記：這一天多出來的那一段已經開盤了，開盤到現在收到的都沒算（那時候以為休市），記成缺口。
    for (const s of entered) {
      if (before.has(s.start) || s.start >= now) continue;
      for (const instrument of bars.instruments()) bars.liveStopped(instrument, s.start);
      for (const instrument of deps.activeTrades()) liveStarted(instrument, now);
    }
    days = days.map((d) => ({ ...d, tradingDay: to }));
    dayOf = new Map(days.map((d) => [d.instrument, d]));
    if (referencesPending) referencesPending = { ...referencesPending, day: to };
    retries.clear();
    afterClosed.clear();
    closingDay = undefined;
    dailyTodo.clear();
    dailyStalls = 0;
    dailyDone.clear();
    dailyFailures = 0;
    if (preparedDay === from) preparedDay = to;
    void deps.reassignBook(to).catch((error: unknown) => log?.error('core.reassign-failed', error));
    // 換日換到一半的，快照還是前一天的：背景那一半會放新的。
    if (loading) roll(load(to, loading)).catch((error: unknown) => log?.error('core.rollover-failed', error));
    else snapshots.reassign(to);
    deps.dayReassigned(from, to);
  };

  /**
   * 資料庫裡的跟著改。做完了 revision 加一：裝置知道這幾天的 K 棒要重拿（交易日可能沒變）。從啟動的時間算起，重開前後一定不一樣：
   * 重開時改過的（adopt）裝置也會重拿。
   */
  let reassigning: Promise<void> = Promise.resolve();
  let revision = systemNow();
  /** 歷史 K 棒或換月的價差補過幾次（台指期第 5 段）：裝置那時候沒連著，重新連上也知道要重拿。重開過的看 revision。 */
  let history: number | undefined;
  const storeReassigned = async () => {
    // 前一次已經連這一次的一起改好了
    if (realignFrom === undefined) return;
    // 等的時候又改了一次的，後面還排著一次。
    const changes = closedChanges;
    await storage.flush();
    if (deps.closed) return;
    await realign(realignFrom);
    // 又有一個正要改的（起點已經記了）：留著，等它改完。
    if (changes === closedChanges && !expected) realigned();
    // 先告訴裝置：快取寫不寫得進去不影響 K 棒已經改了。
    revision++;
    deps.announce();
    if (tradingDay === undefined || loading) return;
    await Promise.all([
      preparedDay === tradingDay && sourcedDays().length ? storage.saveInstruments(tradingDay, { instruments: [...instruments.values()], days: sourcedDays() }, deps.cacheId) : undefined,
      storage.saveSnapshots(tradingDay, snapshots.all(), deps.cacheId),
    ]).catch((error: unknown) => log?.error('core.instruments-cache-failed', error));
  };
  /**
   * 還沒改完的從哪一天起。在休市日的標記存進資料庫之前就先記下（同一個背景執行緒照順序寫），改完才拿掉：中途被強制結束的，
   * 重開時（adopt）不管隔多久都知道要從那一天改起。
   */
  let realignFrom: TradingDay | undefined;
  const realignKey = `realign.${marketOf(venue).rules.id}`;
  const saveRealign = (day: TradingDay | undefined) => {
    realignFrom = day;
    return storage.setMarketMeta(realignKey, day);
  };
  const reassignFailed = (error: unknown) => log?.error('core.reassign-failed', error);
  const noteRealign = (day: TradingDay) => { if (realignFrom === undefined || day < realignFrom) saveRealign(day).catch(reassignFailed); };
  const realigned = () => { saveRealign(undefined).catch(reassignFailed); };
  /**
   * 休市日要改之前（server.ts 的 mark-closed、unmark-closed）：先等起點存好，存不進去就丟錯、不改。回傳的在休市日改好（或沒改成）之後叫：
   * 在那之前，別的正在做的改完了也不拿掉起點。
   */
  const expectChange = async (day: TradingDay): Promise<() => void> => {
    if (!nights) return () => undefined;
    expected++;
    try {
      await saveRealign(realignFrom !== undefined && realignFrom < day ? realignFrom : day);
    } catch (error) {
      expected--;
      throw error;
    }
    return () => { expected--; };
  };
  /**
   * 存著的 1 分 K、缺口與自己合的日 K，照現在的休市日重新對一次（storage/market-db.ts reassignDays）：最近 ADOPT_DAYS 天，或從 since 之前
   * 那一個交易日起。只看現在存的對不對、不管是標記、取消還是更新改的，所以沒做完就被結束的，重開時（adopt）再對一次就好。
   */
  const realign = async (since?: TradingDay) => {
    const today = tradingDay!;
    const oldest = addDays(today, -ADOPT_DAYS);
    const list: TradingDay[] = [];
    for (let d = since !== undefined && since <= oldest ? market.previous(since) : oldest; d <= today; d = addDays(d, 1)) list.push(d);
    const { written, days: changed } = await storage.reassignDays(await minuteStreams(), spansOf(list));
    for (const bar of written) bus.publish(bar);
    return changed;
  };

  /** 這一天的夜盤開了之後、這一天之前的那幾天：週末與休市日。 */
  const closedBefore = (day: TradingDay): TradingDay[] => {
    const out: TradingDay[] = [];
    for (let d = addDays(market.sessions(day)[0]!.opensOn, 1); d < day; d = addDays(d, 1)) out.push(d);
    return out;
  };
  /**
   * 重開時（讀水位與缺口之前）：存成別天的改過來。標記或取消臨時休市、還沒改完就被強制結束（記著從哪一天起），或更新程式帶來的
   * 休市日表多了一天時會有。
   */
  const adopt = async () => {
    if (tradingDay === undefined) return;
    if (nights) {
      const from = await storage.getMarketMeta(realignKey);
      const changed = await realign(from);
      if (from !== undefined && realignFrom === undefined) realigned();
      if (changed.length) log?.warn('core.day-adopted', { market: deps.cacheId, changed });
    }
    adopted = true;
    await fillToday(tradingDay);
  };
  /** 同上，到價提醒讀進來之後：這一晚響過、記成休市那天的，算今天的。 */
  const adoptAlerts = () => {
    if (!nights || tradingDay === undefined) return;
    for (const day of closedBefore(tradingDay)) deps.alerts.reassignDay(day, tradingDay, deps.owns);
  };

  /** 這個缺口碰得到現在這一天的時段（和資料庫合日 K 時看缺口用的邊界一樣）：整段都在後來取消的那一晚裡的留在資料庫（標錯了取消時用得到），不補也不擋日 K。 */
  const touchesSessions = (gap: { from: Micros; to: Micros }) => !nights || entered.some((s) => gap.from < s.end && gap.to >= s.start);
  /** 重開：水位與還沒補好的缺口帶回來（不是自己這一天的不理）。 */
  const resume = (watermarks: readonly Watermark[], gaps: readonly GapRecord[]) => {
    for (const mark of watermarks) {
      if (mark.interval === '1m' && deps.owns(mark.instrument) && market.tradingDayOf(mark.lastStart) === tradingDay) bars.resumeAfter(mark.instrument, mark.lastStart, mark.incomplete);
    }
    for (const gap of gaps) {
      if (gap.interval === '1m' && deps.owns(gap.instrument) && gap.tradingDay === tradingDay && touchesSessions(gap)) bars.addPending(gap);
    }
  };

  /** 今天的盤中（逐筆交易的時候）；盤外的不算（美股的夜盤、盤前、盤後：行情本來就少，不能當成停了）。 */
  const isContinuous = (now: Micros) => {
    if (market.phase(now) !== 'continuous') return false;
    const session = market.at(now);
    return session?.tradingDay === tradingDay && !session?.extended;
  };

  const backfill = (now: Micros) => {
    const { scheduler } = deps;
    if (!scheduler || scheduler.halted || tradingDay === undefined) return;
    const afterClose = now >= lastSession(tradingDay).lateEnd + grace;
    // 盤中：來源連著、而且真的收到新的資料了才查（兩段中間、收盤到 14:00 本來就沒有新的資料，連著就好）。斷著的時候、睡醒網路還沒通的
    // 時候問不到，只會白白用掉次數。收盤後不看：判定行情停了又沒恢復的，收盤後不會再有資料讓它恢復，照樣要補。
    if (!afterClose && (deps.sourceState !== 'connected' || (!deps.flowing && isContinuous(now)))) return;
    // 盤外的成交很少，不等：接上之後 💡 1 分鐘還沒有新的就查。
    if (!afterClose && !deps.flowing && market.at(now)?.extended && systemNow() - reconnectedAt < MICROS_PER_MINUTE) return;
    const viewed = afterClose ? [] : deps.viewed();
    /** 現在能不能查這一檔：沒在查、不在等著再試；盤中只補正在看的、今天還有次數的；收盤後看查過幾次（afterClosed）。 */
    const mayBackfill = (instrument: InstrumentId) => {
      if (backfilling.has(instrument) || (retries.get(instrument)?.at ?? -Infinity) > systemNow()) return false;
      if (!afterClose) return viewed.includes(instrument) && !noIntraday.has(instrument);
      const done = afterClosed.get(instrument);
      return !done || (done.tries < AFTER_CLOSE_TRIES && done.sent < AFTER_CLOSE_DAILY);
    };
    for (const range of bars.readyBackfills(now)) {
      if (mayBackfill(range.instrument)) requestBackfill(scheduler, range, afterClose);
    }
    for (const instrument of viewed) {
      if (!mayBackfill(instrument)) continue;
      // 先補的那一次可有可無（等交接分鐘結束一樣補得到）：次數不多時留給要補完的，只有接上之後一直沒成交、等不到交接分鐘的才先補。
      const range = bars.takeEarly(instrument, scheduler.spareBackfill(instrument, deps.cacheId) ? undefined : now - QUIET_MICROS);
      if (range) requestBackfill(scheduler, range, afterClose);
    }
  };

  /** 這段時間（行情時鐘）碰不碰得到這個交易日的盤外時段；從前一個交易日斷過來的，一定經過換日那一刻開盤的夜盤。 */
  const touchesExtended = (from: Micros, to: Micros) => entered.some((s) => s.extended && from < s.end && to > s.start);
  /**
   * 這幾檔 from～to 之間的 1 分 K（到價提醒的補判，alert-hours.ts）：今天的只有盤外那幾段（正規盤用快照的當天高低補查），以前的日子全部。直接問來源，不等 K 線的回補（那只補正在看的，
   * 而且換日之後前一天的缺口不再補）。算在那一檔盤中的次數裡。整份回空的當成查不到：那幾天一根都沒有的，分不出是沒成交還是來源沒有。
   */
  const extendedMinutes = async (ids: readonly InstrumentId[], from: Micros, to: Micros): Promise<ReadonlyMap<InstrumentId, readonly Bar[]>> => {
    const out = new Map<InstrumentId, readonly Bar[]>();
    const start = localParts(from, venue).day;
    const end = localParts(to, venue).day;
    // 盤外也有的市場一天的 1 分 K 比台股多好幾倍（美股最多 1,380 根）
    const days = 5 * Math.ceil((to - from) / (24 * 60 * MICROS_PER_MINUTE) + 1);
    for (const instrument of ids) {
      if (!deps.scheduler || deps.stopped) break;
      const outcome = await deps.scheduler.request<Bar[]>({
        kind: 'history.bar', key: `history.bar|${instrument}|alert|${from}|${to}`, estimateBytes: HISTORY_BYTES * days, expectData: false,
        intradayBackfill: instrument, ...(primary ? {} : { market: deps.cacheId }),
        isEmpty: (value) => value.length === 0, run: () => deps.adapter.historyBars({ instrument, interval: '1m', start, end }),
      });
      if (!outcome.ok || !outcome.value.length) continue;
      const list: Bar[] = [];
      for (const bar of outcome.value) {
        const session = bar.interval === '1m' && bar.start + MICROS_PER_MINUTE > from && bar.start < to ? market.at(bar.start) : undefined;
        if (session && market.isOpen(session.tradingDay) && (session.extended || session.tradingDay < tradingDay!)) list.push({ ...bar, tradingDay: session.tradingDay });
      }
      out.set(instrument, list.sort((a, b) => a.start - b.start));
    }
    return out;
  };

  /** 先補的那一次（range.early）補到哪裡不當成補好（整段之後照樣再補一次），回空也不當成來源出問題。 */
  const requestBackfill = (scheduler: Scheduler, range: Backfill, afterClose: boolean) => {
    const { instrument, early = false } = range;
    const day = range.tradingDay;
    const epoch = sessionsEpoch;
    const mine = Symbol(instrument);
    backfilling.set(instrument, mine);
    const sentOn = connections;
    const retryLater = () => {
      // 查到一半斷線又接上了：這次失敗是斷線之前的，不擋接上之後的那一次。
      if (sentOn !== connections) return;
      const times = retries.get(instrument)?.times ?? 0;
      retries.set(instrument, { at: systemNow() + Math.min(BACKFILL_RETRY_MICROS * 2 ** times, BACKFILL_RETRY_MAX_MICROS), times: times + 1 });
    };
    const snapshot = snapshots.get(instrument);
    void scheduler.request<Bar[]>({
      // 有夜盤的帶上時段改過幾次；沒有的時段不會改，和盤後收全市場的（sources/minute.ts）同名，同時要就只查一次。
      kind: 'history.bar', key: `history.bar|${instrument}|${day}${nights ? `|${epoch}` : ''}`, estimateBytes: HISTORY_BYTES * (market.hasExtended ? EXTENDED_DAY_FACTOR : 1),
      ...(afterClose ? {} : { intradayBackfill: instrument, ...(primary ? {} : { market: deps.cacheId }) }),
      // 今天有成交的才「該有資料」：一整天都沒成交的回空不算來源出問題。
      // 只看主要市場的：夜盤市場回空不能把整個來源停掉。
      expectData: !early && primary && !!snapshot && traded(snapshot),
      isEmpty: (value) => value.length === 0,
      // 排隊排到換了日：那一天的不用補了，也不能算進新的一天的次數。
      wanted: () => epoch === sessionsEpoch && tradingDay === day && calendar.tradingDayAt(venue, deps.now()) <= day,
      // 夜盤是前一個交易日開的：從那一天的日期查起；過了午夜才收的查到隔天。
      run: () => deps.adapter.historyBars({ instrument, interval: '1m', start: market.sessions(day)[0]!.opensOn, end: lastSession(day).endsOn }),
    }).then((outcome) => {
      // 送出去之後這一天的時段改了（日期的字串可能一樣）：這一份不用，下一個 tick 照新的時段再查。
      // 換日重來過、新的那一次自己有記的，不動它的。
      if (epoch !== sessionsEpoch) { if (early && backfilling.get(instrument) === mine) bars.earlyFailed(instrument); return; }
      if (bars.tradingDay !== day || (!outcome.ok && outcome.code === 'unwanted')) return;
      const replaced = outcome.ok ? bars.applyHistory(range, outcome.value) : 0;
      // 缺的那一段（剛訂到、斷線）裡的最高、最低，不用等到下一次刷新。
      if (outcome.ok) snapshots.fillFromMinutes(instrument, outcome.value);
      // 真的查了（有結果或查詢失敗）才算一次；預算不夠、停掉的沒有查。
      if (afterClose && (outcome.ok || outcome.reason === 'failed')) {
        const done = afterClosed.get(instrument) ?? { tries: 0, failed: false, sent: 0 };
        afterClosed.set(instrument, done);
        done.sent++;
        // 重新連上之前送的那一次才回失敗：不算在重新連上之後的那幾次裡。
        if (outcome.ok || sentOn === connections) { done.tries++; done.failed = !outcome.ok; }
        // 換好了才看還缺不缺：最後一次補齊了的不算放棄。
        if (done.tries >= AFTER_CLOSE_TRIES && (!outcome.ok || bars.pending(instrument))) log?.warn('core.backfill-gave-up', { venue: deps.venue, tries: done.tries });
      }
      if (outcome.ok) {
        log?.info('core.backfilled', { minutes: replaced, intraday: !afterClose, early, complete: !early && !bars.pending(instrument) });
        // 還沒補齊（來源的歷史 K 還沒更新到那裡）：隔一段時間再查。先補的那一次本來就還有一次。
        if (!early) {
          if (bars.pending(instrument)) retryLater(); else retries.delete(instrument);
        }
      } else if (outcome.reason === 'backfillUsed') {
        noIntraday.add(instrument);
        log?.warn('core.backfill-skipped', { venue: deps.venue, reason: outcome.reason, intraday: true });
      } else if (afterClose && outcome.reason === 'budget') {
        // 收盤後今天的次數或流量用完了：今天不會再有（隔一個交易日帳才歸零），不再試，只記一行。缺口留著。
        afterClosed.set(instrument, { tries: AFTER_CLOSE_TRIES, failed: false, sent: AFTER_CLOSE_DAILY });
        log?.warn('core.backfill-gave-up', { venue: deps.venue, reason: outcome.reason, code: outcome.code });
      } else {
        if (outcome.reason === 'budget') noIntraday.add(instrument);
        if (early) bars.earlyFailed(instrument);
        retryLater();
        log?.warn('core.backfill-skipped', { venue: deps.venue, reason: outcome.reason, code: outcome.code, intraday: !afterClose });
      }
    }).finally(() => { if (backfilling.get(instrument) === mine) backfilling.delete(instrument); });
  };

  /** 收盤後那一份裡這一檔的日 K：當天沒有成交（或開高低收缺一樣）的不寫。 */
  const dailyBar = (instrument: InstrumentId, day: TradingDay): Bar | undefined => {
    const s = snapshots.get(instrument);
    if (!s || s.tradingDay !== day || !traded(s)) return undefined;
    if (s.open === undefined || s.high === undefined || s.low === undefined || s.last === undefined) return undefined;
    const bar: Bar = {
      type: 'bar', v: 0, instrument, source: 'core', ts: s.ts, interval: '1d',
      start: localToMicros(parseInstrumentId(instrument).venue, day), tradingDay: day,
      open: s.open, high: s.high, low: s.low, close: s.last, volume: s.volume, final: true,
    };
    if (s.turnover !== undefined) bar.turnover = s.turnover;
    return bar;
  };

  /**
   * 把還沒寫進去的日 K 寫進去（同時只有一輪）：💡 每 1,000 根一批，每批等寫完再排下一批（全市場的不會一次塞滿寫入的佇列）。
   * 被丟掉的那幾根會回到 dailyTodo，下一個 tick 再寫一輪。正常關機時照樣開始、照樣寫完（stop() 等這一輪；帳上那個時段已經記成
   * 查過，重開不會再查，這時不寫就沒有了）。
   */
  const writeDaily = () => {
    if (dailyRunning || !dailyTodo.size || closingDay === undefined) return;
    const day = closingDay;
    dailyRunning = (async () => {
      const list = [...dailyTodo].sort();
      dailyTodo.clear();
      let written = 0;
      for (let i = 0; i < list.length; i += DAILY_BATCH) {
        if (closingDay !== day) return;
        const rows: BarRow[] = [];
        for (const instrument of list.slice(i, i + DAILY_BATCH)) {
          const bar = dailyBar(instrument, day);
          if (bar) rows.push({ table: 'bar', bar });
        }
        storage.enqueueBars(rows);
        // 排進去的那幾根（丟掉的已經回到 dailyTodo）：之前丟掉時記的日 K 缺口，跟著這一批標成補好。
        const kept = rows.filter(({ bar }) => !dailyTodo.has(bar.instrument));
        storage.resolveGaps(kept.map(({ bar }) => ({ instrument: bar.instrument, interval: '1d', tradingDay: day, from: bar.start, to: bar.start, reason: 'queue' })));
        for (const { bar } of kept) bus.publish(bar);
        written += kept.length;
        await storage.flush();
      }
      // 寫入失敗（試 3 次）丟掉的也回到 dailyTodo 了：這一輪一根都沒寫進去就算一次，連續 DAILY_TRIES 次就不再試。
      dailyStalls = list.some((instrument) => !dailyTodo.has(instrument)) ? 0 : dailyStalls + 1;
      if (dailyStalls >= DAILY_TRIES) {
        log?.warn('core.daily-gave-up', { instruments: dailyTodo.size });
        dailyTodo.clear();
      }
      log?.info('core.daily-written', { bars: written, left: dailyTodo.size });
    })().catch((error: unknown) => log?.error('core.daily-failed', error)).finally(() => { dailyRunning = undefined; });
  };

  /**
   * 從資料庫裡這一天的 1 分 K 合一根日 K 寫進去；沒有成交、不完整的不寫。讀的時候休市日改了的也不寫，照新的時段再合一次：
   * 資料庫的背景執行緒照順序做，改完歸屬之後才送的，會把改好的那一根又蓋回去。
   */
  const writeDailyOf = async (instrument: InstrumentId, day: TradingDay): Promise<boolean> => {
    const epoch = sessionsEpoch;
    const sessions = market.regular(day);
    const read = await storage.readBars({ instrument, interval: '1m', from: sessions[0]!.start, to: sessions.at(-1)!.end });
    if (epoch !== sessionsEpoch) { dailyDone.delete(instrument); return false; }
    const bar = dailyFromMinutes(read.bars, day, sessions);
    if (!bar) return false;
    const { written } = await storage.importDailyBars([bar]);
    // 已經有比較優先的來源的那一根：不蓋，也不推
    if (written) bus.publish(bar);
    return written > 0;
  };

  /** 還缺著的那一段碰得到算進日 K 的時段；只缺盤外的（美股），日 K 照樣合。 */
  const dailyPending = (id: InstrumentId) => {
    const gap = bars.pending(id);
    return gap !== undefined && (!market.hasExtended || market.regular(gap.tradingDay).some((s) => gap.from < s.end && gap.to >= s.start));
  };

  /**
   * 日 K 由 1 分 K 合的市場：收盤後，1 分 K 齊了的（缺口都用歷史 K 補好）每一檔合一根，同時只有一輪。補不齊的不寫，不留一根看起來
   * 正常、其實少了一段的日 K；缺口還開著，之後補歷史時再寫。寫的是 importDailyBars：不蓋掉比較優先的來源。
   */
  const writeMinuteDaily = () => {
    const day = tradingDay;
    if (dailyRunning || day === undefined || !market.isOpen(day) || dailyFailures >= DAILY_TRIES) return;
    const ready = (id: InstrumentId) => !dailyDone.has(id) && bars.closed(id) && !dailyPending(id);
    const list = bars.instruments().filter(ready);
    if (!list.length) return;
    for (const id of list) dailyDone.add(id);
    dailyRunning = (async () => {
      await storage.flush();
      let written = 0;
      for (const instrument of list) {
        // 等的時候又有要補的（例如佇列滿了丟掉的）：補好了 onBar 會讓它重合。
        if (tradingDay !== day || dailyPending(instrument)) continue;
        if (await writeDailyOf(instrument, day)) written++;
      }
      dailyFailures = 0;
      log?.info('core.daily-written', { bars: written, left: list.length - written });
    })().catch((error: unknown) => {
      dailyFailures++;
      for (const id of list) dailyDone.delete(id);
      log?.error('core.daily-failed', error);
    }).finally(() => { dailyRunning = undefined; });
  };

  const updateMarketState = (now: Micros) => {
    let next: MarketState = 'normal';
    const session = market.at(now);
    // 週六凌晨這種日曆日休市、夜盤還在開的不算休市。
    const trading = session !== undefined && market.isOpen(session.tradingDay);
    if (!trading && !market.isOpen(localParts(now, venue).day)) next = 'closed';
    // 盤外的本來就可能很久沒有成交，不看。
    else if (trading && !session.extended && session.tradingDay === tradingDay && !marketSeen && now >= session.start + NO_DATA_AFTER) {
      next = deps.sourceState !== undefined && deps.sourceState !== 'connected' ? 'sourceDown' : 'unknown';
    }
    if (next !== marketState) {
      marketState = next;
      log?.info('core.market-state', { state: next, ...(primary ? {} : { market: deps.cacheId }) });
      deps.onState(next);
    }
  };

  /**
   * 行情時鐘走到現在，這個市場該做的。shared 是全部市場共用的那幾件（訂閱、到價提醒、匯流排），主要市場在快照之後順便做。
   * 換日途中等它換完，這一次不做別的。
   */
  const tick = async (now: Micros, shared?: () => void) => {
    if (rolling) { await rolling; return; }
    if (tradingDay === undefined) return;
    const day = calendar.tradingDayAt(venue, now);
    if (day > tradingDay) await startRollover(day, now);
    bars.tick(now);
    snapshots.tick(now);
    shared?.();
    const system = systemNow();
    if (system - lastSnapshotFlush >= SNAPSHOT_FLUSH_MICROS) { snapshots.flush(); lastSnapshotFlush = system; }
    lookUpDemanded(system);
    if (!catalog && !instruments.size && !instrumentsRetrying && system >= nextInstrumentsAt) {
      const day = tradingDay;
      nextInstrumentsAt = system + instrumentsRetryMs * 1000;
      instrumentsRetrying = retryInstruments(day)
        .catch((error: unknown) => log?.error('core.instruments-retry-failed', error))
        .finally(() => { instrumentsRetrying = undefined; });
    }
    if (referencesPending && !referencesRetrying && system >= referencesPending.nextAt) {
      referencesRetrying = retryReferences(referencesPending)
        .catch((error: unknown) => log?.error('core.references-retry-failed', error))
        .finally(() => { referencesRetrying = undefined; });
    }
    backfill(now);
    if (dailyFromBars) writeMinuteDaily(); else writeDaily();
    updateMarketState(now);
  };

  return {
    venue, days: market, instruments, bars, liveStarted, snapshots, dropped, adopt, adoptAlerts, resume, dayChanged, expectChange, tick, phaseAt, switchesAtOpen, enterDay, offerReference, applyLive: snapshotOf,
    /** 啟動時的第一次換日。主要市場的由啟動等它做完；別的市場的不等，當成換日途中。 */
    begin: primary ? rollover : startRollover,
    get tradingDay() { return tradingDay; },
    get rolling() { return rolling; },
    /** 有人要的那幾檔變了：沒查過商品資料的馬上查（清單留在伺服器的市場）。 */
    demandChanged() { lookAt = -Infinity; },
    instrument: known,
    /** 照打的字找（清單留在伺服器的市場）；別的市場裝置自己有整份清單，回空的。 */
    search: (text: string): Instrument[] => (catalog?.search(text, instruments) ?? []).map((id) => known(id)!),
    find: (codes: readonly string[]): Instrument[] => (catalog?.find(codes) ?? []).map((id) => known(id)!),
    /** 換日換好、這一天的商品清單也有了：到價提醒的補查查得到東西。 */
    get ready() { return !rolling && preparedDay !== undefined; },
    /** 裝置要知道的這個市場現在的交易日（主要市場的不走這裡）；還沒換日過是 undefined。 */
    info: (): Omit<MarketDayInfo, 'market'> | undefined => {
      if (tradingDay === undefined) return undefined;
      const sessions = market.sessions(tradingDay);
      return { tradingDay, from: sessions[0]!.start, to: sessions.at(-1)!.end, revision, ...(history === undefined ? {} : { history }) };
    },
    /** 補了歷史：告訴裝置重拿。 */
    historyChanged() { history = (history ?? 0) + 1; deps.announce(); },
    get state() { return marketState; },
    instrumentDay: (id: InstrumentId) => dayOf.get(id),
    /** 這一天用參考價看過這一檔有沒有公司行動沒：unsure 是前一天沒成交、沒辦法比；還沒看過是 undefined。 */
    actionCheck: (id: InstrumentId, day: TradingDay): ActionCheck | undefined => {
      const checked = actionChecks.get(day);
      return checked?.compared.has(id) ? 'compared' : checked?.unsure.has(id) ? 'unsure' : undefined;
    },
    get actionChecksRevision() { return actionChecksRevision; },
    isContinuous,
    touchesExtended, extendedMinutes,
    /** 收到一筆今天的成交：有開盤的資料了（盤外的不算）。 */
    seen(trade: Trade) { if (!market.hasExtended || !market.place(trade)?.extended) marketSeen = true; },
    /** 來源重新連上、電腦醒來。之前查不到的多半是因為斷線：不用再等，資料來了就能再查。 */
    reconnected() {
      connections++;
      reconnectedAt = systemNow();
      retries.clear();
      for (const done of afterClosed.values()) if (done.failed) { done.tries = 0; done.failed = false; }
    },
    /** 今天的盤（到價提醒 4c）：和 phaseAt 一樣，另外分得出段與段中間（夜盤收了、日盤還沒開）。 */
    alertPhase: (now: Micros) => {
      const phase = phaseAt(now);
      return phase === 'pre' && openedAt(market, tradingDay!, now) <= now ? 'break' as const : phase;
    },
    /** since 之後今天還開著的第一段是什麼時候開的；都收了是最後一段（到價提醒 4c：中斷從這裡算起）。 */
    openAfter: (since: Micros) => {
      if (tradingDay === undefined) return undefined;
      const sessions = market.regular(tradingDay);
      return (sessions.find((s) => s.end > since) ?? sessions.at(-1)!).start;
    },
    status: (): MarketDayStatus => ({
      tradingDay, market: marketState, instruments: instruments.size, instrumentsFailure,
      referencesMissing: referencesPending && { tries: referencesPending.tries, gaveUp: referencesPending.nextAt === Infinity },
      lateBars: bars.lateCount, snapshotRefreshes: snapshots.refreshCount,
    }),
    /** 關機時要等的：還在做的換日、清單與參考價的重查；快照；日 K。 */
    pending: { rollover: () => rolling, instruments: () => instrumentsRetrying ?? lookingUp ?? catalog?.idle(), references: () => referencesRetrying, reassigned: () => reassigning, snapshots: () => snapshots.idle(), daily: () => dailyRunning },
  };
}
