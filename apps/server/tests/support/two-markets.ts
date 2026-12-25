// 兩個市場同時跑的核心，給 two-markets.test.ts 與 taifex-closure.test.ts 用：台股的規則用模擬行情的 SIM，另一個是有夜盤的市場。
// 來源是假的，時鐘自己撥，資料由測試一筆一筆送。
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { localTextToMicros, marketOf, microsToLocalText, parseInstrumentId } from '@istock/model';
import type { AlertCommand } from '@istock/model';
import type { AdapterResult, Bar, HistoryBarRequest, Instrument, InstrumentDay, MarketData, Micros, Snapshot, Trade } from '@istock/sdk';
import { createCalendar, holidayTables } from '../../src/core/calendar.ts';
import { createCore } from '../../src/core/core.ts';
import type { CoreOptions } from '../../src/core/core.ts';
import type { Logger } from '../../src/core/log.ts';
import type { Storage, StorageOptions } from '../../src/storage/storage.ts';
import { closeBeforeRemoving, manualTimers, openTestStorage, tempDir } from '../harness.ts';
import '../../../../packages/model/tests/fake-markets.ts';

export const TW = 'SIM:X1';
export const NIGHT = 'NITE:X1';
/** 真的期貨市場規則（modules/market-taifex）下的一檔；行情是自編的。 */
export const FUTURE = 'TAIFEX:TXFR1';
export const time = (text: string): Micros => localTextToMicros(text, 'SIM');
export const hm = (ts: Micros) => microsToLocalText(ts, 'SIM').slice(5, 16);
export const trade = (instrument: string, text: string, price: number, size = 1): Trade => ({ type: 'trade', v: 0, instrument, source: 'fake', ts: time(text), price, size, side: 'unknown' });
export const turn = () => new Promise((r) => setImmediate(r));

interface Options {
  dir?: string;
  otherVenues?: CoreOptions['otherVenues'];
  storage?: Partial<StorageOptions>;
  core?: Partial<CoreOptions>;
  viewing?: string[];
  /** 夜盤市場的那一檔（預設是假市場的 NIGHT）。 */
  night?: string;
  /** 夜盤市場的開機會卡住：不等它。 */
  stuck?: boolean;
  /** 啟動時來源還沒連上。 */
  down?: boolean;
  /** 啟動之前就標了臨時休市的日子（真的伺服器從資料庫讀回來的）：夜盤市場的。 */
  closed?: string[];
  /** 換日前先改掉的來源行為。 */
  setup?(source: Source): void;
  wrapStorage?(storage: Storage): Storage;
}

/** 假的來源的行為，測試中途可以改。 */
export interface Source {
  /** 清單裡有哪幾檔。 */
  listed: string[];
  /** 這一檔的參考價是哪一天的（預設是它的市場現在的交易日）；undefined 是那一檔沒有參考價。 */
  dated(instrument: string): string | undefined;
  listFails: boolean;
  /** 清單留在伺服器的市場的代號（不寫是 listed 裡的那幾檔）；查不查得到。 */
  catalog?: string[];
  catalogFails?: boolean;
  /** 商品資料的參考價（預設 10,000）。 */
  reference?(instrument: string): number | undefined;
  /** 快照：回傳 undefined 的那幾檔不回。 */
  snapshot(instrument: string): Partial<Snapshot> | undefined;
  /** 歷史 K：預設回一根不在交易時段裡的（不是空的，也補不到缺口）。 */
  history(request: HistoryBarRequest): Bar[];
  /** 商品資料還沒換成今天的時，來源先給的參考價（details 的 early）。 */
  early?(instrument: string): number | undefined;
  /** 歷史 K 要等它才回（沒給就馬上回）。 */
  historyGate?(): Promise<void> | undefined;
  /** 訂不到的那幾檔。 */
  refused: string[];
  relogin: undefined | (() => boolean);
  /** 這幾檔的快照一直不回。 */
  stuck: string[];
}

export async function startTwo(t: TestContext, start: string, options: Options = {}) {
  const night = options.night ?? NIGHT;
  const nightVenue = parseInstrumentId(night).venue;
  const dir = options.dir ?? tempDir(t);
  let now = time(start);
  let emit!: (data: MarketData) => void;
  const logs: string[] = [];
  const note = (event: string, fields?: unknown) => { logs.push(`${event} ${JSON.stringify(fields ?? {})}`); };
  const log: Logger = { info: note, warn: note, error: note, flush: async () => {}, close: async () => {} };
  const calendar = createCalendar(holidayTables());
  for (const day of options.closed ?? []) calendar.markClosed(nightVenue, day);
  const timers = manualTimers(() => now);
  const dayOf = (id: string) => calendar.tradingDayAt(parseInstrumentId(id).venue, now);
  const source: Source = {
    listed: [TW, night], dated: dayOf, listFails: false,
    snapshot: () => ({}), refused: [], relogin: undefined, stuck: [],
    history: ({ instrument }) => [{ type: 'bar', v: 0, instrument, source: 'fake', ts: now, interval: '1m', start: time(`${dayOf(instrument)}T06:00:00`), tradingDay: dayOf(instrument), open: 10_000, high: 10_000, low: 10_000, close: 10_000, volume: 1, final: true }],
  };
  options.setup?.(source);
  /** 問過來源什麼：清單、快照（哪幾檔、什麼時候）、歷史 K。 */
  const asked = { lists: [] as string[], catalogs: [] as string[], details: [] as string[][], exchanges: [] as (string | undefined)[], snapshots: [] as string[], history: [] as HistoryBarRequest[] };
  let gate: Promise<void> | undefined;
  const storage = await openTestStorage({ dir, flushEveryMs: 5, systemNow: () => now, ...options.storage });
  /** 清單留在伺服器的市場（美股）：不在整份清單裡，走 catalog 與 details。 */
  const onServer = (instrument: string) => marketOf(parseInstrumentId(instrument).venue).rules.listing === 'search';
  const listing = async (listed: readonly string[]): Promise<AdapterResult<{ instruments: Instrument[]; days: InstrumentDay[] }>> => {
    await gate;
    if (source.listFails) return { ok: false, error: { code: 'disconnected', message: 'test' } };
    const instruments = listed.map((instrument): Instrument => {
      const { venue, symbol } = parseInstrumentId(instrument);
      const { rules } = marketOf(venue);
      const future = venue === nightVenue && rules.kinds.future;
      const etf = venue === nightVenue && rules.kinds.etf;
      if (etf) return { type: 'instrument', v: 0, source: 'fake', ts: now, instrument, symbol, venue, name: `虛構${symbol}`, kind: 'etf', currency: rules.currency, priceDecimals: 4, lotSize: 1, tickRule: etf.tickRule };
      return { type: 'instrument', v: 0, source: 'fake', ts: now, instrument, symbol, venue, name: `虛構${symbol}`, kind: future ? 'future' : 'stock', currency: 'TWD', priceDecimals: future ? 0 : 2, lotSize: future ? 1 : 1000, tickRule: future ? future.tickRule : 'tw-stock' };
    });
    const days = listed.flatMap((instrument): InstrumentDay[] => {
      const tradingDay = source.dated(instrument);
      return tradingDay === undefined ? [] : [{ type: 'instrumentDay', v: 0, source: 'fake', ts: now - 3600_000_000, instrument, tradingDay, referencePrice: source.reference?.(instrument) ?? 10_000, limitUp: 11_000, limitDown: 9_000 }];
    });
    return { ok: true, value: { instruments, days } };
  };
  const core = createCore({
    createAdapter(push) {
      emit = push;
      return {
        source: 'fake', simulated: true, start() { emit({ type: 'sourceStatus', v: 0, source: 'fake', ts: now, venue: 'SIM', state: options.down ? 'reconnecting' : 'connected' }); }, stop() {},
        subscribe: async (instrument) => (source.refused.includes(instrument) ? { ok: false, error: { code: 'notSupported', message: 'test' } } : { ok: true, value: undefined }),
        unsubscribe: async () => {},
        relogin: () => source.relogin?.() ?? false,
        instruments: () => { asked.lists.push(hm(now)); return listing(source.listed.filter((id) => !onServer(id))); },
        async catalog(venue) {
          asked.catalogs.push(hm(now));
          if (source.catalogFails) return { ok: false, error: { code: 'disconnected', message: 'test' } };
          return { ok: true, value: (source.catalog ?? source.listed.filter((id) => parseInstrumentId(id).venue === venue).map((id) => parseInstrumentId(id).symbol)).map((symbol) => ({ symbol, exchange: 'NYSE' })) };
        },
        details: (list) => { asked.details.push(list.map((d) => d.instrument).sort()); asked.exchanges.push(...list.map((d) => d.exchange));
          return listing(source.listed.filter((id) => list.some((d) => d.instrument === id))).then((got) => (!got.ok || !source.early ? got : { ok: true, value: { ...got.value, early: list.flatMap(({ instrument }): InstrumentDay[] => {
            const referencePrice = source.early!(instrument);
            return referencePrice === undefined ? [] : [{ type: 'instrumentDay', v: 0, source: 'fake', ts: now, instrument, tradingDay: dayOf(instrument), referencePrice }];
          }) } }));
        },
        async snapshots(ids = []) {
          asked.snapshots.push(`${hm(now)} ${ids.join(',')}`);
          if (ids.some((id) => source.stuck.includes(id))) await new Promise(() => {});
          return { ok: true, value: ids.flatMap((instrument): Snapshot[] => {
            const extra = source.snapshot(instrument);
            return extra ? [{ type: 'snapshot', v: 0, instrument, source: 'fake', ts: now - 1, tradingDay: dayOf(instrument), referencePrice: 10_000, volume: 0, ...extra }] : [];
          }) };
        },
        async historyBars(request) { asked.history.push(request); await source.historyGate?.(); return { ok: true, value: source.history(request) }; },
        usage: async () => ({ ok: true, value: { connections: 1, bytes: 0, limitBytes: 500_000_000, remainingBytes: 500_000_000 } }),
      };
    },
    clock: { kind: 'manual', now: () => now }, venue: 'SIM', otherVenues: options.otherVenues ?? [nightVenue], calendar, storage: options.wrapStorage?.(storage) ?? storage, quota: 10, systemNow: () => now, timers, log,
    sleepGapMicros: 60_000_000, alertBackfillTimeoutMs: 24 * 3600_000, schedulerLimits: { queryTimeoutMs: 24 * 3600_000 },
    ...options.core,
  });
  closeBeforeRemoving(dir, () => core.stop());
  const told: [string, unknown][] = []; // 告訴裝置的控制訊息
  const { broadcast } = core.bus;
  core.bus.broadcast = (key, message) => { told.push([key, message]); broadcast.call(core.bus, key, message); };
  await core.start();
  if (!options.stuck) await core.rolled(); // 開機不等夜盤市場：測試裡等它也好
  core.setDemand('d1', 'viewing', options.viewing ?? [TW, night]);
  const settle = async () => {
    for (let i = 0; i < 5; i++) { await core.subscriptions.settled(); await core.snapshots.idle(); await turn(); }
    await storage.flush();
  };
  await settle();
  return {
    core, storage, dir, source, asked, logs, told, settle, calendar,
    set(text: string) { now = time(text); },
    now: () => now,
    async tick(text?: string) { if (text) now = time(text); timers.fire(); await core.tick(); await settle(); },
    /** 5 秒 5 秒走到，不等查詢（有一檔的快照一直不回時用）。 */
    async beat(text: string) { const to = time(text); while (now < to) { now = Math.min(to, now + 5_000_000); timers.fire(); await core.tick(); await new Promise((r) => setTimeout(r, 10)); } },
    /** 半分鐘半分鐘走到（不當成睡著）。 */
    async walk(text: string) { const to = time(text); while (now < to) { now = Math.min(to, now + 30_000_000); timers.fire(); await core.tick(); await core.snapshots.idle(); await turn(); } await settle(); },
    send(...list: MarketData[]) { for (const data of list) emit(data); },
    state(state: 'connected' | 'reconnecting') { emit({ type: 'sourceStatus', v: 0, source: 'fake', ts: now, venue: 'SIM', state }); },
    holdList() { let open!: () => void; gate = new Promise((r) => { open = r; }); return () => { gate = undefined; open(); }; },
    freeList() { gate = undefined; },
    fire() { timers.fire(); },
    bars: (id: string) => core.bars.bars(id).map((b) => [hm(b.start), b.close, b.tradingDay]),
    days: () => [TW, night].map((id) => core.snapshots.get(id)?.tradingDay),
    alert: (command: AlertCommand) => core.alerts.apply({ opId: `op${++ops}`, deviceId: 'dev1', command }),
    /** 等到條件成立（背景執行緒存帳、查詢要一點時間）。 */
    async until(done: () => boolean) { for (let i = 0; i < 1000 && !done(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(done()); },
  };
}
let ops = 0;
