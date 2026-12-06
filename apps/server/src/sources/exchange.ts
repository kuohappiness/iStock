// 證交所與櫃買中心的公開資料接進伺服器（docs/tasks/twse-tpex-adapter.md 3.7，P2）。
// 管理指令：
// - exchange-check：抓官方的事件表（同一天抓過就用存下來的；refresh 重抓），和現在存的事件、FinLab 上次從頭補齊的還原倍數比。
//   印各類的檔數；detail 才印代號與日子（只給使用者自己的視窗，不寫 log）。要先在同一次開機裡跑過 finlab-sync full。
//   detail 只回差最多的 💡 30 檔（管理通道一行有上限）。
// - exchange-sync：現在就在背景補一次（P5）：先抓官方的事件表（第一次從最早，之後從上次抓到的那天往前 💡 30 天），寫進 market.sqlite；
//   再補官方的日 K（P4）：從最近一個收完的交易日往回抓，抓過的不再抓，重開接著抓。交易所的蓋掉 FinLab 與伺服器自己存的
//   （3.3，使用者 2026-12-06 選交易所為準）。已經在跑時回 busy。
// - 自動：伺服器開著時每 💡 10 分鐘看一次；台北 💡 18:00 以後、上次成功早於最近一個已過的 18:00 就跑；失敗後 💡 1 小時再試。
// - exchange-status：事件抓到哪天、日 K 補到哪裡、上次的結果、被擋的次數；不印代號。
// - exchange-audit：查「我們有、官方沒有」的事件（P6）：只回各類的筆數，不回代號。資料庫只有服務讀得到，所以在伺服器這一端算。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FinlabHistory } from '@istock/adapter-finlab';
import { backfillDaily, createSiteClient, EXCHANGE_SOURCE, fetchOfficialEvents, judge, REPORTS, toCorporateActions } from '@istock/adapter-twse-tpex';
import type { DailyCounts, DailyProgress, FetchEventsResult, SiteClient, SiteClientOptions } from '@istock/adapter-twse-tpex';
import type { CorporateAction, InstrumentId } from '@istock/sdk';
import { addDays, localParts, localToMicros } from '@istock/sdk';
import { AdminError } from '../admin/channel.ts';
import type { AdminCommand } from '../admin/channel.ts';
import type { CommandHost } from '../server.ts';

export interface ExchangeServerOptions {
  /** 測試：假的網站與時鐘。 */
  client?: SiteClientOptions;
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
  events?: { rows: number; saved: number; mismatched: number; unknownCodes: number; offTick: number; failed: string[] };
}

const CACHE_VERSION = 1;
const DETAIL_KEPT = 30;
const PROGRESS_SETTING = 'exchange.daily';
/** 每天幾點以後當天的收盤行情算公布了（台北；💡 18:00，P6 查）。 */
const PUBLISHED_HOUR = 18;
const EARLIEST = { TWSE: '2004-02-11', TPEX: '2004-01-02' } as const;
const STATUS_SETTING = 'exchange.status';
const EVENTS_OVERLAP_DAYS = 30;
const RETRY_MS = 60 * 60_000;
/** 上櫃的收盤行情最早有的那天（P6 在使用者的電腦上補到的）。 */
const EXCHANGE_TPEX_BARS_FROM = '2007-01-29';

export function exchangeCommands(host: CommandHost, finlab: Pick<FinlabHistory, 'checkRatios'> | undefined, options: ExchangeServerOptions = {}): Record<string, AdminCommand> {
  const dir = join(host.dataDir, 'exchange');
  const cacheFile = join(dir, 'events.json');
  const now = options.systemNow ?? (() => Date.now() * 1000);
  let running = false;
  let client: SiteClient | undefined;
  const siteClient = () => (client ??= createSiteClient(options.client));
  let daily: { running: boolean; startedAt?: number; finishedAt?: number; counts?: DailyCounts; stop: boolean } = { running: false, stop: false };
  let timer: unknown;
  let stopping = false;
  let current: Promise<void> | undefined;
  // 關機時等跑到一半的那次停好、存完進度，才讓伺服器關資料庫。
  host.onStop(async () => {
    stopping = true;
    daily.stop = true;
    if (timer !== undefined) (options.clearTimer ?? ((t) => clearInterval(t as ReturnType<typeof setInterval>)))(timer);
    await current;
  });
  const loadStatus = async (): Promise<SyncStatus> => {
    try { return JSON.parse((await host.storage.getSetting(STATUS_SETTING)) ?? '{}') as SyncStatus; } catch { return {}; }
  };
  const hasMarket = () => host.core.instrumentList().some((i) => i.instrument.startsWith('TWSE:') || i.instrument.startsWith('TPEX:'));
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
    const today = localParts(now(), 'TWSE').day;
    const from = status.eventsThrough ? addDays(status.eventsThrough, -EVENTS_OVERLAP_DAYS) : undefined;
    const fetched = await fetchOfficialEvents(siteClient(), { today, ...(from ? { from } : {}) });
    const failed = fetched.reports.filter((r) => r.result !== 'ok').map((r) => `${r.report}:${r.result}`);
    const converted = toCorporateActions(fetched.rows, host.core.instrumentList());
    const actions = [...converted.actions.values()].flat();
    const r = actions.length ? await host.storage.importCorporateActions(actions) : { saved: 0, mismatched: 0 };
    status.events = { rows: fetched.rows.length, saved: r.saved, mismatched: r.mismatched, unknownCodes: converted.unknownCodes, offTick: converted.offTick, failed };
    if (!failed.length) status.eventsThrough = today;
    host.log.info('exchange.events', { rows: fetched.rows.length, saved: r.saved, mismatched: r.mismatched, failed: failed.length });
    return failed.length === 0;
  };

  const runSync = async () => {
    const status = await loadStatus();
    status.lastRunAt = now();
    let ok = false;
    try {
      ok = await syncEvents(status);
      if (!daily.stop) {
        await runDaily();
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

  const tick = async () => {
    if (stopping || daily.running || !hasMarket()) return;
    const status = await loadStatus();
    const due = (status.lastSuccessAt ?? 0) < lastPublish();
    const waiting = status.lastResult && status.lastResult !== 'ok' && status.lastRunAt !== undefined && now() - status.lastRunAt < RETRY_MS * 1000;
    if (due && !waiting) startSync();
  };

  const runDaily = async () => {
    const progress = await loadProgress();
    const t = localParts(now(), 'TWSE');
    const latest = t.microsOfDay >= PUBLISHED_HOUR * 3_600_000_000 ? t.day : addDays(t.day, -1);
    let sinceSave = 0;
    try {
      daily.counts = await backfillDaily({
        client: siteClient(), sink: host.storage, instruments: host.core.instrumentList(), progress, latest, earliest: EARLIEST,
        shouldStop: () => daily.stop,
        onDay: async (p) => { if (++sinceSave >= 20) { sinceSave = 0; await host.storage.setSetting(PROGRESS_SETTING, JSON.stringify(p)); } },
      });
    } finally {
      await host.storage.setSetting(PROGRESS_SETTING, JSON.stringify(progress));
      host.log.info('exchange.daily-end', { ...(daily.counts ?? {}) });
    }
  };

  const officialEvents = async (refresh: boolean): Promise<FetchEventsResult & { cached: boolean }> => {
    const today = localParts(now(), 'TWSE').day;
    if (!refresh && existsSync(cacheFile)) {
      try {
        const saved = JSON.parse(readFileSync(cacheFile, 'utf8')) as { v?: number; day?: string } & FetchEventsResult;
        if (saved.v === CACHE_VERSION && saved.day === today && Array.isArray(saved.rows) && Array.isArray(saved.reports)) return { rows: saved.rows, reports: saved.reports, cached: true };
      } catch { /* 壞掉就重抓 */ }
    }
    const result = await fetchOfficialEvents(siteClient(), { today });
    if (result.reports.every((r) => r.result === 'ok')) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(cacheFile, JSON.stringify({ v: CACHE_VERSION, day: today, ...result }));
    }
    host.log.info('exchange.fetch', { reports: result.reports.length, rows: result.rows.length, failed: result.reports.filter((r) => r.result !== 'ok').length });
    return { ...result, cached: false };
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
    'exchange-check': async (args) => {
      const ratios = finlab?.checkRatios() ?? new Map();
      if (!ratios.size) throw new AdminError('還沒有 FinLab 的核對結果：先跑 istock-admin finlab-sync full（同一次開機）');
      if (running) throw new AdminError('已經在跑了');
      running = true;
      try {
        const fetched = await officialEvents(args.refresh === true);
        const converted = toCorporateActions(fetched.rows, host.core.instrumentList());
        const ours = new Map<InstrumentId, CorporateAction[]>();
        for (const id of ratios.keys()) ours.set(id, await host.storage.loadCorporateActions(id));
        const earliest = (kind: CorporateAction['kind'], instrument: InstrumentId) => {
          const venue = instrument.split(':')[0];
          const report = REPORTS.find((r) => r.venue === venue && r.kind === kind);
          return report && fetched.reports.some((o) => o.report === report.id && o.result === 'ok') ? report.earliest : undefined;
        };
        const { summary, verdicts } = judge({ finlab: ratios, ours: (i) => ours.get(i) ?? [], official: converted.actions, coverage: earliest });
        return {
          cached: fetched.cached,
          reports: fetched.reports,
          official: { rows: fetched.rows.length, unknownCodes: converted.unknownCodes, offTick: converted.offTick, duplicates: converted.duplicates },
          summary,
          ...(args.detail === true ? { verdicts: verdicts.slice(0, DETAIL_KEPT) } : {}),
        };
      } finally {
        running = false;
      }
    },
    'exchange-sync': async () => ({ result: startSync() }),
    'exchange-audit': async () => audit(),
    'exchange-status': async () => {
      const progress = await loadProgress();
      const venues = Object.fromEntries((['TWSE', 'TPEX'] as const).map((v) => {
        const done = [...(progress.done[v] ?? [])].sort();
        return [v, { days: done.length, from: done[0] ?? null, to: done.at(-1) ?? null, reachedStart: progress.reachedStart[v] ?? null, ...(client ? client.state(v) : {}) }];
      }));
      const status = await loadStatus();
      return { running: daily.running, startedAt: daily.startedAt ?? null, finishedAt: daily.finishedAt ?? null, counts: daily.counts ?? null, venues, ...status };
    },
  };
}
