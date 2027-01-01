// 證交所與櫃買中心的公開資料接進伺服器（docs/tasks/twse-tpex-adapter.md 3.7，P2）。
// 管理指令：
// - exchange-sync：現在就在背景補一次（P5）：先抓官方的事件表（第一次從最早，之後從上次抓到的那天往前 💡 30 天），寫進 market.sqlite；
//   再補官方的日 K（P4）：從最近一個收完的交易日往回抓，抓過的不再抓，重開接著抓。交易所的蓋掉 FinLab 與伺服器自己存的
//   （3.3，使用者 2026-12-06 選交易所為準）。已經在跑時回 busy。
// - 自動：伺服器開著時每 💡 10 分鐘看一次；台北 💡 18:00 以後、上次成功早於最近一個已過的 18:00 就跑；失敗後 💡 1 小時再試。還沒抓過下市清單的不等 18:00，避開盤中。
//   沒有要跑的時候，接著補下市股票的日 K（delisted-bars.ts）。
// - exchange-status：事件抓到哪天、日 K 補到哪裡、上次的結果（存下來的放在 last 底下）、被擋的次數；不印代號。
// - exchange-audit：查「我們有、官方沒有」的事件（P6）：只回各類的筆數，不回代號。資料庫只有服務讀得到，所以在伺服器這一端算。
import { backfillDaily, createSiteClient, EXCHANGE_SOURCE, fetchOfficialEvents, REPORTS, toCorporateActions } from '@istock/adapter-twse-tpex';
import type { DailyCounts, DailyProgress, SiteClient, SiteClientOptions } from '@istock/adapter-twse-tpex';
import { addDays, localParts, localToMicros, weekday } from '@istock/sdk';
import type { AdminCommand } from '../admin/channel.ts';
import type { CommandHost } from '../server.ts';
import type { Storage } from '../storage/storage.ts';
import { asInstrument, delistedOn, delistedStocks } from './delisted.ts';
import type { DelistedStocks } from './delisted.ts';
import { delistedBars, instrumentsOn, quiet } from './delisted-bars.ts';

export interface ExchangeServerOptions {
  /** 測試：假的網站與時鐘。 */
  client?: SiteClientOptions;
  /** 和別的工作共用的（同一個網站一次只有一個請求）；沒給就自己開一個。 */
  sites?: SiteClient;
  /** 下市、下櫃的清單：這裡抓，帳務也用同一份；沒給就自己記。 */
  delisted?: DelistedStocks;
  /** 微秒。 */
  systemNow?: () => number;
  /** 自動排程（測試不開，用 exchange-sync 手動跑）。 */
  autoStart?: boolean;
  checkEveryMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

interface SyncStatus {
  lastRunAt?: number;
  lastResult?: string;
  lastSuccessAt?: number;
  /** 事件表抓到哪一天（下次從這天往前 30 天起抓）。 */
  eventsThrough?: string;
  /** eventsThrough 是什麼時候抓的（微秒）：當天的 18:00 以後才公布，之前抓的不算看過當天。 */
  eventsAt?: number;
  /** 下市、下櫃的清單：各幾筆，沒拿到的是原因（留著上一份，不算這次失敗）。 */
  delisted?: Record<string, number | string>;
  events?: { rows: number; saved: number; mismatched: number; unknownCodes: number; offTick: number; failed: string[] };
}

const PROGRESS_SETTING = 'exchange.daily';
/**
 * 事件表裡商品清單與下市清單都沒有的代號（市場:代號 → 最早那天）。之後清單有了（例如那天清單沒載完整、剛下市），下一次從最早那天重抓，
 * 不然「抓到哪天」已經往前，30 天前的那幾筆不會再抓。只存在服務的資料庫，不印出來。
 */
const UNKNOWN_SETTING = 'exchange.eventsUnknown';
/** 價格看不懂、沒存成事件的：哪一檔（TWSE:代號）→ 哪幾天。 */
const UNREAD_SETTING = 'exchange.eventsUnread';
/** 每天幾點以後當天的收盤行情算公布了（台北；💡 18:00，P6 查）。 */
const PUBLISHED_HOUR = 18;
const EARLIEST = { TWSE: '2004-02-11', TPEX: '2004-01-02' } as const;
const STATUS_SETTING = 'exchange.status';
const EVENTS_OVERLAP_DAYS = 30;
const RETRY_MS = 60 * 60_000;
/** 上櫃的收盤行情最早有的那天（P6 在使用者的電腦上補到的）。 */
const EXCHANGE_TPEX_BARS_FROM = '2007-01-29';

/** 事件表看到哪裡（庫存判斷有沒有公司行動用，../accounting/holdings.ts）。 */
export interface EventsSeen {
  /** 看過哪一天為止（含）；還沒抓過是 undefined。當天的 18:00 以後才公布，之前抓的只算看過前一天。 */
  through: string | undefined;
  /** 表上有、沒存成事件的：價格看不懂的那一天，或抓的時候清單裡還沒有這一檔（最早那天起）。 */
  missed(instrument: string, day: string): boolean;
}
/** 表上有、沒存成事件的：價格看不懂的（哪一檔 → 哪幾天）、抓的時候清單裡還沒有的（哪一檔 → 最早那天，之後的也不一定都有）。 */
export interface EventsMissing { unread: Record<string, string[]>; unknown: Record<string, string> }
const readSetting = async <T extends object>(storage: Pick<Storage, 'getSetting'>, key: string): Promise<Partial<T>> => {
  try { return JSON.parse((await storage.getSetting(key)) ?? '{}') as Partial<T> ?? {}; } catch { return {}; /* 當成還沒抓過 */ }
};
export async function eventsMissing(storage: Pick<Storage, 'getSetting'>): Promise<EventsMissing> {
  const [unread, unknown] = await Promise.all([readSetting<EventsMissing['unread']>(storage, UNREAD_SETTING), readSetting<EventsMissing['unknown']>(storage, UNKNOWN_SETTING)]);
  return { unread: unread as EventsMissing['unread'], unknown: unknown as EventsMissing['unknown'] };
}
export async function eventsSeen(storage: Pick<Storage, 'getSetting'>): Promise<EventsSeen> {
  const [{ eventsThrough: day, eventsAt }, { unread, unknown }] = await Promise.all([readSetting<SyncStatus>(storage, STATUS_SETTING), eventsMissing(storage)]);
  return {
    through: !day ? undefined : eventsAt !== undefined && eventsAt >= localToMicros('TWSE', day, PUBLISHED_HOUR) ? day : addDays(day, -1),
    missed: (id, d) => unread[id]?.includes(d) === true || (unknown[id] !== undefined && unknown[id] <= d),
  };
}

/** 往回看幾個平日有沒有漏抓的：補齊是從最新的往回抓，中途停了會留下洞。 */
const GAP_WEEKDAYS = 30;
/** 官方的日 K 抓到哪一天（含）：兩個市場都有、而且最近沒有漏抓的那天；還沒抓過是 undefined。 */
export async function dailyThrough(storage: Pick<Storage, 'getSetting'>): Promise<string | undefined> {
  try {
    const { done } = await readSetting<DailyProgress>(storage, PROGRESS_SETTING);
    const last = [done?.TWSE, done?.TPEX].map((list) => {
      const days = new Set(list);
      const newest = [...days].sort().at(-1);
      let through = newest;
      for (let day = newest, n = 0; day !== undefined && n < GAP_WEEKDAYS; day = addDays(day, -1)) {
        if ([0, 6].includes(weekday(day))) continue;
        n++;
        if (!days.has(day)) through = addDays(day, -1);
      }
      return through;
    });
    return last[0] === undefined || last[1] === undefined ? undefined : last.sort()[0];
  } catch { return undefined; /* 當成還沒抓過 */ }
}

export function exchangeCommands(host: CommandHost, options: ExchangeServerOptions = {}): Record<string, AdminCommand> {
  const now = options.systemNow ?? (() => Date.now() * 1000);
  let client = options.sites;
  const siteClient = () => (client ??= createSiteClient(options.client));
  const delisted = options.delisted ?? delistedStocks();
  void delisted.load(host.storage).catch(() => { /* 抓之前再讀一次 */ });
  let daily: { running: boolean; startedAt?: number; finishedAt?: number; counts?: DailyCounts; stop: boolean } = { running: false, stop: false };
  let timer: unknown;
  let stopping = false;
  let current: Promise<void> | undefined;
  // 關機時等跑到一半的那次停好、存完進度，才讓伺服器關資料庫。
  host.onStop(async () => {
    stopping = true;
    daily.stop = true;
    if (timer !== undefined) (options.clearTimer ?? ((t) => clearInterval(t as ReturnType<typeof setInterval>)))(timer);
    await Promise.all([current, past.stop()]);
  });
  const loadStatus = async (): Promise<SyncStatus> => {
    try { return JSON.parse((await host.storage.getSetting(STATUS_SETTING)) ?? '{}') as SyncStatus; } catch { return {}; }
  };
  const hasMarket = () => host.core.instrumentList().some((i) => i.instrument.startsWith('TWSE:') || i.instrument.startsWith('TPEX:'));
  const past = delistedBars({ storage: host.storage, client: siteClient, now, instruments: () => host.core.instrumentList(), list: delisted.list, fetched: async () => (await loadProgress()).done, busy: () => daily.running, log: host.log });
  /** 最近一個已過的 18:00（微秒）。 */
  const lastPublish = (): number => {
    const t = localParts(now(), 'TWSE');
    const today = localToMicros('TWSE', t.day, PUBLISHED_HOUR);
    return now() >= today ? today : localToMicros('TWSE', addDays(t.day, -1), PUBLISHED_HOUR);
  };

  const loadProgress = async (): Promise<DailyProgress> => {
    try {
      const saved = JSON.parse((await host.storage.getSetting(PROGRESS_SETTING)) ?? '{}') as Partial<DailyProgress>;
      return { done: saved.done ?? {}, reachedStart: saved.reachedStart ?? {} };
    } catch {
      return { done: {}, reachedStart: {} };
    }
  };

  /** 官方的事件表寫進 market.sqlite。 */
  const syncEvents = async (status: SyncStatus): Promise<boolean> => {
    const startedAt = now();
    const today = localParts(startedAt, 'TWSE').day;
    const list = host.core.instrumentList();
    const known = new Set(list.map((i) => i.instrument as string));
    const gone = delisted.list();
    /** 現在買賣得到的，或那一天還在、後來下市的。下市以後同一個代號給了別家的不算，價格不能混在一起。 */
    const knows = (key: string, day: string) => { const at = key.indexOf(':'); return known.has(key) || delistedOn(gone, key.slice(0, at), key.slice(at + 1), day); };
    // 還沒有這張表（這個功能之前就同步過的資料庫）或壞了：這一次從最早抓，把表建起來。
    let unknown: Record<string, string> | undefined;
    try { unknown = JSON.parse((await host.storage.getSetting(UNKNOWN_SETTING)) ?? 'null') as Record<string, string> | undefined ?? undefined; } catch { /* 壞了就重建 */ }
    const nowKnown = Object.entries(unknown ?? {}).filter(([key, day]) => knows(key, day)).map(([, day]) => day).sort();
    let from = status.eventsThrough && unknown ? addDays(status.eventsThrough, -EVENTS_OVERLAP_DAYS) : undefined;
    if (from && nowKnown[0] && nowKnown[0] < from) from = nowKnown[0];
    unknown ??= {};
    const fetched = await fetchOfficialEvents(siteClient(), { today, ...(from ? { from } : {}) });
    const failed = fetched.reports.filter((r) => r.result !== 'ok').map((r) => `${r.report}:${r.result}`);
    const keyOf = (row: { venue: string; code: string }) => `${row.venue}:${row.code}`;
    const [read = [], strange = []] = [true, false].map((yes) => fetched.rows.filter((row) => knows(keyOf(row), row.tradingDay) === yes));
    const gones = new Map(read.filter((row) => !known.has(keyOf(row))).map((row) => [keyOf(row), asInstrument(row.venue, row.code)]));
    const converted = toCorporateActions(read, [...list, ...gones.values()]);
    // 沒抓完的留著，下次再從最早那天抓；抓完了的，認得出來的劃掉（事件寫進去之後才存）。
    const still: Record<string, string> = Object.fromEntries(Object.entries(unknown).filter(([key, day]) => failed.length > 0 || !knows(key, day)));
    for (const row of [...strange, ...fetched.unread.filter((u) => !knows(keyOf(u), u.tradingDay))]) {
      const key = keyOf(row);
      if (!still[key] || row.tradingDay < still[key]!) still[key] = row.tradingDay;
    }
    const actions = [...converted.actions.values()].flat();
    const r = actions.length ? await host.storage.importCorporateActions(actions) : { saved: 0, mismatched: 0 };
    // 看不懂的記下是哪一檔哪一天（這次從 from 開始重抓的那幾天換新的）：庫存那幾天不能當成沒有公司行動。
    const unread: Record<string, string[]> = {};
    let old: Record<string, string[]> = {};
    try { old = JSON.parse((await host.storage.getSetting(UNREAD_SETTING)) ?? '{}') as typeof old; } catch { /* 壞了就重建 */ }
    for (const [id, days] of Object.entries(old)) { const kept = days.filter((d) => failed.length > 0 || (from !== undefined && d < from)); if (kept.length) unread[id] = kept; }
    const unreadNow = [...converted.unread, ...fetched.unread.map((r) => ({ instrument: `${r.venue}:${r.code}`, tradingDay: r.tradingDay })).filter((r) => knows(r.instrument, r.tradingDay))];
    for (const { instrument, tradingDay } of unreadNow) if (!unread[instrument]?.includes(tradingDay)) (unread[instrument] ??= []).push(tradingDay);
    await host.storage.setSetting(UNREAD_SETTING, JSON.stringify(unread));
    await host.storage.setSetting(UNKNOWN_SETTING, JSON.stringify(still));
    status.events = { rows: fetched.rows.length, saved: r.saved, mismatched: r.mismatched, unknownCodes: strange.length, offTick: converted.offTick, failed };
    if (!failed.length) { status.eventsThrough = today; status.eventsAt = startedAt; }
    host.log.info('exchange.events', { rows: fetched.rows.length, saved: r.saved, mismatched: r.mismatched, failed: failed.length });
    return failed.length === 0;
  };

  const runSync = async () => {
    const status = await loadStatus();
    status.lastRunAt = now();
    let ok = false;
    try {
      // 先抓：公司行動要靠它認得下市的。拿不到不算這次失敗，K 棒的匯出不用等它。
      status.delisted = await delisted.fetch(siteClient(), host.storage);
      if (Object.values(status.delisted).some((n) => typeof n === 'string')) host.log.warn('exchange.delisted-failed', status.delisted);
      ok = !daily.stop && await syncEvents(status);
      if (!daily.stop) {
        await runDaily(status);
        ok = ok && Object.keys(daily.counts?.stopped ?? {}).length === 0;
      }
      ok = ok && !daily.stop;
    } catch (error) {
      host.log.warn('exchange.sync-failed', { kind: error instanceof Error ? error.name : 'unknown' });
      ok = false;
    } finally {
      status.lastResult = ok ? 'ok' : daily.stop ? 'stopped' : 'failed';
      if (ok) status.lastSuccessAt = now();
      try { await host.storage.setSetting(STATUS_SETTING, JSON.stringify(status)); } catch (error) {
        host.log.warn('exchange.status-save-failed', { kind: error instanceof Error ? error.name : 'unknown' });
      }
      daily.running = false;
      daily.finishedAt = now();
    }
  };

  const startSync = (): string => {
    if (daily.running) return 'busy';
    if (stopping) return 'stopping';
    if (!hasMarket()) return 'noInstruments';
    daily = { running: true, startedAt: now(), stop: false };
    current = runSync().catch((error: unknown) => host.log.warn('exchange.sync-failed', { kind: error instanceof Error ? error.name : 'unknown' }));
    return 'started';
  };

  /** 下市清單這次兩張都拿到了。沿用上一份的，剛下市的可能不在上面：先不補舊的，抓過的也不記成看過。 */
  const listedNow = (status: SyncStatus) => status.delisted !== undefined && Object.values(status.delisted).every((n) => typeof n === 'number');

  const tick = async () => {
    if (stopping || daily.running || !hasMarket()) return;
    const status = await loadStatus();
    // 還沒抓過下市清單的（剛更新到有它的版本）：不等下一個 18:00，但避開盤中。
    const due = (status.lastSuccessAt ?? 0) < lastPublish() || (status.delisted === undefined && quiet(now()));
    const waiting = status.lastResult && status.lastResult !== 'ok' && status.lastRunAt !== undefined && now() - status.lastRunAt < RETRY_MS * 1000;
    // 該跑、在等重試的時候也不補舊的：同一個網站再被擋一次，當天的要等更久。
    if (!due) { if (listedNow(status)) past.tick(); } else if (!waiting) startSync();
  };

  const runDaily = async (status: SyncStatus) => {
    const progress = await loadProgress();
    const t = localParts(now(), 'TWSE');
    const latest = t.microsOfDay >= PUBLISHED_HOUR * 3_600_000_000 ? t.day : addDays(t.day, -1);
    let sinceSave = 0;
    const gone = delisted.list();
    const before = { TWSE: new Set(progress.done.TWSE), TPEX: new Set(progress.done.TPEX) };
    try {
      daily.counts = await backfillDaily({
        client: siteClient(), sink: host.storage, instrumentOn: instrumentsOn(host.core.instrumentList(), gone), progress, latest, earliest: EARLIEST,
        shouldStop: () => daily.stop,
        onDay: async (p) => { if (++sinceSave >= 20) { sinceSave = 0; await host.storage.setSetting(PROGRESS_SETTING, JSON.stringify(p)); } },
      });
    } finally {
      await host.storage.setSetting(PROGRESS_SETTING, JSON.stringify(progress));
      // 中途被關掉、來不及記的，之後只是再看一次。
      const fresh = (venue: 'TWSE' | 'TPEX') => (progress.done[venue] ?? []).filter((day) => !before[venue].has(day));
      if (gone && listedNow(status)) for (const venue of ['TWSE', 'TPEX'] as const) await past.seen(venue, fresh(venue));
      host.log.info('exchange.daily-end', { ...(daily.counts ?? {}) });
    }
  };

  /** 不是交易所給的事件，分類數一數（P6）。 */
  const audit = async () => {
    const add = (m: Record<string, number>, k: string) => { m[k] = (m[k] ?? 0) + 1; };
    const out = {
      total: 0, bySource: {} as Record<string, number>, byVenue: {} as Record<string, number>, byYear: {} as Record<string, number>, kindNull: 0,
      beforeTables: 0, beforeTpexBars: 0,
      /** 有這些事件的商品，各市場的日 K 是哪個來源給的（看交易所的日 K 有沒有寫進去）。 */
      bars: {} as Record<string, { instruments: number; withExchangeBars: number; bySource: Record<string, number>; firstExchangeDay: string | null }>,
      rest: { noExchangeBarThatDay: 0, noExchangeBarBefore: 0, prevCloseMatches: 0, prevCloseDiffers: 0, gapDays: {} as Record<string, number>, ratio: {} as Record<string, number> },
    };
    for (const inst of host.core.instrumentList()) {
      const venue = inst.instrument.split(':')[0];
      if (venue !== 'TWSE' && venue !== 'TPEX') continue;
      const ours = (await host.storage.loadCorporateActions(inst.instrument)).filter((a) => a.source !== EXCHANGE_SOURCE);
      if (!ours.length) continue;
      const all = (await host.storage.readBars({ instrument: inst.instrument, interval: '1d', from: 0, to: Number.MAX_SAFE_INTEGER })).bars;
      const bars = all.filter((b) => b.source === EXCHANGE_SOURCE).sort((a, b) => a.start - b.start);
      const v = (out.bars[venue] ??= { instruments: 0, withExchangeBars: 0, bySource: {}, firstExchangeDay: null });
      v.instruments++;
      if (bars.length) v.withExchangeBars++;
      for (const b of all) add(v.bySource, b.source);
      const first = bars[0]?.tradingDay;
      if (first && (!v.firstExchangeDay || first < v.firstExchangeDay)) v.firstExchangeDay = first;
      for (const a of ours) {
        out.total++;
        add(out.bySource, a.source);
        add(out.byVenue, venue);
        add(out.byYear, `${venue} ${a.tradingDay.slice(0, 4)}`);
        if (!a.kind) out.kindNull++;
        const earliest = REPORTS.filter((r) => r.venue === venue && (!a.kind || r.kind === a.kind)).map((r) => r.earliest).sort()[0];
        if (earliest && a.tradingDay < earliest) { out.beforeTables++; continue; }
        if (venue === 'TPEX' && a.tradingDay < EXCHANGE_TPEX_BARS_FROM) out.beforeTpexBars++;
        if (!bars.some((b) => b.tradingDay === a.tradingDay)) out.rest.noExchangeBarThatDay++;
        const prev = bars.filter((b) => b.tradingDay < a.tradingDay).at(-1);
        if (!prev) { out.rest.noExchangeBarBefore++; } else {
          if (prev.close === a.prevClose) out.rest.prevCloseMatches++; else out.rest.prevCloseDiffers++;
          const gap = Math.round((localToMicros(venue, a.tradingDay) - prev.start) / 86_400_000_000);
          add(out.rest.gapDays, gap <= 4 ? '1-4' : gap <= 14 ? '5-14' : '>14');
        }
        const ratio = a.referencePrice / a.prevClose;
        add(out.rest.ratio, ratio < 0.5 ? '<0.5' : ratio < 0.9 ? '0.5-0.9' : ratio < 0.999 ? '0.9-0.999' : ratio <= 1.001 ? '≈1' : '>1');
      }
    }
    return out;
  };

  if (options.autoStart !== false) {
    timer = (options.setTimer ?? ((fn, ms) => setInterval(fn, ms)))(() => { void tick(); }, options.checkEveryMs ?? 10 * 60_000);
  }

  return {
    'exchange-sync': async () => ({ result: startSync() }),
    'exchange-audit': async () => audit(),
    'exchange-status': async (args) => {
      // 別的工作常常問忙不忙，不用每次都把整份進度算一遍。
      if (args.brief) return { running: daily.running, last: await loadStatus() };
      const progress = await loadProgress();
      const venues = Object.fromEntries((['TWSE', 'TPEX'] as const).map((v) => {
        const done = [...(progress.done[v] ?? [])].sort();
        return [v, { days: done.length, from: done[0] ?? null, to: done.at(-1) ?? null, reachedStart: progress.reachedStart[v] ?? null, ...(client ? client.state(v) : {}) }];
      }));
      // 存下來的狀態另放一層：欄位撞名時不會蓋掉即時的 running、counts。
      return { running: daily.running, startedAt: daily.startedAt ?? null, finishedAt: daily.finishedAt ?? null, counts: daily.counts ?? null, venues, last: await loadStatus(), delistedBars: delisted.list() ? await past.status() : null };
    },
  };
}
