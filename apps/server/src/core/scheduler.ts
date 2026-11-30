// 查詢的排程（docs/tasks/skeleton.md 3a 第 5 點與〈永豐的使用限制〉）：向來源的每一次查詢（快照、歷史 K、商品資料）都經過這裡。
// 永豐的使用規範寫明同一天多次超過限制會停用帳號與 IP，停了改不回來，所以：
// - 送出前先在三個帳上預留：短時間窗裡的次數（💡 每 10 秒 10 次，官方 50 次）、K 線歷史一天的次數（💡 54 次，官方盤中 270 次；
//   官方沒寫「盤中」是哪一段，照最嚴的讀：整個交易日都算）、每日流量（💡 來源回報的每日上限的兩成）。
//   短時間窗不夠的排隊等；一天的次數或流量不夠的不送（回 budget），由呼叫的人改到之後（例如盤後）。
// - 同樣的請求（key 相同）還在等或在送的，合併成一個。
// - 盤中補 K 棒：每檔每天最多 💡 1 次（intradayBackfill）。
// - 收到「超過限制」，或該有資料卻回空的結果：當天停掉向這個來源的所有查詢（即時訂閱照舊），停掉的狀態存進 userdata.sqlite
//   （D-005：清掉行情也不會不見），重開也照樣停著，隔一個交易日才恢復。
// 短時間窗用系統時鐘（來源的限制是真實的時間）；交易日用行情時鐘（由呼叫的人給）。
import type { AdapterResult, InstrumentId, Micros, SourceUsage, TradingDay } from '@istock/sdk';
import type { Logger } from './log.ts';

export type QueryKind = 'snapshot' | 'history.bar' | 'instrument.list';

export interface SchedulerLimits {
  /** 短時間窗：windowSeconds 秒裡最多 windowCount 次（快照、逐筆歷史、K 線歷史合計）。 */
  windowCount: number;
  windowSeconds: number;
  /** K 線歷史一天最多幾次。 */
  historyPerDay: number;
  /** 每日流量只用來源回報的上限的幾成。 */
  dailyBytesFraction: number;
  /** 盤中同一檔最多補幾次 K 棒。 */
  intradayBackfillPerInstrument: number;
}

export const DEFAULT_LIMITS: SchedulerLimits = { windowCount: 10, windowSeconds: 10, historyPerDay: 54, dailyBytesFraction: 0.2, intradayBackfillPerInstrument: 1 };

export interface HaltState {
  source: string;
  tradingDay: TradingDay;
  reason: 'rateLimited' | 'empty';
  /** 系統時鐘，epoch 微秒。 */
  haltedAt: Micros;
}

export interface HaltStore {
  load(): Promise<HaltState | undefined>;
  save(state: HaltState): Promise<void>;
  clear(): Promise<void>;
}

export interface QueryRequest<T> {
  kind: QueryKind;
  /** 同樣的請求用同一個 key（例如 history.bar|SIM:A001|2026-12-01）。 */
  key: string;
  /** 估計會用掉的流量（位元組），預留在每日的帳上。 */
  estimateBytes: number;
  /** 盤中補 K 棒的那一檔（每檔每天有次數上限）。 */
  intradayBackfill?: InstrumentId;
  /** 回空的結果算不算「該有資料卻是空的」。 */
  expectData: boolean;
  isEmpty(value: T): boolean;
  run(): Promise<AdapterResult<T>>;
}

export type QueryOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'halted' | 'budget' | 'backfillUsed' | 'failed'; code?: string };

export interface SchedulerStatus {
  halted?: HaltState | undefined;
  tradingDay: TradingDay;
  historyToday: number;
  /** 來源回報的已用與上限、這裡用的預算。 */
  usedBytes?: number | undefined;
  limitBytes?: number | undefined;
  budgetBytes?: number | undefined;
  queued: number;
  sentToday: number;
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realTimers: Timers = {
  setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface Scheduler {
  /** 開始前讀一次停掉的狀態與用量。 */
  start(): Promise<void>;
  request<T>(request: QueryRequest<T>): Promise<QueryOutcome<T>>;
  /** 換到新的交易日：前一天的帳歸零；停掉的狀態是之前的交易日的就恢復。 */
  newTradingDay(day: TradingDay): Promise<void>;
  status(): SchedulerStatus;
  /** 停掉的話是 true。 */
  readonly halted: boolean;
  stop(): void;
}

export interface SchedulerOptions {
  source: string;
  limits?: Partial<SchedulerLimits>;
  systemNow: () => Micros;
  timers?: Timers;
  tradingDay: TradingDay;
  usage: () => Promise<AdapterResult<SourceUsage>>;
  halts: HaltStore;
  log?: Logger | undefined;
}

interface Waiting {
  request: QueryRequest<unknown>;
  resolve: (outcome: QueryOutcome<unknown>) => void;
}

export function createScheduler(options: SchedulerOptions): Scheduler {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const timers = options.timers ?? realTimers;
  const windowMicros = limits.windowSeconds * 1_000_000;
  let tradingDay = options.tradingDay;
  let halted: HaltState | undefined;
  let historyToday = 0;
  let sentToday = 0;
  const backfills = new Map<InstrumentId, number>();
  /** 短時間窗裡每一次送出的時間（系統時鐘）。 */
  const sent: Micros[] = [];
  const queue: Waiting[] = [];
  const inflight = new Map<string, Promise<QueryOutcome<unknown>>>();
  let usage: SourceUsage | undefined;
  /** 已經預留、還沒在用量裡看到的流量。 */
  let reserved = 0;
  let timer: unknown;
  let stopped = false;

  const budgetBytes = () => (usage ? Math.floor(usage.limitBytes * limits.dailyBytesFraction) : undefined);

  const readUsage = async () => {
    try {
      const result = await options.usage();
      if (result.ok) usage = result.value;
    } catch (error) {
      options.log?.warn('scheduler.usage-failed', { source: options.source, error });
    }
  };

  const halt = async (reason: HaltState['reason']) => {
    if (halted) return;
    halted = { source: options.source, tradingDay, reason, haltedAt: options.systemNow() };
    options.log?.warn('scheduler.halted', { source: options.source, tradingDay, reason });
    try { await options.halts.save(halted); } catch (error) { options.log?.error('scheduler.halt-save-failed', error, { source: options.source }); }
    // 排著的也不送了。
    for (const waiting of queue.splice(0)) waiting.resolve({ ok: false, reason: 'halted' });
  };

  /** 每日的帳夠不夠（一天的次數、流量）；不夠的直接回，不排隊。 */
  const dailyProblem = (request: QueryRequest<unknown>): QueryOutcome<unknown> | undefined => {
    if (halted) return { ok: false, reason: 'halted' };
    if (request.kind === 'history.bar' && historyToday >= limits.historyPerDay) return { ok: false, reason: 'budget', code: 'historyPerDay' };
    if (request.intradayBackfill && (backfills.get(request.intradayBackfill) ?? 0) >= limits.intradayBackfillPerInstrument) return { ok: false, reason: 'backfillUsed' };
    const budget = budgetBytes();
    if (budget === undefined) return { ok: false, reason: 'budget', code: 'usageUnknown' };
    if ((usage?.bytes ?? 0) + reserved + request.estimateBytes > budget) return { ok: false, reason: 'budget', code: 'dailyBytes' };
    return undefined;
  };

  const pruneWindow = () => {
    const now = options.systemNow();
    while (sent.length && sent[0]! <= now - windowMicros) sent.shift();
  };

  const send = async (request: QueryRequest<unknown>): Promise<QueryOutcome<unknown>> => {
    sent.push(options.systemNow());
    sentToday++;
    if (request.kind === 'history.bar') historyToday++;
    if (request.intradayBackfill) backfills.set(request.intradayBackfill, (backfills.get(request.intradayBackfill) ?? 0) + 1);
    reserved += request.estimateBytes;
    let result: AdapterResult<unknown>;
    try {
      result = await request.run();
    } catch (error) {
      options.log?.error('scheduler.query-threw', error, { source: options.source, kind: request.kind });
      result = { ok: false, error: { code: 'disconnected', message: 'query threw' } };
    } finally {
      reserved -= request.estimateBytes;
    }
    await readUsage();
    if (!result.ok) {
      if (result.error.code === 'rateLimited') await halt('rateLimited');
      return { ok: false, reason: halted ? 'halted' : 'failed', code: result.error.code };
    }
    if (request.expectData && request.isEmpty(result.value)) {
      await halt('empty');
      return { ok: false, reason: 'halted', code: 'empty' };
    }
    return { ok: true, value: result.value };
  };

  /** 照順序送排著的：短時間窗滿了就等到最早那一次滑出去。 */
  const pump = () => {
    if (stopped) return;
    if (timer !== undefined) { timers.clearTimeout(timer); timer = undefined; }
    while (queue.length) {
      pruneWindow();
      const head = queue[0]!;
      const problem = dailyProblem(head.request);
      if (problem) { queue.shift(); head.resolve(problem); continue; }
      if (sent.length >= limits.windowCount) {
        const wait = Math.max(1, Math.ceil((sent[0]! + windowMicros - options.systemNow()) / 1000));
        timer = timers.setTimeout(() => { timer = undefined; pump(); }, wait);
        return;
      }
      queue.shift();
      void send(head.request).then(head.resolve, (error: unknown) => {
        options.log?.error('scheduler.send-failed', error, { source: options.source });
        head.resolve({ ok: false, reason: 'failed' });
      });
    }
  };

  return {
    async start() {
      const saved = await options.halts.load();
      if (saved && saved.source === options.source && saved.tradingDay >= tradingDay) halted = saved;
      else if (saved) await options.halts.clear();
      await readUsage();
    },

    request<T>(request: QueryRequest<T>): Promise<QueryOutcome<T>> {
      // 停掉之後進來的不排隊（不會再有人送它），直接回失敗：等它的人（例如關機時還在刷新的快照）才結束得了。
      if (stopped) return Promise.resolve({ ok: false, reason: 'failed', code: 'stopped' });
      const same = inflight.get(request.key);
      if (same) return same as Promise<QueryOutcome<T>>;
      const generic = request as unknown as QueryRequest<unknown>;
      const problem = dailyProblem(generic);
      if (problem) return Promise.resolve(problem as QueryOutcome<T>);
      const promise = new Promise<QueryOutcome<unknown>>((resolve) => queue.push({ request: generic, resolve }));
      const tracked = promise.finally(() => inflight.delete(request.key));
      inflight.set(request.key, tracked);
      pump();
      return tracked as Promise<QueryOutcome<T>>;
    },

    async newTradingDay(day) {
      if (day <= tradingDay) return;
      tradingDay = day;
      historyToday = 0;
      sentToday = 0;
      backfills.clear();
      if (halted && halted.tradingDay < day) {
        options.log?.info('scheduler.resumed', { source: options.source, tradingDay: day });
        halted = undefined;
        await options.halts.clear();
      }
      // 來源每個交易日早上重新計算流量：重新讀一次。
      await readUsage();
    },

    status: () => ({
      halted, tradingDay, historyToday, sentToday, queued: queue.length,
      usedBytes: usage?.bytes, limitBytes: usage?.limitBytes, budgetBytes: budgetBytes(),
    }),
    get halted() { return halted !== undefined; },
    /** 停掉：排著的與之後進來的都回失敗（code 是 stopped）；已經送出去的照樣等來源回。 */
    stop() {
      stopped = true;
      if (timer !== undefined) timers.clearTimeout(timer);
      for (const waiting of queue.splice(0)) waiting.resolve({ ok: false, reason: 'failed', code: 'stopped' });
    },
  };
}
