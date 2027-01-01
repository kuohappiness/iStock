// 端對端測試用的帳務：兩年的虛構交易真的存進資料庫（記憶體裡），畫面存的設定真的寫進去再讀出來；交易分析的服務和正式的是同一支。
// 收集那一段（登入券商、排隊、關檔）不在這裡，apps/server/tests/accounting-books.test.ts 測；這裡用 step 換成收集到一半、讀不出來這些樣子。
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openAccounting, readTradingFacts, rebuild, writeEdit } from '@istock/accounting';
import type { TradingFacts } from '@istock/accounting';
import { loadSample, SAMPLE_ACCOUNT } from '../../../../packages/accounting/src/sample.ts';
import type { BooksSource } from '../../src/accounting/collector.ts';
import type { Row } from './analysis-kit.ts';
import { initMarket, marketWriter } from '../../src/storage/market-db.ts';
import { barOf, books as sampleBooks, pricesOf, putShares, sample, settings } from './analysis-kit.ts';

/** 虛構的代號是 91xx，照編碼會當成存託憑證、不拆稅；給出去時換成像一般股票的，寫進來時換回去。 */
const shown = (text: string): string => text.replace(/(TWSE|TPEX):91/g, '$1:12');
const stored = (text: string): string => text.replace(/(TWSE|TPEX):12/g, '$1:91');

/** collect：晚上收集完，多了最後一天。broken、mended：帳務檔打不開、又好了。spoil：讀出來的算不了。empty：有帳戶，還沒有任何一筆買賣。unlisted：除息的那一檔沒有買進的明細；bare：還抱著的全都沒有明細，也沒有平倉。forget、back：帳務刪掉、又有了。hold、release：正在收集，存設定要排隊。 */
export type BooksStep = 'collect' | 'broken' | 'mended' | 'spoil' | 'empty' | 'forget' | 'back' | 'unlisted' | 'bare' | 'hold' | 'release';
export interface LiveBooks extends BooksSource { step(name: BooksStep): void }

/** 除息的是虛構的第 5 檔（帳務最後還抱著）：哪一天、每股幾元。 */
const PAID = { fifth: /05$/, day: '2025-12-24', cash: '2.5' };
/** 第一筆買進的前一個交易日：第一天的漲跌要有前一天才比得了。 */
const BEFORE = '2023-12-29';
/** 每一檔兩年的日 K、一次除息、含息的大盤（比日 K 晚一天才有），寫進伺服器要開的那個檔（伺服器起來以前叫）。 */
export async function putPrices(dataDir: string): Promise<void> {
  const db = new DatabaseSync(join(dataDir, 'market.sqlite'));
  initMarket(db);
  const prices = pricesOf(await sampleBooks());
  const first = prices.filter((r) => r[1] === sample.days[0]).map((r): Row => [r[0], BEFORE, r[2]]);
  const paid = first.map((r) => r[0]).find((id) => PAID.fifth.test(id))!;
  marketWriter(db).writeBars([...first, ...prices].map((r) => ({ table: 'bar', bar: barOf(r) })));
  db.prepare("INSERT INTO corporate_action (instrument, trading_day, prev_close, reference_price, kind, source, ts) VALUES (?, ?, 9000, 8750, 'dividend', 'exchange', 0)").run(paid, PAID.day);
  db.close();
  const upto = [BEFORE, ...sample.days.slice(0, -2)];
  putShares(dataDir, { rows: [['twse.dividend', paid, PAID.day, { cash: PAID.cash }]], index: upto.map((day, i) => [day, (20_000 + i * 9 + Math.sin(i / 11) * 700).toFixed(2)]) });
}
/** 日 K 與公司行動都抓齊了：伺服器的設定。 */
export const marketSettings = settings;

export async function liveBooks(): Promise<LiveBooks> {
  const { db } = await openAccounting(':memory:', { now: () => 1 });
  loadSample(db, sample);
  rebuild(db);
  const last = sample.days.at(-1)!;
  const listeners: (() => void)[] = [];
  /** 最後一天還沒收集。 */
  let late = true;
  let view: ReturnType<BooksSource['view']>;
  let free = Promise.resolve();
  let release = () => {};
  const give = (facts: TradingFacts) => { view = { books: { accounts: facts.accounts, feePlans: facts.feePlans, bytes: new TextEncoder().encode(JSON.stringify({ ...facts, accounts: facts.accounts.map((a) => ({ ...a, at: null })) })).buffer as ArrayBuffer } }; };
  const now = () => {
    const facts = JSON.parse(shown(JSON.stringify(readTradingFacts(db, [SAMPLE_ACCOUNT])))) as TradingFacts;
    if (late) facts.covered = facts.covered.filter((c) => c.day < last);
    return facts;
  };
  const read = () => give(now());
  const without = (facts: TradingFacts, gone: (id: string) => boolean): TradingFacts => ({
    ...facts, openLots: facts.openLots.filter((o) => !gone(o.instrument)), positionDays: facts.positionDays.map((p) => (gone(p.instrument) ? { ...p, lots: false } : p)), covered: facts.covered.map((c) => (c.what === 'positions' ? { ...c, state: 'lots_missing' } : c)),
  });
  const tell = () => { for (const fn of listeners) fn(); };
  const steps: Record<BooksStep, () => void> = {
    collect() { late = false; read(); }, broken() { view = { ...view, problem: 'database' }; }, mended: read, forget() { view = undefined; }, back: read,
    spoil() { view = { books: { ...view!.books!, bytes: new TextEncoder().encode('{}').buffer as ArrayBuffer } }; },
    empty: () => give({ ...now(), realized: [], openLots: [], positionDays: [] }),
    unlisted() { give(without(now(), (id) => PAID.fifth.test(id))); }, bare() { const all = without(now(), () => true); give({ ...all, realized: [], positionDays: all.positionDays.filter((p) => p.day >= sample.days.at(-2)!) }); },
    hold() { free = new Promise((resolve) => { release = resolve; }); }, release: () => release(),
  };
  read();
  return {
    view: () => view, onChange(fn) { listeners.push(fn); }, read: async () => { read(); tell(); },
    async write(edit) {
      await free;
      const done = writeEdit(db, JSON.parse(stored(JSON.stringify(edit))) as typeof edit, [SAMPLE_ACCOUNT], { at: Date.now() * 1000 });
      if (done === 'ok') { read(); tell(); }
      return done;
    },
    step(name) { steps[name](); tell(); },
  };
}
