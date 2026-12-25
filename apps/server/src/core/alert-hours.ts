// 盤外時段的到價提醒補判（docs/tasks/us-stocks.md 第 1 段第 9 點）：電腦睡著、來源斷線、伺服器重開時漏掉的盤外走勢，接回之後用歷史
// 1 分 K 判斷。正規盤那一段照平常的路（alerts.ts 的 trackOutage：推「行情中斷」、用快照的當天高低補查）；快照的高低只算正規盤，
// 盤外碰過又回去的看不出來，才要這一份。只有有盤外時段的市場（美股）用，不推「行情中斷」（盤外不算盤中）。
// - 一段中斷從收不到資料開始，到來源接回為止；重開的從資料庫裡最後一根 1 分 K 之後算。接回後 💡 2 分鐘再查（最後那一分鐘收完、
//   來源的歷史 K 更新到那裡），還沒查的幾段併成一次。
// - 跨過換日的，中斷開始那一天照那時候的價位比，今天的照今天的價位比（漲跌幅的、每天重新啟用的換日時重新定邊）。整天都斷著的那幾天，
//   價位的照原價位比，漲跌幅與當日高低的不知道那天的價位，標「判斷不了」。以前的日子連正規盤一起看：快照只有今天的高低，沒有別的路補。
// - 查不到的（試 💡 3 次）：那幾條標「判斷不了」，一條一天最多一次。
import { isChangeCondition, isDayExtremeCondition, isUpCondition, MICROS_PER_MINUTE, reached } from '@istock/model';
import type { Bar, InstrumentId, Micros, TradingDay } from '@istock/model';
import type { AlertRecord } from '../storage/userdata-db.ts';
import type { Logger } from './log.ts';

/** 💡 接回之後多久才查；沒查到的隔多久再試（系統時鐘，微秒）。 */
export const HOURS_CHECK_AFTER = 2 * MICROS_PER_MINUTE;
const HOURS_RETRY_AFTER = [2 * MICROS_PER_MINUTE, 5 * MICROS_PER_MINUTE];
/** 💡 醒來之後等來源回報狀態多久才算接回（同 alerts.ts 的 WAKE_SETTLE_MICROS）。 */
const SETTLE = 10 * 1_000_000;

/** 一個市場的盤外時段（核心給；時間都是系統時鐘）。 */
export interface ExtendedHours {
  /** 這段時間碰不碰得到盤外的時段。 */
  touches(from: Micros, to: Micros): boolean;
  /** 最早判斷到哪裡：關機很久的只看最近幾天。 */
  earliest(): Micros | undefined;
  /** 伺服器這次啟動之前，最後還在收資料的時間；資料庫是空的時候不知道。 */
  aliveUntil(): Micros | undefined;
  /** 這幾檔這段時間裡的 1 分 K：今天的只有盤外那幾段，以前的日子全部（照時間排，交易日照核心的行事曆）。查不到的那一檔不在裡面。 */
  minutes(instruments: readonly InstrumentId[], from: Micros, to: Micros): Promise<ReadonlyMap<InstrumentId, readonly Bar[]>>;
}

/** 補判的結果：碰到了（day 是那一根的交易日，level 是那時候的價位），或判斷不了。 */
export type HoursHit = { kind: 'trigger'; day: TradingDay; level: number } | { kind: 'unsure'; day: TradingDay };

export interface HoursWatchOptions {
  hours: ExtendedHours;
  systemNow: () => Micros;
  /** 這個市場開著的提醒（現在的那一份；改過的是另一個物件）。 */
  records(): AlertRecord[];
  today(): TradingDay | undefined;
  /** 今天的清單、參考價好了沒有。 */
  ready(): boolean;
  /** 今天的參考價（漲跌幅的、每天重新啟用的換日時照它定邊）。 */
  reference(instrument: InstrumentId): number | undefined;
  /** 這一條最近一次變成「還沒到」的時間；這次啟動之前就是的沒有。 */
  pendingSince(id: string): Micros | undefined;
  hit(record: AlertRecord, hit: HoursHit, gap: { from: Micros; to: Micros }): void;
  /** 一段中斷接回了：那之後的第一筆成交觸發的標晚到。 */
  ended(gap: { from: Micros; to: Micros }): void;
  /** 這幾檔比過了（或判斷不了、已經標了）：之後的成交不再標晚到。 */
  judged(instruments: ReadonlySet<InstrumentId>, gap: { from: Micros; to: Micros }): void;
  /** 等寫入與查詢做完用（alerts.ts 的 track）。 */
  track(work: Promise<unknown>): void;
  log?: Logger | undefined;
}

/** 中斷開始那一刻的一條提醒。 */
interface Armed { level: number | undefined; day: TradingDay | undefined; pending: boolean; from: Micros }
interface Gap { spans: { from: Micros; to: Micros }[]; armed: Map<AlertRecord, Armed>; dueAt: Micros; tries: number }

export function createHoursWatch(options: HoursWatchOptions) {
  const { hours, systemNow, log } = options;
  let open: { from: Micros; wokeAt?: Micros; armed: Map<AlertRecord, Armed> } | undefined;
  let queued: Gap | undefined;
  let running = false;
  /** 重開前就在盯的那幾條（讀進來時記，換日還沒重新定邊）；第一次 tick 用。 */
  let loaded: Map<AlertRecord, Armed> | undefined;

  const capture = (from: Micros): Map<AlertRecord, Armed> => new Map(options.records()
    .map((r) => [r, { level: r.level, day: r.levelDay ?? options.today(), pending: r.side === 'pending' && r.level !== undefined, from }]));

  const start = (from: Micros, armed = capture(from), wokeAt?: Micros) => {
    if (!armed.size) return;
    open = { from, armed, ...(wokeAt === undefined ? {} : { wokeAt }) };
  };

  const end = (to: Micros) => {
    const { from, armed } = open!;
    open = undefined;
    if (!hours.touches(from, to)) return;
    const span = { from: Math.max(from, hours.earliest() ?? from), to };
    log?.info('alert.hours-gap', { seconds: Math.round((to - from) / 1_000_000), alerts: armed.size });
    options.ended(span);
    const next: Gap = { spans: [span], armed, dueAt: to + HOURS_CHECK_AFTER, tries: 0 };
    if (queued) {
      next.spans.unshift(...queued.spans);
      // 前一段開始時就有的，照那時候的記；之後才設、才改過的照這一段開始時的。
      for (const [record, a] of queued.armed) next.armed.set(record, a);
    }
    queued = next;
  };

  /** 這一根落在哪一段中斷裡；剛好在中斷開始那一分鐘才變成「還沒到」的，那一根可能是之前的，不看。 */
  const spanOf = (bar: Bar, spans: readonly { from: Micros; to: Micros }[], since: Micros) => {
    if (bar.start < since) return undefined;
    return spans.find((s) => bar.start + MICROS_PER_MINUTE > s.from && bar.start < s.to);
  };

  const judge = (record: AlertRecord, a: Armed | undefined, bars: readonly Bar[], gap: Gap): boolean => {
    const today = options.today()!;
    const { condition } = record;
    const touched = (bar: Bar, level: number) => reached(condition, level, isUpCondition(condition) ? bar.high : bar.low);
    const minuteAfter = (ts: Micros) => Math.ceil(ts / MICROS_PER_MINUTE) * MICROS_PER_MINUTE;
    const find = (day: TradingDay, level: number | undefined, since: Micros) => {
      if (level === undefined || record.lastTriggeredDay === day) return false;
      for (const bar of bars) {
        if (bar.tradingDay !== day || !touched(bar, level)) continue;
        const span = spanOf(bar, gap.spans, since);
        if (!span) continue;
        options.hit(record, { kind: 'trigger', day, level }, span);
        return true;
      }
      return false;
    };
    const constant = !isChangeCondition(condition) && !isDayExtremeCondition(condition);
    // 中斷之中才設、才改過的：只看設好之後的那幾分鐘。
    if (!a) return find(today, record.side === 'pending' ? record.level : undefined, minuteAfter(record.updatedAt));
    const since = options.pendingSince(record.id);
    const sinceStart = since !== undefined && since >= a.from - MICROS_PER_MINUTE && since <= a.from ? minuteAfter(since) : a.from - MICROS_PER_MINUTE;
    let hit = false;
    let unsure: TradingDay | undefined;
    for (const day of [...new Set(bars.map((bar) => bar.tradingDay))]) {
      if (!record.enabled) break; // 一次性的，前面那一天碰到過了
      if (day === a.day) { if (a.pending) hit = find(day, a.level, sinceStart) || hit; }
      else if (day === today) { if (levelUnknown(record)) unsure = day; else hit = find(day, levelToday(record, a), -Infinity) || hit; }
      else if (a.day === undefined || day < a.day || day > today) continue;
      // 整天都斷著的那幾天：漲跌幅與當日高低不知道那天的價位；每天重新啟用的，照那天第一根看一開始是不是已經到了。
      else if (!constant) unsure = day;
      else {
        const first = bars.find((bar) => bar.tradingDay === day)!;
        const armed = record.daily ? !reached(condition, a.level!, first.open) : a.pending;
        if (armed) hit = find(day, a.level, -Infinity) || hit;
      }
    }
    if (!hit && unsure !== undefined && record.lastUnsureDay !== unsure) options.hit(record, { kind: 'unsure', day: unsure }, gap.spans[0]!);
    return hit;
  };
  /** 換日之後今天的價位；換日時就已經到了的、還沒有價位的（破當日低／過當日高等正規盤開盤）是 undefined。 */
  const levelToday = (record: AlertRecord, a: Armed): number | undefined => {
    const { condition } = record;
    if (isDayExtremeCondition(condition) || record.levelDay !== options.today() || record.level === undefined) return undefined;
    if (!record.daily && !isChangeCondition(condition)) return a.pending ? record.level : undefined;
    const reference = options.reference(record.instrument);
    return reference === undefined || reached(condition, record.level, reference) ? undefined : record.level;
  };

  /** 睡過換日、醒來之後來源一直沒給今天的參考價：漲跌幅的、每天重新啟用的不知道今天的價位（之後才給的，這一段不會再看）。 */
  const levelUnknown = ({ condition, daily, instrument }: AlertRecord) =>
    !isDayExtremeCondition(condition) && (daily || isChangeCondition(condition)) && options.reference(instrument) === undefined;

  const run = async (gap: Gap) => {
    const today = options.today();
    /** 還要看的：沒改過的那幾條、中斷之中才設的；今天已經響過的不看。 */
    const wanted = options.records().filter((r) => r.lastTriggeredDay !== today
      && (gap.armed.has(r) || r.updatedAt >= gap.spans[0]!.from));
    if (today === undefined || !wanted.length) return;
    const instruments = [...new Set(wanted.map((r) => r.instrument))].sort();
    const whole = { from: gap.spans[0]!.from, to: gap.spans.at(-1)!.to };
    const answer = await hours.minutes(instruments, whole.from, whole.to);
    if (options.today() !== today) {
      // 查的時候換了日：照新的一天再查一次。
      queued = merge(gap, queued);
      return;
    }
    const missing = new Set(instruments.filter((id) => !answer.has(id)));
    const retry = missing.size > 0 && gap.tries < HOURS_RETRY_AFTER.length;
    let hits = 0;
    const live = new Set(options.records());
    for (const record of wanted) {
      // 等的時候改過、刪掉、停用、響過的不看。
      if (!live.has(record) || record.lastTriggeredDay === today) continue;
      const bars = answer.get(record.instrument);
      const a = gap.armed.get(record);
      if (bars) { if (judge(record, a, bars, gap)) hits++; continue; }
      if (retry || record.lastUnsureDay === today) continue;
      const watched = a ? a.pending || (a.day !== today && (levelUnknown(record) || levelToday(record, a) !== undefined)) : record.side === 'pending';
      if (watched) options.hit(record, { kind: 'unsure', day: today }, whole);
    }
    log?.info('alert.hours-checked', { instruments: instruments.length, missing: missing.size, hits, tries: gap.tries + 1 });
    options.judged(new Set(instruments.filter((id) => !retry || !missing.has(id))), whole);
    if (!retry) return;
    // 沒查到的那幾檔再試；查到的不再比（再比一次會把之後才碰到的也算進來）。
    const left = new Map([...gap.armed].filter(([r]) => missing.has(r.instrument)));
    queued = merge({ ...gap, armed: left, tries: gap.tries + 1, dueAt: systemNow() + HOURS_RETRY_AFTER[gap.tries]! }, queued);
  };
  const merge = (older: Gap, newer: Gap | undefined): Gap => (newer
    ? { spans: [...older.spans, ...newer.spans], armed: new Map([...newer.armed, ...older.armed]), dueAt: Math.max(older.dueAt, newer.dueAt), tries: older.tries }
    : older);

  return {
    /** 提醒讀進來了（重開）：記下重開前在盯的，換日還沒動過。 */
    loaded() { loaded = capture(-Infinity); },
    /**
     * 換日要重新定邊之前：睡醒的第一個 tick 還沒走到（別的市場也在換日時會等）就先記下睡著之前的價位，不然前一個交易日那幾段沒得比。
     * previous 是上一次 tick 的時間。
     */
    beforeDay(now: Micros, previous: Micros) { if (!open) start(previous, undefined, now); },
    /** 每次 tick：previous 是上一次的時間，slept 是中間睡著過。 */
    tick(now: Micros, previous: Micros | undefined, connected: boolean, slept: boolean) {
      if (loaded) {
        const armed = loaded;
        loaded = undefined;
        const from = hours.aliveUntil();
        if (from !== undefined && from < now) start(from, new Map([...armed].map(([r, a]) => [r, { ...a, from }])), now);
      } else if (!open) {
        if (slept) start(previous!, undefined, now);
        else if (!connected) start(now);
      } else if (slept) open.wokeAt = now;
      if (open && connected && (open.wokeAt === undefined || now - open.wokeAt >= SETTLE)) end(now);
      // 又斷線、剛醒來的時候（有一段開著）不查：查不到還會用掉次數；接回時兩段併成一次。
      if (!queued || running || open || now < queued.dueAt || !options.ready()) return;
      const gap = queued;
      queued = undefined;
      running = true;
      options.track(run(gap).catch((error: unknown) => log?.error('alert.hours-failed', error)).finally(() => { running = false; }));
    },
  };
}
