// 交易分析伺服器測試共用的：兩年的虛構帳務、market.sqlite、假的帳務來源與真的服務（真的背景執行緒）。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { openAccounting, readTradingFacts, rebuild } from '@istock/accounting';
import type { TradingFacts } from '@istock/accounting';
import { addDays, localToMicros } from '@istock/model';
import type { Bar } from '@istock/model';
import { loadSample, makeSample, SAMPLE_ACCOUNT } from '../../../../packages/accounting/src/sample.ts';
import type { BooksSource } from '../../src/accounting/collector.ts';
import { traded } from '../../src/analysis/input.ts';
import { createAnalysis } from '../../src/analysis/service.ts';
import type { AnalysisOptions, AnalysisService } from '../../src/analysis/service.ts';
import type { AnalysisStatus } from '../../src/analysis/status.ts';
import { FORECAST_TABLES, SHARE_TABLES, TOTAL_RETURN } from '@istock/adapter-twse-tpex';
import { SHARES_META, TOTAL_RETURN_INDEX } from '../../src/sources/share-tables.ts';
import type { TableStatus } from '../../src/sources/share-tables.ts';
import { getMarketMeta, initMarket, marketWriter, setMarketMeta } from '../../src/storage/market-db.ts';
import { saveIndexDays, saveShares } from '../../src/storage/shares-db.ts';
import { closeBeforeRemoving, tempDir } from '../harness.ts';

export const sample = makeSample(1);
export const LAST = sample.days.at(-1)!;
let made: Promise<TradingFacts> | undefined;
/** 兩年的虛構帳務：真的存進資料庫再讀出來。虛構的代號是 91xx，照編碼會當成存託憑證、不拆稅；換成像一般股票的。 */
export const books = () => (made ??= (async () => {
  const { db } = await openAccounting(':memory:', { now: () => 1 });
  loadSample(db, sample);
  rebuild(db);
  const facts = readTradingFacts(db, [SAMPLE_ACCOUNT]);
  db.close();
  return JSON.parse(JSON.stringify(facts).replace(/(TWSE|TPEX):91/g, '$1:12')) as TradingFacts;
})());

export type Row = [id: string, day: string, close: number, more?: { volume?: number; high?: number; low?: number }];
export const barOf = ([instrument, day, close, more]: Row): Bar => {
  const start = localToMicros(instrument.slice(0, instrument.indexOf(':')), day);
  return { type: 'bar', v: 0, instrument, source: 'exchange', interval: '1d', start, ts: start, tradingDay: day, open: close, high: more?.high ?? close, low: more?.low ?? close, close, volume: more?.volume ?? 1000, final: true } as Bar;
};
/** 股利的每一張表都從最早補到 through（預告的看到那天）。 */
export const allShares = (through: string): Record<string, TableStatus> => Object.fromEntries([...SHARE_TABLES, TOTAL_RETURN, ...FORECAST_TABLES].map((t) => [t.id, { lastTryAt: 1, lastOkAt: 1, result: 'ok', ...('earliest' in t ? { from: t.earliest } : {}), through }]));
export interface Shares { status?: Record<string, TableStatus>; /** 哪一張表、哪一檔（市場:代號）、哪一天、內容。 */ rows?: [table: string, id: string, day: string, body: object][]; index?: [day: string, value: string][] }
export function putShares(dir: string, { status = allShares(LAST), rows = [], index = [] }: Shares): void {
  const db = new DatabaseSync(join(dir, 'market.sqlite'));
  for (const [table, id, day, body] of rows) saveShares(db, table, id.slice(0, 4), [{ code: id.slice(5), day, body: body as never }], undefined, 1 as never);
  saveIndexDays(db, TOTAL_RETURN_INDEX, index.map(([day, value]) => ({ day, value })), 1 as never);
  setMarketMeta(db, SHARES_META, JSON.stringify(status));
  db.close();
}
/** 收盤價是分。股利的表都抓齊了、裡面沒有東西；要有的用 putShares。actions：哪一檔、哪一天、參考價、哪一種。 */
export function market(t: TestContext, rows: readonly Row[], actions: readonly [string, string, number, string | null][] = []): string {
  const dir = tempDir(t);
  const db = new DatabaseSync(join(dir, 'market.sqlite'));
  initMarket(db);
  marketWriter(db).writeBars(rows.map((r) => ({ table: 'bar', bar: barOf(r) })));
  for (const [id, day, reference, kind] of actions) db.prepare('INSERT INTO corporate_action (instrument, trading_day, prev_close, reference_price, kind, source, ts) VALUES (?, ?, ?, ?, ?, ?, 0)').run(id, day, reference, reference, kind, 'exchange');
  setMarketMeta(db, SHARES_META, JSON.stringify(allShares(LAST)));
  db.close();
  return dir;
}
/** 每一檔每天都有收盤價：那天有成交的照成交價，沒有的沿用。 */
export function pricesOf(facts: TradingFacts): Row[] {
  const seen = new Map<string, number>();
  for (const r of facts.realized) { seen.set(`${r.instrument}|${r.closeDay}`, r.price); for (const l of r.lots ?? []) seen.set(`${r.instrument}|${l.openDay}`, l.openPrice); }
  for (const o of facts.openLots) seen.set(`${o.instrument}|${o.openDay}`, o.openPrice);
  return traded(facts)!.instruments.flatMap((id) => { let price = 30; return sample.days.map((day): Row => { price = seen.get(`${id}|${day}`) ?? price; return [id, day, Math.round(price * 100)]; }); });
}
export const settings = (through = LAST) => {
  const done: string[] = [];
  for (let day = addDays(through, -60); day <= through; day = addDays(day, 1)) done.push(day);
  return { 'exchange.daily': JSON.stringify({ done: { TWSE: done, TPEX: done } }), 'exchange.status': JSON.stringify({ eventsThrough: through, eventsAt: localToMicros('TWSE', through, 19) }) } as Record<string, string>;
};
/** 收集那邊的帳務（accounting/collector.ts 的 books）：read 才讀得到，和真的一樣。 */
export function booksOf(facts: TradingFacts | undefined, over: Partial<BooksSource> = {}) {
  const listeners: (() => void)[] = [];
  let view: ReturnType<BooksSource['view']>;
  const give = (next: TradingFacts | undefined) => { view = next && { books: { accounts: next.accounts, feePlans: next.feePlans, bytes: new TextEncoder().encode(JSON.stringify(next)).buffer as ArrayBuffer } }; for (const fn of listeners) fn(); };
  return { view: () => view, onChange: (fn: () => void) => { listeners.push(fn); }, read: async () => give(facts), write: async () => 'ok' as const, give, set: (next: typeof view) => { view = next; for (const fn of listeners) fn(); }, ...over };
}
const metaOf = (dir: string, key: string): string | undefined => {
  if (!existsSync(join(dir, 'market.sqlite'))) return undefined;
  const db = new DatabaseSync(join(dir, 'market.sqlite'), { readOnly: true });
  try { return getMarketMeta(db, key); } finally { db.close(); }
};
/** 有一台開著交易分析那一頁：看到有新的就問（modules/trade-analysis 的 store.ts 也是這樣）。 */
export const watch = (analysis: Pick<AnalysisService, 'onChange' | 'query'>): void => analysis.onChange((state) => { if (state?.outdated) void analysis.query(state.revision, { kind: 'report', selection: 'all' }); });
export function service(t: TestContext, dataDir: string, facts: TradingFacts | undefined, stored = settings(), more: Partial<AnalysisOptions> = {}) {
  const logs: string[] = [];
  const write = (event: string, fields?: unknown) => { logs.push(JSON.stringify([event, fields])); };
  const analysis = createAnalysis({
    source: booksOf(facts), storage: { getSetting: async (key) => stored[key], getMarketMeta: async (key) => metaOf(dataDir, key) }, dataDir, indexes: () => ['TWSE:0000IX'],
    log: { info: write, warn: write, error: write, flush: async () => {}, close: async () => {} }, ...more,
  });
  // 背景執行緒可能正開著 market.sqlite：先關掉才刪資料夾，不然 Windows 刪不掉。
  closeBeforeRemoving(dataDir, () => analysis.close());
  t.after(() => analysis.close());
  return { logs, analysis, status: () => analysis.commands['analysis-status']!({}) as Promise<AnalysisStatus>, close: () => analysis.close() };
}
