// K 棒合成（docs/tasks/skeleton.md 3a 第 3 點、草案 2.5）：從即時的逐筆組出整股的 1 分 K。
// - 哪一筆歸哪一根、算哪個交易日照 @istock/model 的 minuteBarOf（市場規則）：試撮、零股、盤後定價不算；13:30 收盤與延後收盤的整股成交
//   併進 13:29 那一根。不比日曆日：夜盤過了午夜照樣算進同一個交易日。下面寫的時刻是台股的。
// - 開盤價與收盤價照成交的時間（ts）決定，同一個時間的照收到的先後：晚到的成交不會改錯開盤或收盤價。
// - 一根在「結束時間加寬限（💡 行情時鐘的 2 秒）」或收到下一分鐘的成交時收完；收完之後才到的成交照樣算進去、再送一次同一個 start
//   的那一根，另外記「晚到」的次數。收盤前最後一根（13:29）的結束時間是 14:00：延後收盤的那一筆最晚 13:33 才到。
// - 歷史與即時的交接：盤中才開始收、伺服器重開、來源斷線時，第一筆即時成交所在的那一分鐘是「交接分鐘」，標成不完整（incomplete）；
//   從缺資料的那一分鐘到交接分鐘，等交接分鐘結束、預算允許時用歷史 K 換掉（由核心經查詢的排程去查）。同一分鐘不會同時算歷史又算即時。
// - 開始收之前那幾分鐘的成交晚到（電腦睡著前送到一半、來源重連時重播的）不算「第一筆即時成交」：當成接上的話，缺口只記到那一分鐘，
//   後面整段斷掉的時間不會有人補（docs/tasks/gap-backfill.md 3.2）。那一分鐘沒有即時的那一根時也不合成：只有這幾筆，合出來的會蓋掉
//   重開之前寫好的那一根；當成缺口等歷史 K。
// - 收盤後（最後一根收完）：還在等第一筆成交、停掉之後沒再開始、重開之後沒再收的那幾檔，缺的那一段一直到最後一根都記成缺口，
//   盤後用歷史 K 補；這樣整天的 1 分 K 才齊（分鐘 K 的歷史）。日 K 不從這裡合：核心用收盤後那一份全市場快照寫。
// - 歷史 K 沒有某一分鐘、即時卻收過那一分鐘的成交：來源的歷史 K 還沒更新到那裡，這一段不算補好（交接分鐘也還是不完整），之後再查。
// - 即時合成的那一份另外留著（onLiveBar，寫進 bar_live），不被歷史 K 蓋掉：第 8 段拿它和來源的歷史 K 對照。
// - 只合成「正在收」（liveStarted 之後、liveStopped 之前）的那一檔：來源在「訂到了」的回應回來之前就推、退訂之後還在推的成交不合成
//   （那幾分鐘本來就在交接分鐘或缺口裡，等歷史 K）。停掉之後才到、但屬於已經在收的那一分鐘的（晚到的）照樣算進去。
import { localParts, marketDays, MICROS_PER_MINUTE, MICROS_PER_SECOND, minuteBarOf, parseInstrumentId } from '@istock/model';
import type { Bar, InstrumentId, MarketDays, Micros, SessionTime, Trade, TradingDay, Venue } from '@istock/model';
import { inSessions } from './daily.ts';

export type BarChange = 'forming' | 'final' | 'late' | 'history';

export interface GapRange {
  instrument: InstrumentId;
  tradingDay: TradingDay;
  /** 第一根接不起來的 K 棒的 start。 */
  from: Micros;
  /** 最後一根（交接分鐘）的 start。 */
  to: Micros;
}

export interface BarEvents {
  /** 正式的那一根變了：形成中的、收完的、晚到改了的、被歷史 K 換掉的。核心送進匯流排；收完的寫進資料庫。 */
  onBar(bar: Bar, change: BarChange): void;
  /** 即時合成的那一根收完了（或晚到改了）：寫進 bar_live。 */
  onLiveBar(bar: Bar): void;
  /** 發現接不起來的那幾分鐘（要用歷史 K 補）。 */
  onGap(gap: GapRange): void;
  /** 那幾分鐘用歷史 K 補好了。 */
  onGapResolved(gap: GapRange): void;
}

export interface BarSynthesizerOptions {
  priceDecimals(instrument: InstrumentId): number;
  /**
   * 指數：量與成交金額用推播帶的累計（cumVolume、cumTurnover）的差算，不是「價格 × 量」（指數的價格不是成交價），訂上時補送的舊推播
   * 也不會多加；推播只有價格（量 0）時，有沒有成交改看有沒有收到（補缺口時判斷歷史 K 齊了沒）。
   */
  isIndex?(instrument: InstrumentId): boolean;
  /**
   * 逐筆成交不是全部（美股不送零股）：量與成交金額也用累計的差。這一分鐘開始前的累計不知道時，從第一筆成交之前算起；
   * 累計比這幾筆加起來還少的（來源沒給、重送的）用加起來的。
   */
  partialTrades?: boolean;
  /** 💡 收完的寬限（行情時鐘），預設 2 秒；第 8 段照真的延遲調。 */
  graceMicros?: number;
  /** 每個市場的時段與交易日（核心給自己的行事曆，含使用者標的臨時休市）；不給就照市場規則。 */
  days?(venue: Venue): MarketDays;
  /** 成交金額＝價格 × 數量 × 它（期貨的契約乘數）；不給就是 1。 */
  multiplier?(instrument: InstrumentId): number;
  events: BarEvents;
}

interface Working {
  start: Micros;
  open: number;
  openTs: Micros;
  high: number;
  low: number;
  close: number;
  closeTs: Micros;
  volume: number;
  /** 價格 × 股數的合計：成交值最後才除掉價格的小數位數、四捨五入（和 @istock/model 的 barsFromTrades 一樣）。 */
  sum: number;
  ts: Micros;
  final: boolean;
  incomplete: boolean;
  /** 最後一次送出去的成交值：價格的小數位數之後變了，bars() 還是給送出去的那個（和以前存整根 Bar 時一樣）。 */
  turnover?: number | undefined;
  /** 指數、逐筆不是全部的：這一分鐘收到的最大累計量、累計成交金額，與這一分鐘開始前的（不知道的是 undefined）。 */
  cumVolume?: number | undefined;
  cumTurnover?: number | undefined;
  baseVolume?: number | undefined;
  baseTurnover?: number | undefined;
}

interface State {
  instrument: InstrumentId;
  venue: Venue;
  market: MarketDays;
  /** 今天有開的每一段，照時間排。 */
  sessions: readonly SessionTime[];
  live: Map<Micros, Working>;
  /**
   * 正式的那一根是歷史 K 的分鐘與那一根。其餘分鐘正式的那一根就是即時合成的（toBar(live)），不另外存一份：
   * 一天下來 200 檔約 5 萬根，多存一份 Bar 約 15 MB（記憶體那一串，docs/tasks/results/server-memory.md）。
   */
  history: Map<Micros, Bar>;
  /** 等第一筆即時成交：缺資料從這一分鐘開始。 */
  awaiting?: Micros | undefined;
  /** 最近一次開始收所在的那一分鐘：比它早的成交不算接上了。 */
  startedMinute?: Micros | undefined;
  /** 斷掉（或伺服器重開）之後重新開始收、還沒先補過（takeEarly）。 */
  early?: boolean;
  /** 交接分鐘（標成不完整的那一根）。 */
  handoff?: Micros | undefined;
  /** 要用歷史 K 換掉的範圍（含頭含尾）。 */
  pending?: { from: Micros; to: Micros } | undefined;
  /** 指數、逐筆不是全部的：到現在收到的最大累計量、累計成交金額（下一分鐘的起點）。 */
  cumVolume?: number | undefined;
  cumTurnover?: number | undefined;
  /** 同上：最後一次收到累計量、累計成交金額的那一分鐘（不是上一分鐘就當成這一分鐘開始前的累計不知道：停收過、推播停過）。 */
  cumVolumeMinute?: Micros | undefined;
  cumTurnoverMinute?: Micros | undefined;
  /** 即時資料停掉的時間（斷線、退訂）；下一次開始時從這裡算缺口。 */
  stoppedAt?: Micros | undefined;
  /** 伺服器重開前已經寫進資料庫的最後一根的下一分鐘（水位）；那一根只收到一部分時是它自己。 */
  resumeFrom?: Micros | undefined;
  /** 收盤後已經把缺的那一段記成缺口了。 */
  closed?: boolean;
  /** 正在收即時成交（liveStarted 之後、liveStopped 之前）。 */
  receiving?: boolean;
}

export interface Backfill extends GapRange {
  /** 重新接上就先補的那一次（takeEarly）：補到哪裡都不當成補好。 */
  early?: boolean;
}

export interface BarSynthesizer {
  /** 換到這一個交易日：前一天的狀態全部清掉。 */
  reset(tradingDay: TradingDay): void;
  /**
   * 臨時休市標在（或取消在）夜盤開始之後：收到的都不動，改算成這一個交易日的；收到哪裡、還缺哪一段照新的時段算。
   * 新的時段裡缺的那一段（原本不是這一天的）由呼叫的人用 liveStopped、liveStarted 記。
   */
  reassign(tradingDay: TradingDay, now: Micros): void;
  readonly tradingDay: TradingDay | undefined;
  /** 一筆即時成交。只合成正在收的那一檔（其他的不理，見檔頭）。 */
  trade(trade: Trade): void;
  /** 行情時鐘走到 now：寬限到了的收完。 */
  tick(now: Micros): void;
  /** 開始收這一檔的即時成交（訂閱、重連）。沒停過的不能再開始一次：會當成從開盤就缺（核心一律經過 MarketDay.liveStarted）。 */
  liveStarted(instrument: InstrumentId, at: Micros): void;
  /** 這一檔的即時成交停了（斷線、退訂）：形成中的那一根標成不完整。 */
  liveStopped(instrument: InstrumentId, at: Micros): void;
  /** 伺服器重開：資料庫裡已經寫到 lastStart 那一根，之後從下一分鐘算缺口；那一根只收到一部分（incomplete）的從它自己算。 */
  resumeAfter(instrument: InstrumentId, lastStart: Micros, incomplete?: boolean): void;
  /** 交接分鐘已經結束、可以去查歷史 K 的範圍。 */
  readyBackfills(now: Micros): Backfill[];
  /**
   * 斷掉之後重新開始收：不等交接分鐘結束，先拿一次缺的那幾分鐘（到開始收的前一分鐘為止）。每次重新開始只給一次，拿了就沒有了。
   * 只是讓畫面早一點補上：補到哪裡不當成補好，整段照樣等 readyBackfills 再補一次。
   * 給 quietSince 時，只拿那時候以前就開始收、到現在還沒有新成交的（冷門股：等不到交接分鐘，缺的那一段會一直不補）。
   */
  takeEarly(instrument: InstrumentId, quietSince?: Micros): Backfill | undefined;
  /** 先補的那一次沒查成：還在收的話，可以再拿一次（一直沒有新成交的，不然要等到收盤）。 */
  earlyFailed(instrument: InstrumentId): void;
  /** 等著用歷史 K 換掉的範圍（還沒到時間的也算）。 */
  pending(instrument: InstrumentId): Backfill | undefined;
  /** 收盤後已經把缺的那一段記成缺口了（沒有缺口時，今天的 1 分 K 就齊了）。 */
  closed(instrument: InstrumentId): boolean;
  /** 加一段要用歷史 K 換掉的範圍（例如寫入的佇列滿了丟掉的那一段，盤後補）。 */
  addPending(gap: GapRange): void;
  /** 用歷史 K 換掉 range 裡的每一根；回傳換掉了幾根。 */
  applyHistory(range: Backfill, history: readonly Bar[]): number;
  /** 今天正式的 1 分 K（照 start 排）。 */
  bars(instrument: InstrumentId): Bar[];
  /** 今天即時合成的那一份。 */
  liveBars(instrument: InstrumentId): Bar[];
  instruments(): InstrumentId[];
  readonly lateCount: number;
}

export function createBarSynthesizer(options: BarSynthesizerOptions): BarSynthesizer {
  const partial = options.partialTrades === true;
  const grace = options.graceMicros ?? 2 * MICROS_PER_SECOND;
  const states = new Map<InstrumentId, State>();
  let day: TradingDay | undefined;
  let late = 0;

  const state = (instrument: InstrumentId): State => {
    let st = states.get(instrument);
    if (!st) {
      const { venue } = parseInstrumentId(instrument);
      const market = options.days?.(venue) ?? marketDays(venue);
      st = { instrument, venue, market, sessions: market.sessions(day!), live: new Map(), history: new Map() };
      states.set(instrument, st);
    }
    return st;
  };

  const lastSession = (st: State) => st.sessions.at(-1)!;
  /** 今天第一段的開盤、最後一段收盤前的最後一根。 */
  const sessionOpen = (st: State) => st.sessions[0]!.start;
  const lastBucket = (st: State) => lastSession(st).end - MICROS_PER_MINUTE;
  /** 一根的結束時間：每一段收盤前最後一根到那一段的 lateUntil（台股 14:00，延後收盤的成交也在這一根）。 */
  const barEnd = (st: State, start: Micros) => st.sessions.find((s) => s.end - MICROS_PER_MINUTE === start)?.lateEnd ?? start + MICROS_PER_MINUTE;
  const minuteFloor = (ts: Micros) => ts - (((ts % MICROS_PER_MINUTE) + MICROS_PER_MINUTE) % MICROS_PER_MINUTE);

  /** 價格 × 股數的合計換成成交金額。 */
  const amount = (st: State, sum: number) => Math.round((sum * (options.multiplier?.(st.instrument) ?? 1)) / 10 ** options.priceDecimals(st.instrument));

  const toBar = (st: State, w: Working): Bar => {
    let volume = w.volume;
    let turnover: number | undefined = amount(st, w.sum);
    if (options.isIndex?.(st.instrument)) {
      // 指數：累計的差。這一分鐘開始前的累計不知道（盤中才開始收、停收再開、上一分鐘整分鐘沒收到）：量用這幾筆的量加起來
      // （每一筆是和上一筆累計的差），成交金額不寫。
      // 沒有累計成交金額時也不寫（價格 × 量對指數沒有意義）。
      if (w.cumVolume !== undefined && w.baseVolume !== undefined) volume = Math.max(0, w.cumVolume - w.baseVolume);
      turnover = w.cumTurnover !== undefined && w.baseTurnover !== undefined ? Math.max(0, w.cumTurnover - w.baseTurnover) : undefined;
    } else if (partial) {
      if (w.cumVolume !== undefined && w.baseVolume !== undefined) volume = Math.max(volume, w.cumVolume - w.baseVolume);
      if (w.cumTurnover !== undefined && w.baseTurnover !== undefined) turnover = Math.max(turnover, w.cumTurnover - w.baseTurnover);
    }
    return {
      type: 'bar', v: 0, instrument: st.instrument, source: 'core', ts: w.ts, interval: '1m', start: w.start, tradingDay: day!,
      open: w.open, high: w.high, low: w.low, close: w.close, volume,
      ...(turnover !== undefined ? { turnover } : {}), final: w.final,
      ...(w.incomplete ? { incomplete: true } : {}),
    };
  };

  /** 即時的那一根變了：正式的那一根不是歷史 K 時跟著改。 */
  const publish = (st: State, w: Working, change: BarChange) => {
    if (st.history.has(w.start)) return;
    const bar = toBar(st, w);
    w.turnover = bar.turnover;
    options.events.onBar(bar, change);
  };

  const finalize = (st: State, w: Working) => {
    w.final = true;
    options.events.onLiveBar(toBar(st, w));
    publish(st, w, 'final');
  };

  const mergePending = (st: State, gap: { from: Micros; to: Micros }) => {
    st.pending = st.pending ? { from: Math.min(st.pending.from, gap.from), to: Math.max(st.pending.to, gap.to) } : { ...gap };
  };

  const gapOf = (st: State, range: { from: Micros; to: Micros }): GapRange => ({ instrument: st.instrument, tradingDay: day!, from: range.from, to: range.to });

  /** 收盤後：缺的那一段（還在等第一筆、停掉之後、重開之後）一直到最後一根記成缺口。 */
  const closeDay = (st: State) => {
    st.closed = true;
    const last = lastBucket(st);
    const end = barEnd(st, last);
    // 三個來源取最早的（不是哪個有就用哪個：重開之後才停的，缺口要從水位算）。
    const known: Micros[] = [];
    if (st.awaiting !== undefined) known.push(st.awaiting);
    // 停掉時形成中的那一根標了不完整（收盤前最後一根到 14:00 才收完），從那一根開始補。
    if (st.stoppedAt !== undefined && st.stoppedAt < end) known.push(Math.min(minuteFloor(st.stoppedAt), last));
    if (st.resumeFrom !== undefined && st.resumeFrom <= last) known.push(st.resumeFrom);
    const from = known.length > 0 ? Math.min(...known) : undefined;
    // 之後再開始收（例如盤後又看這一檔、收盤後重開而來源晚幾秒才連上）時，從最後一根之後算：缺的那一段已經記成缺口了，或水位說
    // 都寫好了。三個都沒有的（例如只從資料庫帶回缺口）不知道缺不缺，之後開始收時照樣從開盤補。
    if (from !== undefined || st.stoppedAt !== undefined || st.resumeFrom !== undefined) st.stoppedAt = end;
    st.awaiting = undefined;
    st.resumeFrom = undefined;
    if (from === undefined) return;
    const gap = { from: Math.max(from, sessionOpen(st)), to: last };
    mergePending(st, gap);
    options.events.onGap(gapOf(st, gap));
  };

  return {
    reset(tradingDay) {
      day = tradingDay;
      states.clear();
    },
    reassign(tradingDay, now) {
      if (day === undefined || day === tradingDay) return;
      for (const st of states.values()) {
        st.sessions = st.market.sessions(tradingDay);
        st.closed = false;
        // 一直在收的：原本那一天收盤時記的「停在收盤」不算（缺的那一段已經在 pending 裡）。
        if (st.receiving) st.stoppedAt = undefined;
        /** 這一段時間碰不碰得到新的時段。 */
        const overlaps = (from: Micros, to: Micros) => st.sessions.some((s) => from < s.end && to >= s.start);
        // 原本等的、要補的整段都在休市的那個白天：不用了。
        if (st.awaiting !== undefined && !overlaps(st.awaiting, now)) st.awaiting = undefined;
        if (st.pending && !overlaps(st.pending.from, st.pending.to)) {
          options.events.onGapResolved(gapOf(st, st.pending));
          st.pending = undefined;
        }
        for (const [start, bar] of st.history) st.history.set(start, { ...bar, tradingDay });
      }
      day = tradingDay;
    },
    get tradingDay() { return day; },
    get lateCount() { return late; },

    trade(trade) {
      if (day === undefined || trade.trial || (trade.session ?? 'regular') !== 'regular') return;
      const st = states.get(trade.instrument);
      if (!st) return;
      const bar = minuteBarOf(trade, st.market);
      if (bar?.tradingDay !== day) return;
      const { start } = bar;
      let w = st.live.get(start);
      if (!st.receiving && !w) return;
      if (st.startedMinute !== undefined && start < st.startedMinute) {
        // 開始收之前那幾分鐘的成交晚到：那一分鐘不一定收齊，算進缺口；繼續等開始收之後的第一筆。
        if (st.awaiting !== undefined) st.awaiting = Math.min(st.awaiting, start);
        else if (!w && !st.history.has(start) && !(st.pending && st.pending.from <= start && start <= st.pending.to)) {
          mergePending(st, { from: start, to: start });
          options.events.onGap(gapOf(st, { from: start, to: start }));
        }
        if (!w) return;
      } else if (st.awaiting !== undefined) {
        // 交接：第一筆即時成交所在的那一分鐘只有後半段，前面缺的那幾分鐘等歷史 K。
        const gap = { from: Math.min(st.awaiting, start), to: start };
        st.awaiting = undefined;
        st.handoff = start;
        mergePending(st, gap);
        options.events.onGap(gapOf(st, gap));
      }
      const index = options.isIndex?.(trade.instrument) === true;
      const totals = index || partial;
      if (!w) {
        w = { start, open: trade.price, openTs: trade.ts, high: trade.price, low: trade.price, close: trade.price, closeTs: trade.ts, volume: 0, sum: 0, ts: trade.ts, final: false, incomplete: start === st.handoff };
        if (totals) {
          // 這一分鐘開始前的累計：指數一天的第一分鐘（開盤那一分鐘）從 0 算；其他的只在上一分鐘收過累計、這一分鐘不是交接時
          // 用前面收過的最大的。停收再開（退訂再訂、重連、判定行情停了、電腦睡著）或推播自己停過一陣子，中間那段的量不算進這一根。
          const first = index && start === sessionOpen(st);
          const previous = start - MICROS_PER_MINUTE;
          const known = start !== st.handoff;
          w.baseVolume = first ? 0 : known && st.cumVolumeMinute === previous ? st.cumVolume : undefined;
          w.baseTurnover = first ? 0 : known && st.cumTurnoverMinute === previous ? st.cumTurnover : undefined;
          if (partial) {
            // 不知道的從這一筆之前算起：今天的第一筆、冷門股上一分鐘沒有成交、交接的那一分鐘。中間只有零股的那幾分鐘不補。
            if (trade.cumVolume !== undefined) w.baseVolume ??= trade.cumVolume - trade.size;
            if (trade.cumTurnover !== undefined) w.baseTurnover ??= trade.cumTurnover - amount(st, trade.price * trade.size);
          }
        }
        st.live.set(start, w);
      } else {
        if (trade.ts < w.openTs) { w.open = trade.price; w.openTs = trade.ts; }
        if (trade.ts >= w.closeTs) { w.close = trade.price; w.closeTs = trade.ts; }
        if (trade.price > w.high) w.high = trade.price;
        if (trade.price < w.low) w.low = trade.price;
        if (trade.ts > w.ts) w.ts = trade.ts;
      }
      w.volume += trade.size;
      w.sum += trade.price * trade.size;
      if (partial && st.cumVolumeMinute !== undefined && st.cumVolumeMinute > start) {
        // 晚到的（收盤集合競價那一筆在盤後的成交之後才來）：累計已經含了後面那幾分鐘的，只算這一筆自己的；後面那幾分鐘的起點跟著往上，不重複算。
        if (trade.cumVolume !== undefined && trade.cumVolume > (w.cumVolume ?? 0)) {
          const money = amount(st, trade.price * trade.size);
          if (w.cumVolume !== undefined) w.cumVolume += trade.size;
          if (w.cumTurnover !== undefined) w.cumTurnover += money;
          for (const later of st.live.values()) {
            if (later.start <= start || later.final) continue;
            if (later.baseVolume !== undefined && later.baseVolume < trade.cumVolume) later.baseVolume += trade.size;
            if (later.baseTurnover !== undefined && trade.cumTurnover !== undefined && later.baseTurnover < trade.cumTurnover) later.baseTurnover += money;
            // 收過的累計也跟著往上：之後沒有別的成交時，那一分鐘的零股才不會不見。
            if (later.cumVolume !== undefined && later.cumVolume < trade.cumVolume) later.cumVolume += trade.size;
            if (later.cumTurnover !== undefined && trade.cumTurnover !== undefined && later.cumTurnover < trade.cumTurnover) later.cumTurnover += money;
            publish(st, later, 'forming');
          }
          st.cumVolume = Math.max(st.cumVolume ?? 0, trade.cumVolume);
          if (trade.cumTurnover !== undefined) st.cumTurnover = Math.max(st.cumTurnover ?? 0, trade.cumTurnover);
        }
      } else if (totals) {
        // 取最大的：補送的舊推播累計比較小，不會把這一分鐘拉回去，也不多加。
        if (trade.cumVolume !== undefined) {
          st.cumVolume = Math.max(st.cumVolume ?? 0, trade.cumVolume);
          w.cumVolume = Math.max(w.cumVolume ?? 0, trade.cumVolume);
          st.cumVolumeMinute = Math.max(st.cumVolumeMinute ?? -Infinity, start);
        }
        if (trade.cumTurnover !== undefined) {
          st.cumTurnover = Math.max(st.cumTurnover ?? 0, trade.cumTurnover);
          w.cumTurnover = Math.max(w.cumTurnover ?? 0, trade.cumTurnover);
          st.cumTurnoverMinute = Math.max(st.cumTurnoverMinute ?? -Infinity, start);
        }
      }
      if (w.final) {
        late++;
        options.events.onLiveBar(toBar(st, w));
        publish(st, w, 'late');
        return;
      }
      // 收到下一分鐘的成交：前面還在形成中的都收完。
      for (const other of st.live.values()) if (!other.final && other.start < start) finalize(st, other);
      publish(st, w, 'forming');
    },

    tick(now) {
      if (day === undefined) return;
      for (const st of states.values()) {
        for (const w of st.live.values()) if (!w.final && now >= barEnd(st, w.start) + grace) finalize(st, w);
        if (!st.closed && now >= lastSession(st).lateEnd + grace) closeDay(st);
      }
    },

    liveStarted(instrument, at) {
      if (day === undefined) return;
      const st = state(instrument);
      st.receiving = true;
      const open = sessionOpen(st);
      // 重開之前已經寫到前一段的最後一根（例如夜盤收了、早上才重開）：那一段收完了，不從那裡算缺口。還在收延後的成交時照舊。
      // 最後一段不看：延後收盤的那一筆可能還沒收到（台股只有這一段）。
      const finished = st.sessions.find((s) => s !== lastSession(st) && s.end === st.resumeFrom && at >= s.lateEnd);
      if (finished) st.resumeFrom = finished.lateEnd;
      const known = [st.stoppedAt, st.resumeFrom, st.awaiting].filter((v): v is Micros => v !== undefined);
      const from = Math.max(known.length > 0 ? Math.min(...known) : open, open);
      const resumed = st.stoppedAt !== undefined || st.resumeFrom !== undefined;
      st.stoppedAt = undefined;
      st.resumeFrom = undefined;
      const last = lastSession(st);
      // 這個交易日收完的那個日曆日也過了（週末、休市日還沒換日）：不補。
      if (at <= from || localParts(at, st.venue).day > last.endsOn) return;
      if (at >= last.end) {
        // 收盤後才開始：今天不會再有一般的成交，從缺的那一分鐘到最後一根直接等歷史 K。
        if (from < last.lateEnd) {
          const gap = { from: minuteFloor(Math.min(from, lastBucket(st))), to: lastBucket(st) };
          mergePending(st, gap);
          options.events.onGap(gapOf(st, gap));
        }
        return;
      }
      // 停的那一陣子都在兩段中間（夜盤收了、日盤還沒開）：沒有缺資料。
      if (!st.sessions.some((s) => from < s.lateEnd && at > s.start)) return;
      st.awaiting = minuteFloor(from);
      st.startedMinute = minuteFloor(at);
      if (resumed) st.early = true;
    },

    liveStopped(instrument, at) {
      if (day === undefined) return;
      const st = state(instrument);
      st.receiving = false;
      st.early = false;
      // 保留最早缺資料的那一分鐘：還在等第一筆就停了（缺口從等的那一分鐘算）、停了兩次（斷線中又退訂）都不能蓋掉前面的。
      st.stoppedAt = Math.min(at, st.stoppedAt ?? at, st.awaiting ?? at);
      st.awaiting = undefined;
      for (const w of st.live.values()) {
        if (w.final || w.incomplete) continue;
        // 形成中的那一根少了後面的成交：標成不完整，之後跟著缺口一起用歷史 K 換掉（停在下一分鐘的開頭、寬限還沒到時，
        // 形成中的是前一分鐘那一根：缺口從那一根開始算）。
        w.incomplete = true;
        st.stoppedAt = Math.min(st.stoppedAt, w.start);
        publish(st, w, 'forming');
      }
    },

    resumeAfter(instrument, lastStart, incomplete = false) {
      if (day === undefined) return;
      const st = state(instrument);
      st.resumeFrom = incomplete ? lastStart : lastStart + MICROS_PER_MINUTE;
    },

    readyBackfills(now) {
      if (day === undefined) return [];
      const out: Backfill[] = [];
      for (const st of states.values()) {
        if (st.pending && now >= barEnd(st, st.pending.to) + grace) out.push(gapOf(st, st.pending));
      }
      return out;
    },

    takeEarly(instrument, quietSince) {
      const st = states.get(instrument);
      if (!st?.early || st.startedMinute === undefined) return undefined;
      if (quietSince !== undefined && (st.awaiting === undefined || st.startedMinute > quietSince)) return undefined;
      st.early = false;
      const known = [st.awaiting, st.pending?.from].filter((v): v is Micros => v !== undefined);
      const range = { from: Math.min(...known), to: st.startedMinute - MICROS_PER_MINUTE };
      if (known.length === 0 || range.from > range.to) return undefined;
      // 補回來的會寫進資料庫、水位往前走：還沒接上（沒有記過缺口）就重開的話，要靠這一筆才知道中間還沒確定補齊。
      // 只記還沒記過的那一段：連同舊缺口一起記的話，兩段分開補完時誰都蓋不到這一筆，會一直留著。
      if (st.awaiting !== undefined && st.awaiting <= range.to) options.events.onGap(gapOf(st, { from: st.awaiting, to: range.to }));
      return { ...gapOf(st, range), early: true };
    },

    earlyFailed(instrument) {
      const st = states.get(instrument);
      if (st?.receiving) st.early = true;
    },

    pending(instrument) {
      const st = states.get(instrument);
      return st?.pending && gapOf(st, st.pending);
    },
    closed: (instrument) => states.get(instrument)?.closed === true,

    addPending(gap) {
      if (day === undefined || gap.tradingDay !== day) return;
      mergePending(state(gap.instrument), gap);
    },

    applyHistory(range, history) {
      if (day === undefined || range.tradingDay !== day) return 0;
      const st = state(range.instrument);
      const before = st.pending;
      let replaced = 0;
      const covered = new Set<Micros>();
      for (const bar of history) {
        if (bar.instrument !== range.instrument || bar.interval !== '1m' || bar.start < range.from || bar.start > range.to) continue;
        // 兩段中間的、不屬於這一天的（來源照日期給，臨時休市它不知道）不收。
        if (!inSessions(bar.start, st.sessions)) continue;
        const { incomplete: _drop, seq: _seq, ...rest } = bar;
        // 交易日照核心的：來源不知道使用者標的臨時休市。
        const final: Bar = { ...rest, tradingDay: day, final: true };
        st.history.set(bar.start, final);
        options.events.onBar(final, 'history');
        covered.add(bar.start);
        replaced++;
      }
      if (st.handoff !== undefined && covered.has(st.handoff)) st.handoff = undefined;
      // 先補的那一次可能是空的或只有一半，看不出補齊了沒有：之前還沒補好的缺口留著，等補完的那一次。
      if (range.early) return replaced;
      // 即時收過成交的分鐘歷史 K 卻沒有：來源的歷史 K 還沒更新到那裡，這一段還不算補好（之後再查）。
      const index = options.isIndex?.(st.instrument) === true;
      for (const w of st.live.values()) {
        if ((w.volume > 0 || index) && w.start >= range.from && w.start <= range.to && !covered.has(w.start)) return replaced;
      }
      // 換的時候又多了要補的（例如寫入的佇列滿了，剛換上的被丟掉）：留著下一次補，這一段也還不算補好。
      if (st.pending !== before) return replaced;
      // 只補到缺口的一部分（查的時候缺口又變大了）：留著，等整段補到了再一起算。
      if (!st.pending || st.pending.from < range.from || st.pending.to > range.to) return replaced;
      st.pending = undefined;
      options.events.onGapResolved(range);
      return replaced;
    },

    bars(instrument) {
      const st = states.get(instrument);
      if (!st) return [];
      const out = [...st.history.values()];
      for (const w of st.live.values()) {
        if (st.history.has(w.start)) continue;
        const bar = toBar(st, w);
        out.push(w.turnover === undefined ? bar : { ...bar, turnover: w.turnover });
      }
      return out.sort((a, b) => a.start - b.start);
    },
    liveBars(instrument) {
      const st = states.get(instrument);
      return st ? [...st.live.values()].sort((a, b) => a.start - b.start).map((w) => toBar(st, w)) : [];
    },
    instruments: () => [...states.keys()],
  };
}
