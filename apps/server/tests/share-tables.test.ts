// 每股股利、換發率與報酬指數（docs/tasks/trade-analysis.md 第 1 段，AC-T-1～AC-T-3d）：改金額、改期、取消、除權又除息、往回補、
// 停機幾天補齊、格式不對整批不收、請求與 log 裡沒有持股。假的網站照官方的形狀回，代號是虛構的。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSiteClient } from '@istock/adapter-twse-tpex';
import { addDays, localToMicros } from '@istock/sdk';
import type { CorporateAction, InstrumentId } from '@istock/sdk';
import { dividendCommands } from '../src/sources/dividends.ts';
import type { DividendStatus } from '../src/sources/dividends.ts';
import { readShareFacts, sharesKey } from '../src/sources/share-events.ts';
import { SHARES_META, TOTAL_RETURN_INDEX } from '../src/sources/share-tables.ts';
import type { CommandHost } from '../src/server.ts';
import { openTestStorage, tempDir } from './harness.ts';

const roc = (day: string, how: 'cjk' | 'slash' | 'bare') => { const [y, m, d] = [Number(day.slice(0, 4)) - 1911, day.slice(5, 7), day.slice(8)]; return how === 'cjk' ? `${y}年${m}月${d}日` : how === 'slash' ? `${y}/${m}/${d}` : `${y}${m}${d}`; };
const iso = (compact: string) => `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;

interface Payout { code: string; day: string; cash?: string; /** 每千股 */ stock?: string; rights?: string; /** 認購價、每千股認購 */ price?: string; per?: string }
/** cash：同一天也除息，官方只反映在參考價裡。refundText：明細頁那一格寫的字。 */
interface Kept { code: string; day: string; per1000: string; refund?: string; cash?: string; refundText?: string }
/** 證交所捨去到分，櫃買四捨五入。 */
const refOf = (p: Kept, venue: 'TWSE' | 'TPEX') => { const cents = (50 - Number(p.refund ?? 0) - Number(p.cash ?? 0)) / Number(p.per1000) * 100_000; return ((venue === 'TWSE' ? Math.floor(cents + 1e-6) : Math.round(cents)) / 100).toFixed(2); };
/** 假的兩個網站：照日期區間回官方的表。 */
function fakeSites() {
  const site = {
    urls: [] as string[],
    today: '',
    twse: [] as Payout[], tpex: [] as Payout[], twseReduction: [] as Kept[], tpexReduction: [] as Kept[],
    forecast: { twse: [] as Payout[], tpex: [] as Payout[] },
    /** 整年都回空的。 */
    quiet: false,
    etf: [] as { code: string; day: string; pay: string; cash?: string }[],
    split: [] as { code: string; day: string; prev: string; ref: string }[],
    /** 指數從哪天開始有、哪幾天漏掉。 */
    index: { from: '2025-11-03', skip: [] as string[], /** OpenAPI、網頁報表最新到哪一天。 */ api: '9999', web: '9999' },
    /** 網址裡有這幾個字的，回這個。 */
    override: new Map<string, unknown>(),
  };
  const kind = (p: Payout, a: string, b: string) => `${p.stock || p.rights ? a : ''}${p.cash ? b : ''}`;
  const months = (prefix: string) => { const out: string[] = []; for (let d = `${prefix}-01`; d.startsWith(prefix); d = addDays(d, 1)) if (d >= site.index.from && d <= site.today && ![0, 6].includes(new Date(d).getUTCDay()) && !site.index.skip.includes(d)) out.push(d); return out; };
  const value = (d: string) => `${(20000 + Number(d.replaceAll('-', '')) % 9973).toLocaleString('en-US')}.50`;
  const answer = (url: string, form: URLSearchParams): unknown => {
    for (const [part, body] of site.override) if (url.includes(part)) return body;
    const q = new URL(url).searchParams;
    const within = <T extends { day: string }>(rows: T[]) => rows.filter((r) => (form.get('startDate') ? r.day >= form.get('startDate')!.replaceAll('/', '-') && r.day <= form.get('endDate')!.replaceAll('/', '-') : r.day >= iso(q.get('startDate')!) && r.day <= iso(q.get('endDate')!)));
    /** 問一整年的時候，一定有別家除息。 */
    const busy = (rows: Payout[]) => { const [from, to] = [form.get('startDate')?.replaceAll('/', '-') ?? iso(q.get('startDate')!), form.get('endDate')?.replaceAll('/', '-') ?? iso(q.get('endDate')!)]; return site.quiet || addDays(from, 180) > to ? rows : [...rows, { code: '000099', day: to, cash: '1' }]; };
    const none = { stat: '很抱歉，沒有符合條件的資料!' };
    if (url.includes('TWT49UDetail')) {
      const p = site.twse.find((r) => r.code === q.get('STK_NO') && r.day === iso(q.get('T1')!));
      return p ? { stat: 'ok', fields: ['股票代號', '股票名稱', '(每股配發現金股利)除息', '(增資配股) 除權', 'A. 按普通股股東持股比例每千股無償配股', 'B. 員工紅利轉增資', 'C. (有償) 現金增資', '每股認購金額', 'a. 公開承銷', 'b. 員工認購', ' c. 原股東認購', '按股東持股比例每千股認購'], data: [[`${p.code}  `, '甲', `${p.cash ?? '0'} 元／股`, '', `${p.stock ?? '0'} 股`, '0 股', `${p.rights ?? '0'} 股`, `${p.price ?? '0'} 元／股`, '0 股', '0 股', '0 股', `${p.per ?? '0.00000000'} 股`]] } : none;
    }
    if (url.includes('TWT49U')) {
      const rows = busy(within(site.twse));
      return rows.length ? { stat: 'OK', fields: ['資料日期', '股票代號', '股票名稱', '除權息前收盤價', '除權息參考價', '權值+息值', '權/息', '漲停價格', '跌停價格', '開盤競價基準', '減除股利參考價', '詳細資料'], data: rows.map((p) => [roc(p.day, 'cjk'), p.code, '甲', '50.00', '49.00', p.stock || p.rights ? `${Number(p.cash ?? 0) + 0.7}` : `${Number(p.cash).toFixed(6)}`, kind(p, '權', '息'), '', '', '', '', `${p.code},${p.day.replaceAll('-', '')}`]) } : none;
    }
    if (url.includes('TWTAVUDetail')) {
      const p = site.twseReduction.find((r) => r.code === q.get('STK_NO') && r.day === iso(q.get('FILE_DATE')!));
      return p ? { stat: 'OK', fields: ['股票代號', '名稱', '停止買賣日期', '每壹仟股換發新股票', '每股退還股款'], data: [[p.code, '甲', '', `${p.per1000} 股`, p.refundText ?? `${p.refund ?? '0'} 元/股`]] } : none;
    }
    if (url.includes('TWTAUU')) {
      const rows = within(site.twseReduction);
      return rows.length ? { stat: 'OK', fields: ['恢復買賣日期', '股票代號', '名稱', '停止買賣前收盤價格', '恢復買賣參考價', '漲停價格', '跌停價格', '開盤競價基準', '除權參考價', '減資原因', '詳細資料'], data: rows.map((p) => [roc(p.day, 'slash'), p.code, '甲', '50.00', refOf(p, 'TWSE'), '', '', '', '', p.refund ? '退還股款' : '彌補虧損', `${p.code},${p.day.replaceAll('-', '')}`]) } : none;
    }
    if (url.includes('TWTCAU')) { const rows = within(site.split); return rows.length ? { stat: 'OK', fields: ['恢復買賣日', '代號', '名稱', '種類', '停止買賣前收盤價', '恢復買賣參考價'], data: rows.map((p) => [roc(p.day, 'slash'), p.code, '甲', '分割', p.prev, p.ref]) } : none; }
    if (url.includes('TWTB8U')) return none;
    if (url.includes('etfDiv')) return { status: 'ok', fields: ['證券代號', '證券簡稱', '除息交易日', '收益分配基準日', '收益分配發放日', '收益分配金額 (每1受益權益單位)', '收益分配標準 (102年度起啟用)', '公告年度'], data: site.etf.map((p) => [p.code, '甲', roc(p.day, 'cjk'), '', roc(p.pay, 'cjk'), p.cash ?? null, '長文字', 115]) };
    if (url.includes('openapi') && url.includes('MFI94U')) return months([site.today, site.index.api].sort()[0]!.slice(0, 7)).filter((d) => d <= site.index.api).map((d) => ({ Date: roc(d, 'bare'), TAIEXTotalReturnIndex: value(d).replaceAll(',', '') }));
    if (url.includes('MFI94U')) { const rows = months(iso(q.get('date')!).slice(0, 7)).filter((d) => d <= site.index.web); return rows.length ? { stat: 'OK', fields: ['日期', '指數'], data: rows.map((d) => [` ${roc(d, 'slash')}`, value(d)]) } : none; }
    if (url.includes('TWT48U_ALL')) return site.forecast.twse.map((p) => ({ Date: roc(p.day, 'bare'), Code: p.code, Name: '甲', Exdividend: kind(p, '權', '息') || '息', StockDividendRatio: p.stock ? `${Number(p.stock) / 1000}` : '', SubscriptionRatio: p.rights ?? '', CashDividend: p.cash === '?' ? '' : p.cash ?? '0' }));
    if (url.includes('exright_prepost')) return site.forecast.tpex.map((p) => ({ ExRrightsExDividendDate: roc(p.day, 'bare'), SecuritiesCompanyCode: p.code, ExRrightsExDividend: kind(p, '除權', '除息') || '除息', StockDividendRatio: p.stock ? `${Number(p.stock) / 1000}` : '0.00000000', SubscriptionRatioToNewSharesIssued: p.rights ?? '0.00000000', CashDividend: p.cash === '?' ? '尚未公告' : p.cash ?? '0.00000000' }));
    if (url.includes('exDailyQ')) return { stat: 'ok', tables: [{ fields: ['除權息日期', '代號', '名稱', '除權息前收盤價', '除權息參考價', '權值', '息值', '權值+息值', '權/息', '現金股利', '每仟股無償配股', '現金增資股數', '現金增資認購價', '按持股比例仟股認購'], data: busy(within(site.tpex)).map((p) => [roc(p.day, 'slash'), p.code, '甲  ', '50.00', '49.00', '', '', '', `除${kind(p, '權', '息')}`, p.cash ?? '0.00000000', p.stock ?? '0.00000000', p.rights ?? '0', p.price ?? '0.00', p.per ?? '0.00000000']) }] };
    if (url.includes('revivt')) return { stat: 'ok', tables: [{ fields: ['恢復買賣日期', '股票代號', '名稱', '最後交易日之收盤價格', '減資恢復買賣開始日參考價格', '減資原因', '詳細資料'], data: within(site.tpexReduction).map((p) => [roc(p.day, 'bare'), p.code, '甲', '50.00', refOf(p, 'TPEX'), '退還股款', `<table><tr><th>每壹仟股換發新股票:</th><td>${p.per1000}&nbsp股</td></tr><tr><th>每股退還股款:</th><td>${p.refund ?? '0.00000000'}&nbsp元/股</td></tr><tr><th>現金增資配股率:</th><td>NA</td></tr></table>`]) }] };
    if (url.includes('bulletin/')) return { stat: 'ok', tables: [{ fields: [], data: [] }] };
    return [];
  };
  return { site, answer };
}

async function setup(t: TestContext, now = '2026-03-03') {
  const dir = tempDir(t);
  const { site, answer } = fakeSites();
  const clock = { now: localToMicros('TWSE', now, 19, 0) };
  const log: string[] = [];
  const write = (...args: unknown[]) => { log.push(JSON.stringify(args)); };
  const flags = { busy: false, dailyAt: Infinity, status: 200, onAsk: undefined as ((url: string) => void) | undefined };
  const open = async () => {
    const storage = await openTestStorage({ dir, systemNow: () => clock.now });
    const stops: (() => Promise<void> | void)[] = [];
    const host = { dataDir: dir, storage, log: { info: write, warn: write }, onStop(fn: () => Promise<void> | void) { stops.push(fn); } } as unknown as CommandHost;
    const client = createSiteClient({
      now: () => clock.now / 1000, sleep: async () => {},
      fetch: async (url, init) => {
        site.urls.push(`${url} ${init.body ?? ''}`.trim());
        site.today = new Date(clock.now / 1000 + 8 * 3_600_000).toISOString().slice(0, 10);
        flags.onAsk?.(url);
        const body = answer(url, new URLSearchParams(init.body ?? ''));
        return { status: flags.status, text: async () => (body === 'html' ? '<html>' : JSON.stringify(body)) };
      },
    });
    let fire = () => {};
    const commands = dividendCommands(host, { client, systemNow: () => clock.now, setTimer: (fn) => { fire = fn; return 1; }, clearTimer: () => {}, isTradingDay: tradingDay, busy: async () => flags.busy, dailyAt: async () => flags.dailyAt });
    const status = async () => (await commands['dividend-status']!({}) as DividendStatus).tables;
    const settle = async () => { await new Promise((r) => setTimeout(r, 20)); for (let i = 0; i < 2000 && (await status()).running; i++) await new Promise((r) => setTimeout(r, 5)); return status(); };
    const facts = (ids: string[], from = '') => { const db = new DatabaseSync(join(dir, 'market.sqlite'), { readOnly: true }); try { return readShareFacts(db, ids, from, tradingDay); } finally { db.close(); } };
    const stop = async () => { for (const s of stops) await s(); };
    return { storage, commands, status, settle, stop, fire: () => { fire(); }, facts, events: async (...ids: string[]) => facts(ids).events };
  };
  const s = await open();
  /** 時間到了自己看一次；回這次問了哪幾個網址。 */
  const tick = async (at?: number) => { if (at !== undefined) clock.now = at; const before = site.urls.length; s.fire(); await s.settle(); return site.urls.slice(before).filter((u) => !u.includes('t187ap04')); };
  const sql = (text: string, ...values: string[]) => { const db = new DatabaseSync(join(dir, 'market.sqlite'), { readOnly: true }); try { return db.prepare(text).all(...values).map((r) => ({ ...r })) as Record<string, any>[]; } finally { db.close(); } };
  return { dir, site, clock, log, flags, open, tick, sql, ...s };
}
const at = (day: string, h = 19, m = 0) => localToMicros('TWSE', day, h, m);
const tradingDay = (day: string) => ![0, 6].includes(new Date(day).getUTCDay());
const A = 'TWSE:0000';
const B = 'TPEX:000001';

test('第一次打開：兩個市場補到最早、明細都問到、指數一天不缺；再看一次不重抓', async (t) => {
  const s = await setup(t);
  s.site.twse = [{ code: '0000', day: '2004-07-01', cash: '1.5' }, { code: '0000', day: '2026-02-10', cash: '1.500125', stock: '20' }, { code: '000003', day: '2015-08-03', stock: '100' }, { code: '000004', day: '2020-01-06', rights: '5000000', price: '12.50', per: '88.5' }];
  s.site.tpex = [{ code: '000001', day: '2008-07-01', cash: '0.25000000', stock: '150.00000000' }];
  s.site.twseReduction = [{ code: '000005', day: '2013-04-02', per1000: '800.00000000', refund: '2.00000000' }, { code: '000006', day: '2014-04-02', per1000: '600' }];
  s.site.tpexReduction = [{ code: '000007', day: '2016-04-01', per1000: '512.50000000', refund: '4.25' }];
  s.site.split = [{ code: '000008', day: '2025-06-18', prev: '200.02', ref: '50.01' }, { code: '000009', day: '2025-06-18', prev: '50.00', ref: '40.00' }];
  s.site.index.from = '2003-01-02';
  s.site.etf = [{ code: '000002', day: '2026-02-10', pay: '2026-03-10', cash: '0.1' }];
  await s.tick();
  const status = await s.status();
  assert.deepEqual(status.tables.filter((x) => x.result !== 'ok' || x.complete === false).map((x) => x.id), []);
  assert.deepEqual([status.totalReturn.complete, status.totalReturn.missing, status.totalReturn.from, status.totalReturn.through], [true, [], '2003-01-01', '2026-03-03']);
  assert.deepEqual(await s.events(A), [{ instrument: A, day: '2004-07-01', status: 'official', cash: 1.5 }, { instrument: A, day: '2026-02-10', status: 'official', cash: 1.500125, stock: 0.02 }]);
  assert.deepEqual(await s.events(B), [{ instrument: B, day: '2008-07-01', status: 'official', cash: 0.25, stock: 0.15 }]);
  assert.deepEqual((await s.events('TWSE:000003', 'TWSE:000004', 'TWSE:000005', 'TWSE:000006', 'TPEX:000007', 'TWSE:000008', 'TWSE:000009')).map(({ instrument, day: _, ...rest }) => [instrument.slice(-1), rest]), [
    ['3', { status: 'official', stock: 0.1 }], ['4', { status: 'official', rightsIssue: true, rightsPrice: 12.5, rightsRatio: 0.0885 }], ['5', { status: 'official', ratio: 0.8, refund: 2 }], ['6', { status: 'official', ratio: 0.6 }],
    ['7', { status: 'official', ratio: 0.5125, refund: 4.25 }], ['8', { status: 'official', ratio: 4 }], ['9', { status: 'unclear', ratio: null }],
  ]);
  const index = await s.storage.readIndexDays(TOTAL_RETURN_INDEX, '');
  assert.deepEqual([index[0], new Set(index.map((d) => d.day)).size === index.length], [{ day: '2003-01-02', value: `${20000 + 20030102 % 9973}.5` }, true]);
  assert.deepEqual(await s.tick(s.clock.now + 11 * 60_000_000), []);
  assert.deepEqual(await s.tick(at('2026-03-04', 17, 59)), [], '18:00 以後才再抓');
  // 每一年都問過、沒有重複的一段。
  const asked = s.site.urls.filter((u) => u.includes('TWT49U?')).map((u) => new URL(u).searchParams).map((q) => [iso(q.get('startDate')!), iso(q.get('endDate')!)] as const).sort(([a], [b]) => (a < b ? -1 : 1));
  assert.equal(asked[0]![0], '2003-05-05');
  for (const [i, [from]] of asked.entries()) if (i) assert.equal(from, addDays(asked[i - 1]![1], 1));
});

test('除息以前改金額、改期、取消；除息那天改用官方結果；舊的都查得到（AC-T-1）', async (t) => {
  const s = await setup(t);
  s.site.forecast.twse = [{ code: '0000', day: '2026-03-20', cash: '?' }, { code: '000002', day: '2026-03-18', cash: '2' }];
  s.site.forecast.tpex = [{ code: '000001', day: '2026-03-16', cash: '1', stock: '50' }];
  await s.tick();
  // 白天抓的，當天還不算看過。
  assert.equal((await s.status()).tables.find((x) => x.id === 'twse.dividend')!.through, '2026-03-03');
  assert.deepEqual(await s.events(A, B), [{ instrument: A, day: '2026-03-20', status: 'forecast', cash: null }, { instrument: B, day: '2026-03-16', status: 'forecast', cash: 1, stock: 0.05 }]);
  // 金額公告了、改過一次；000001 改期；000002 取消。
  s.site.forecast.twse = [{ code: '0000', day: '2026-03-20', cash: '1.2' }];
  s.site.forecast.tpex = [{ code: '000001', day: '2026-03-23', cash: '1', stock: '50' }];
  await s.tick(at('2026-03-04'));
  s.site.forecast.twse = [{ code: '0000', day: '2026-03-20', cash: '1.25' }];
  await s.tick(at('2026-03-05'));
  assert.deepEqual(await s.events(A, B, 'TWSE:000002'), [{ instrument: A, day: '2026-03-20', status: 'forecast', cash: 1.25 }, { instrument: B, day: '2026-03-23', status: 'forecast', cash: 1, stock: 0.05 }]);
  assert.deepEqual(s.sql("SELECT day, seq, body FROM share_rev WHERE code IN ('0000', '000001') ORDER BY code, day, seq").map((r) => [r.day.slice(8), r.seq, r.body]), [
    ['20', 1, '{"cash":null}'], ['20', 2, '{"cash":"1.2"}'], ['20', 3, '{"cash":"1.25"}'], ['16', 1, '{"cash":"1","stock":"0.05"}'], ['16', 2, ''], ['23', 1, '{"cash":"1","stock":"0.05"}'],
  ]);
  // 除息那天的早上：預告表已經沒有它、結果還沒公布，仍然看預告。
  s.site.forecast.twse = [];
  await s.tick(at('2026-03-20', 7));
  assert.equal((await s.events(A))[0]!.status, 'forecast');
  // 除息了：官方結果和預告不一樣，看官方的。
  s.site.twse = [{ code: '0000', day: '2026-03-20', cash: '1.24875' }];
  await s.tick(at('2026-03-20'));
  assert.deepEqual(await s.events(A), [{ instrument: A, day: '2026-03-20', status: 'official', cash: 1.24875 }]);
  // 結果更正：一樣加一筆；內容一樣的不多存。
  s.site.twse[0]!.cash = '1.3';
  await s.tick(at('2026-03-21'));
  await s.tick(at('2026-03-22'));
  assert.deepEqual([(await s.events(A))[0]!.cash, s.sql("SELECT count(*) AS n FROM share_rev WHERE code = '0000' AND source = 'twse.dividend'")[0]!.n], [1.3, 2]);
  // 上櫃那一檔的除息日過了、官方結果沒有它：不是當成沒配，是待確認。
  assert.equal((await s.events(B)).length, 1);
  await s.tick(at('2026-03-23'));
  assert.deepEqual([await s.events(B), s.sql("SELECT count(*) AS n FROM share_rev WHERE code = '000001' AND day = '2026-03-23'")[0]!.n], [[{ instrument: B, day: '2026-03-23', status: 'unclear', cash: null, stock: null }], 1]);
  // 那天休市的：順延了，不留在原來那天。
  s.site.forecast.tpex = [{ code: '000001', day: '2026-03-28', cash: '1' }];
  await s.tick(at('2026-03-27'));
  s.site.forecast.tpex = [];
  await s.tick(at('2026-03-30'));
  assert.deepEqual((await s.events(B)).map((e) => e.day), ['2026-03-23']);
});

test('一年配 12 次的每一次都在；發放日從公告讀，延後過的看最後一則；ETF 的從分配收益表', async (t) => {
  const s = await setup(t, '2026-12-28');
  const days = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}-15`);
  s.site.tpex = days.map((day) => ({ code: '000001', day, cash: '0.05' }));
  s.site.twse = [{ code: '00005X', day: '2026-07-20', cash: '0.5' }];
  s.site.etf = [{ code: '00005X', day: '2026-07-20', pay: '2026-08-12', cash: '0.5' }];
  const notice = (day: string, pay: string) => ({ venue: 'TPEX', code: '000001', day, time: '150000', subject: '公告除息基準日', clause: '第14款', text: `4.除權（息）交易日:115/09/15\n12.普通股現金股利發放日期:${pay}` });
  await s.storage.saveNotices('TPEX', [notice('2026-08-20', '115/10/08'), notice('2026-10-07', '115/10/12')], ['2026-08-20', '2026-10-07']);
  await s.tick();
  const events = await s.events(B);
  assert.deepEqual(events.map((e) => [e.day, e.cash]), days.map((day) => [day, 0.05]));
  assert.deepEqual(events.filter((e) => e.payDay).map((e) => [e.day, e.payDay]), [['2026-09-15', '2026-10-12']]);
  assert.equal((await s.events('TWSE:00005X'))[0]!.payDay, '2026-08-12');
  // 發放日改了，只有發放日變。
  s.site.etf[0]!.pay = '2026-08-13';
  await s.tick(at('2026-12-29'));
  assert.deepEqual(await s.events('TWSE:00005X'), [{ instrument: 'TWSE:00005X', day: '2026-07-20', status: 'official', cash: 0.5, payDay: '2026-08-13' }]);
});

test('停機 10 天、跨過月底再打開：自己補齊，指數一天不缺（AC-T-2、AC-T-3b）', async (t) => {
  const s = await setup(t, '2026-03-25');
  await s.tick();
  s.site.twse = [{ code: '0000', day: '2026-03-27', cash: '1' }, { code: '0000', day: '2026-04-02', cash: '2' }];
  s.clock.now = at('2026-04-04');
  await s.tick();
  assert.deepEqual((await s.events(A)).map((e) => [e.day, e.cash]), [['2026-03-27', 1], ['2026-04-02', 2]]);
  assert.deepEqual([(await s.status()).totalReturn.missing, (await s.storage.readIndexDays(TOTAL_RETURN_INDEX, '2026-03-26')).length], [[], 7]);
  s.site.index.skip = ['2026-04-07'];
  await s.tick(at('2026-04-08'));
  assert.deepEqual((await s.status()).totalReturn.missing, ['2026-04-07'], '少一天看得出來，不補成 0');
  s.site.index.skip = [];
  await s.tick(at('2026-04-09'));
  assert.deepEqual((await s.status()).totalReturn.missing, []);
  await s.tick(at('2026-07-08'));
  assert.deepEqual((await s.status()).totalReturn.missing, [], '跨過好幾個月');
  // 停了兩年：中間那一段也補得回來。
  s.site.twse.push({ code: '0000', day: '2026-09-01', cash: '3' });
  await s.tick(at('2028-04-10'));
  assert.deepEqual([(await s.events(A)).at(-1)!.cash, (await s.status()).tables.find((x) => x.id === 'twse.dividend')!.complete], [3, true]);
});

test('欄位少一個、回錯誤頁、忽然少了一半以上：整批不收，原本的不變，狀態寫哪一張表；別的表照做（AC-T-2）', async (t) => {
  const s = await setup(t);
  s.site.twse = ['000010', '000011', '000012', '000013'].map((code) => ({ code, day: '2026-02-10', cash: '1' }));
  s.site.tpex = [{ code: '000001', day: '2026-02-10', cash: '1' }];
  await s.tick();
  const rows = () => s.sql('SELECT count(*) AS n FROM share_rev')[0]!.n as number;
  const before = rows();
  const result = async (id: string) => (await s.status()).tables.find((x) => x.id === id)!.result;
  s.site.override.set('TWT49U?', { stat: 'OK', fields: ['資料日期', '股票代號', '股票名稱', '權值+息值'], data: [['115年02月10日', '000010', '甲', '9']] });
  await s.tick(at('2026-03-04'));
  assert.deepEqual([await result('twse.dividend'), await result('tpex.dividend'), await result('twse.reduction'), rows()], ['format', 'ok', 'ok', before]);
  s.site.override.set('TWT49U?', 'html');
  assert.deepEqual((await s.tick(at('2026-03-05'))).filter((u) => /TWTAUU|TWTB8U|etfDiv/.test(u)), [], '被擋就不再問同一個網站');
  assert.deepEqual([await result('twse.dividend'), await result('tpex.dividend'), rows()], ['blocked', 'ok', before]);
  s.site.override.clear();
  const all = s.site.twse;
  s.site.twse = all.slice(0, 1);
  await s.tick(at('2026-03-06'));
  assert.deepEqual([await result('twse.dividend'), rows()], ['shrunk', before]);
  s.site.twse = all.slice(1);
  await s.tick(at('2026-03-07'));
  assert.deepEqual([await result('twse.dividend'), await s.events('TWSE:000010'), (await s.events('TWSE:000011')).length], ['ok', [], 1], '少一筆是更正');
  s.flags.status = 500;
  await s.tick(at('2026-03-08'));
  assert.equal(await result('twse.dividend'), 'network');
  s.flags.status = 200;
  assert.deepEqual(await s.tick(at('2026-03-08', 19, 9)), []);
  assert.ok((await s.tick(at('2026-03-08', 19, 10))).some((u) => u.includes('TWT49U?')), '連不上的 10 分鐘後再試');
  s.site.override.set('etfDiv', { status: 'ok', fields: [], data: [] });
  await s.tick(at('2026-03-09'));
  assert.equal(await result('twse.etfPayout'), 'empty');
});

test('明細：沒有答案的標待確認、一週後再問；表上的合計改了馬上重問；一筆看不懂不擋別的，連著三筆就停', async (t) => {
  const s = await setup(t);
  s.site.twse = [{ code: '0000', day: '2026-02-10', cash: '1', stock: '50' }];
  s.site.override.set('TWT49UDetail', { stat: '無相關資料' });
  await s.tick();
  const asked = (urls: string[]) => urls.filter((u) => u.includes('Detail')).length;
  assert.deepEqual([(await s.events(A))[0], (await s.status()).tables.find((x) => x.id === 'twse.dividend')!.details], [{ instrument: A, day: '2026-02-10', status: 'unclear', cash: null, stock: null }, 1]);
  assert.equal(asked(await s.tick(at('2026-03-05'))), 0);
  s.site.override.clear();
  assert.equal(asked(await s.tick(at('2026-03-11'))), 1);
  assert.deepEqual([(await s.events(A))[0]!.stock, (await s.status()).tables.find((x) => x.id === 'twse.dividend')!.details], [0.05, 0]);
  assert.equal(asked(await s.tick(at('2026-03-20'))), 0);
  s.site.twse[0]!.cash = '2';
  assert.equal(asked(await s.tick(at('2026-03-21'))), 1);
  assert.equal((await s.events(A))[0]!.cash, 2);

  s.site.twse = ['000021', '000022', '000023', '000024', '000025', '000026'].map((code) => ({ code, day: '2026-03-23', stock: '10' })).concat(s.site.twse as never);
  for (const code of ['000021', '000022', '000024', '000025']) s.site.override.set(`TWT49UDetail?STK_NO=${code}`, { stat: 'OK', fields: ['別的'], data: [['x']] });
  await s.tick(at('2026-03-24'));
  assert.deepEqual((await s.events('TWSE:000021', 'TWSE:000023', 'TWSE:000026')).map((e) => e.stock), [null, 0.01, 0.01]);
  s.site.twse = ['000031', '000032', '000033', '000034'].map((code) => ({ code, day: '2026-03-25', stock: '10' })).concat(s.site.twse as never);
  s.site.override.set('TWT49UDetail', { stat: 'OK', fields: ['別的'], data: [['x']] });
  assert.equal(asked(await s.tick(at('2026-03-26'))), 3);
});

test('以前存的現金增資沒有認購價：只重問那幾筆、只補那兩格，讀不懂的一週後再問，問過就不再問，也不算「明細問過了」', async (t) => {
  const s = await setup(t);
  const C = 'TWSE:000002';
  const N = 'TPEX:000004';
  s.site.twse = [{ code: '0000', day: '2020-02-10', rights: '100', cash: '1', price: '20', per: '50' }, { code: '000002', day: '2026-02-11', rights: '100', stock: '20', price: '30', per: '60' }, { code: '000003', day: '2026-02-12', stock: '20' }];
  s.site.tpex = [{ code: '000001', day: '2014-05-05', rights: '100', stock: '20', price: '22.00', per: '411.5' }, { code: '000004', day: '2012-02-02', rights: '100', price: '9', per: '10' }, { code: '000005', day: '2014-03-03', cash: '1' }, { code: '000006', day: '2013-01-07', rights: '9' }];
  await s.tick();
  const row = async (id: string) => (await s.status()).tables.find((x) => x.id === id)!;
  assert.deepEqual([(await row('twse.dividend')).rights, (await row('tpex.dividend')).rights, (await row('twse.reduction')).rights], [{ rows: 2, priced: 2, left: 0 }, { rows: 3, priced: 2, left: 0 }, undefined]);
  const all = () => s.events(A, C, 'TWSE:000003', B, N, 'TPEX:000005', 'TPEX:000006');
  const after = await all();
  assert.deepEqual(after.map((e) => [e.rightsPrice, e.rightsRatio]), [[20, 0.05], [30, 0.06], [undefined, undefined], [22, 0.4115], [9, 0.01], [undefined, undefined], [null, null]]);

  // 換成以前的版本存的樣子。
  const old = (source: string, venue: string, code: string, day: string, body: object) => s.storage.saveShares(source, venue, [{ code, day, body }], undefined);
  await old('twse.dividend.detail', 'TWSE', '0000', '2020-02-10', { cash: '1', rights: true });
  await old('twse.dividend.detail', 'TWSE', '000002', '2026-02-11', { stock: '0.02', rights: true });
  await old('tpex.dividend', 'TPEX', '000001', '2014-05-05', { stock: '0.02', rights: true });
  await old('tpex.dividend', 'TPEX', '000004', '2012-02-02', { rights: true });
  await old('tpex.dividend', 'TPEX', '000006', '2013-01-07', { rights: true });
  const before = await all();
  // 多的只有那兩格，別的數字與狀態都一樣。
  assert.deepEqual(before, after.map((e) => (e.rightsIssue ? { ...e, rightsPrice: null, rightsRatio: null } : e)));
  assert.deepEqual([(await row('twse.dividend')).rights, (await row('tpex.dividend')).rights], [{ rows: 2, priced: 0, left: 2 }, { rows: 3, priced: 0, left: 3 }]);

  // 一筆讀不懂：原本的留著，下一筆照問。
  s.site.override.set('TWT49UDetail?STK_NO=000002', { stat: 'OK', fields: ['別的'], data: [['x']] });
  // 官方後來改了別的數字（有現金增資的、同一年沒有的）：90 天以前的平常不重讀，這裡也只補兩格。
  delete s.site.twse[0]!.cash;
  s.site.tpex[0]!.stock = '99';
  s.site.tpex[2]!.cash = '7';
  s.site.tpex.push({ code: '000007', day: '2014-02-03', cash: '1' });
  s.site.tpex.unshift({ code: '000008', day: '2014-05-05', cash: '1' });
  const urls = await s.tick(at('2026-03-10'));
  assert.deepEqual(urls.filter((u) => u.includes('Detail')).map((u) => new URL(u).searchParams.get('STK_NO')), ['000002', '0000'], '沒有現金增資的不問');
  // 2014-05-05 往前一年問得到 2013-05-06，再來從 2013-01-07 往前一年問到 2012-01-09。
  assert.deepEqual(urls.filter((u) => u.includes('exDailyQ')).map((u) => new URLSearchParams(u.split(' ')[1])).map((q) => [q.get('startDate'), q.get('endDate')]).slice(1), [['2013/05/06', '2014/05/05'], ['2012/01/09', '2013/01/07']]);
  const allButC = after.map((e) => (e.instrument === C ? { ...e, rightsPrice: null, rightsRatio: null } : e));
  assert.deepEqual(await all(), allButC);
  assert.deepEqual(await s.events('TPEX:000007'), []);
  assert.deepEqual([(await row('twse.dividend')).rights, (await row('tpex.dividend')).rights], [{ rows: 2, priced: 1, left: 1 }, { rows: 3, priced: 2, left: 0 }]);
  // 重問的另外記：交易分析不會因此重算。
  const { 'twse.dividend.rights': asked, 'tpex.dividend.rights': askedToo, ...others } = JSON.parse((await s.storage.getMarketMeta(SHARES_META))!) as Record<string, { lastOkAt?: number }>;
  assert.ok(asked!.lastOkAt && askedToo!.lastOkAt);
  assert.equal(sharesKey(JSON.stringify({ ...others, 'twse.dividend.rights': asked })), sharesKey(JSON.stringify(others)));

  // 一週後再問，這次沒有答案：一樣不動原本的。
  s.site.override.set('TWT49UDetail?STK_NO=000002', { stat: '無相關資料' });
  const count = (urls: string[], part: string) => urls.filter((u) => u.includes(part)).length;
  assert.equal(count(await s.tick(at('2026-03-16')), 'Detail'), 0);
  assert.equal(count(await s.tick(at('2026-03-17')), 'Detail'), 1);
  assert.deepEqual(await all(), allButC);
  // 再一週：還沒有答案的再問，問過的（官方沒寫的也算）不再問。
  s.site.override.clear();
  const again = await s.tick(at('2026-03-24'));
  assert.deepEqual([count(again, 'Detail'), count(again, 'exDailyQ')], [1, 1]);
  assert.deepEqual(await all(), after);
  const last = await s.tick(at('2026-03-31'));
  assert.deepEqual([count(last, 'Detail'), count(last, 'exDailyQ')], [0, 1]);
});

test('重問認購價：連著讀不懂就停、一週後從下一筆接著問；明細還沒問完、被擋過的先不問；表上改過的等整份明細重問', async (t) => {
  const s = await setup(t);
  const codes = ['000021', '000022', '000023', '000024', '000025'];
  s.site.twse = codes.map((code, i) => ({ code, day: `2026-02-0${6 - i}`, rights: '100', price: '20', per: '50' }));
  await s.tick();
  const forget = async (code: string, i: number) => { await s.storage.saveShares('twse.dividend.detail', 'TWSE', [{ code, day: `2026-02-0${6 - i}`, body: { rights: true } }], undefined); };
  for (const [i, code] of codes.entries()) await forget(code, i);
  const asked = (urls: string[]) => urls.filter((u) => u.includes('Detail')).map((u) => new URL(u).searchParams.get('STK_NO'));
  const prices = async () => (await s.events(...codes.map((c) => `TWSE:${c}`))).map((e) => e.rightsPrice);
  for (const code of codes.slice(0, 3)) s.site.override.set(`TWT49UDetail?STK_NO=${code}`, { stat: 'OK', fields: ['別的'], data: [['x']] });
  assert.deepEqual(asked(await s.tick(at('2026-03-10'))), codes.slice(0, 3));
  assert.deepEqual(asked(await s.tick(at('2026-03-10', 21))), []);
  s.site.override.set('TWT49UDetail?STK_NO=000025', { stat: '無相關資料' });
  assert.deepEqual(asked(await s.tick(at('2026-03-17'))), codes.slice(3));
  assert.deepEqual(await prices(), [null, null, null, 20, null]);
  // 問到最舊的了，下一次從頭。
  s.site.override.clear();
  assert.deepEqual(asked(await s.tick(at('2026-03-24'))), [...codes.slice(0, 3), '000025']);
  assert.deepEqual(await prices(), [20, 20, 20, 20, 20]);

  // 明細被擋過、還在等：不從這裡再去問同一個網站。
  await forget('000021', 0);
  s.site.twse.push({ code: '000026', day: '2026-03-31', stock: '10' });
  s.site.override.set('TWT49UDetail?STK_NO=000026', 'html');
  await s.tick(at('2026-03-31'));
  assert.deepEqual(asked(await s.tick(at('2026-03-31', 19, 11))), []);
  s.site.override.clear();
  assert.deepEqual(asked(await s.tick(at('2026-03-31', 20, 30))), ['000026', '000021']);

  // 停在最舊的那一筆，後面沒有了：下一次也從頭。
  for (const i of [2, 3, 4]) await forget(codes[i]!, i);
  s.site.override.set('TWT49UDetail', { stat: 'OK', fields: ['別的'], data: [['x']] });
  assert.deepEqual(asked(await s.tick(at('2026-04-08'))), codes.slice(2));
  s.site.override.clear();
  assert.deepEqual(asked(await s.tick(at('2026-04-15'))), codes.slice(2));

  // 沒有答案的後面遇到被擋：再來的時候從那一筆接著問，不從頭。
  for (const i of [0, 1, 2]) await forget(codes[i]!, i);
  s.site.override.set('TWT49UDetail?STK_NO=000021', { stat: '無相關資料' });
  s.site.override.set('TWT49UDetail?STK_NO=000022', 'html');
  assert.deepEqual(asked(await s.tick(at('2026-04-22'))), codes.slice(0, 2));
  s.site.override.delete('TWT49UDetail?STK_NO=000022');
  assert.deepEqual(asked(await s.tick(at('2026-04-22', 20, 30))), codes.slice(1, 3));

  // 找不到欄位：不寫成官方沒有，一週後再問。
  await forget('000021', 0);
  s.site.override.set('TWT49UDetail', { stat: 'ok', fields: ['股票代號', '現金股利', '無償配股', '現金增資'], data: [['000021', '0', '0', '5 股']] });
  assert.equal(asked(await s.tick(at('2026-04-30'))).length, 1);
  assert.equal((await s.status()).tables.find((x) => x.id === 'twse.dividend')!.rights!.left, 1);
  // 表上改過、整份明細還沒重問的：舊的那份不能因為補了兩格又算數。
  await s.storage.saveShares('twse.dividend', 'TWSE', [{ code: '000021', day: '2026-02-06', body: { stock: null, total: '9', detail: '000021,20260206' } }], undefined);
  assert.deepEqual(await s.storage.pendingShareRights('twse.dividend.detail'), []);
});

test('同一檔同一天列兩次、只有認購價不一樣：別的數字照舊，價格當成拿不到', async (t) => {
  const s = await setup(t);
  s.site.tpex = [{ code: '000001', day: '2026-02-10', cash: '1', rights: '9', price: '20', per: '50' }, { code: '000001', day: '2026-02-10', cash: '1', rights: '9', price: '21', per: '50' }];
  await s.tick();
  const expected = [{ instrument: B, day: '2026-02-10', status: 'official', cash: 1, rightsIssue: true, rightsPrice: null, rightsRatio: 0.05 }];
  assert.deepEqual(await s.events(B), expected);
  // 以前存的，重問補出來的要一樣。
  s.site.tpex = [{ code: '000001', day: '2025-02-10', cash: '1' }, ...s.site.tpex.map((p) => ({ ...p, day: '2025-02-10' }))];
  await s.storage.saveShares('tpex.dividend', 'TPEX', [{ code: '000001', day: '2025-02-10', body: { cash: '1', rights: true } }], undefined);
  await s.tick(at('2026-03-10'));
  assert.deepEqual((await s.events(B)).filter((e) => e.day < '2026'), expected.map((e) => ({ ...e, day: '2025-02-10' })));
  // 別的數字也不一樣的：都當成拿不到，還是有現金增資。
  await s.storage.saveShares('tpex.dividend', 'TPEX', [{ code: '000002', day: '2025-02-10', body: { cash: '1', stock: '0.1', rights: true, total: '5' } }, { code: '000002', day: '2025-02-10', body: { cash: '2', stock: '0.1' } }], undefined);
  assert.deepEqual(s.sql("SELECT body FROM share_rev WHERE code = '000002'"), [{ body: '{"cash":null,"rights":true,"stock":null}' }]);
});

test('時鐘走快過再改回來：新的除權照樣問得到明細', async (t) => {
  const s = await setup(t);
  await s.tick();
  await s.tick(at('2026-06-03'));
  await s.tick(at('2026-03-05'));
  s.site.twse = [{ code: '0000', day: '2026-03-06', stock: '10' }];
  await s.tick(at('2026-03-06'));
  assert.equal((await s.events(A))[0]!.stock, 0.01);
});

test('明細的先後：除權與減資先問近三年的，再問更早的；近的還沒全部問完不算「明細問過了」', async (t) => {
  const s = await setup(t);
  s.site.twse = [{ code: '000011', day: '2026-02-10', stock: '10' }, { code: '000012', day: '2015-02-10', stock: '10' }];
  s.site.twseReduction = [{ code: '000013', day: '2025-02-10', per1000: '800' }, { code: '000014', day: '2014-02-10', per1000: '800' }];
  let old: unknown;
  s.flags.onAsk = (url) => { if (url.includes('STK_NO=000012')) old = s.sql('SELECT value FROM meta WHERE key = ?', SHARES_META)[0]!.value; };
  const urls = await s.tick();
  assert.deepEqual(urls.filter((u) => u.includes('Detail')).map((u) => new URL(u).searchParams.get('STK_NO')), ['000011', '000013', '000012', '000014']);
  assert.equal((JSON.parse(String(old)) as Record<string, { lastOkAt?: number }>)['twse.dividend.detail']!.lastOkAt, undefined);
  assert.ok((JSON.parse((await s.storage.getMarketMeta(SHARES_META))!) as Record<string, { lastOkAt?: number }>)['twse.dividend.detail']!.lastOkAt);
});

test('存的地方：表上改了、明細還沒重問的不拿舊明細；重問的答案一樣也算問過；指數更正會蓋過去', async (t) => {
  const { storage, clock, events } = await setup(t);
  const list = (total: string) => storage.saveShares('twse.dividend', 'TWSE', [{ code: '0000', day: '2026-02-10', body: { stock: null, total, detail: '0000,20260210' } }, { code: '000001', day: '2026-02-11', body: { stock: null, total: '1', detail: '000001,20260211' } }], undefined);
  const detail = (code: string, day: string) => storage.saveShares('twse.dividend.detail', 'TWSE', [{ code, day, body: { stock: '0.05' } }], undefined);
  const pending = async () => (await storage.pendingShareDetails('twse.dividend', 0)).map((x) => x.code);
  const stock = async () => (await events(A))[0]!.stock;
  await list('1');
  assert.deepEqual(await pending(), ['000001', '0000'], '新的在前');
  clock.now += 1;
  await detail('0000', '2026-02-10');
  await detail('000001', '2026-02-11');
  assert.deepEqual([await pending(), await stock()], [[], 0.05]);
  clock.now += 1;
  await list('2');
  assert.deepEqual([await pending(), await stock()], [['0000'], null]);
  clock.now += 1;
  await detail('0000', '2026-02-10');
  assert.deepEqual([await pending(), await stock()], [[], 0.05]);
  // 時鐘走快過、改回來：表上後來改的還是比較新。
  clock.now += 1e12;
  await list('3');
  await detail('0000', '2026-02-10');
  clock.now -= 1e12;
  await list('4');
  assert.deepEqual([await pending(), await stock()], [['0000'], null]);
  const day = (value: string) => storage.saveIndexDays('X', [{ day: '2026-02-10', value }]);
  assert.deepEqual([await day('1.5'), await day('1.5'), await day('1.6'), await storage.readIndexDays('X', '')], [1, 0, 1, [{ day: '2026-02-10', value: '1.6' }]]);
});

test('盤中、官方日 K 正在補的時候不做；做到一半遇到就停，之後從那裡接著做；重開也接得住', async (t) => {
  const s = await setup(t);
  assert.deepEqual(await s.tick(at('2026-03-03', 9, 0)), []);
  s.flags.busy = true;
  assert.deepEqual(await s.tick(at('2026-03-03', 19, 0)), []);
  s.flags.busy = false;
  s.flags.onAsk = () => { if (s.site.urls.filter((u) => u.includes('TWT49U?')).length === 3) s.flags.busy = true; };
  await s.tick(at('2026-03-03', 19, 10));
  const from = () => s.status().then((x) => x.tables.find((y) => y.id === 'twse.dividend')!.from);
  const half = await from();
  assert.ok(half! > '2003-05-05' && half! < '2026-01-01');
  s.flags.busy = false;
  s.flags.onAsk = undefined;
  await s.stop();
  await s.storage.close();
  const next = await s.open();
  t.after(() => next.stop());
  const before = s.site.urls.length;
  s.clock.now += 11 * 60_000_000;
  next.fire();
  await next.settle();
  const again = s.site.urls.slice(before).filter((u) => u.includes('TWT49U?')).map((u) => iso(new URL(u).searchParams.get('endDate')!));
  assert.deepEqual([again[0], (await next.status()).tables.find((y) => y.id === 'twse.dividend')!.from], [addDays(half!, -1), '2003-05-05'], '最近的不重抓，從停下來的那一年接著');
});

test('事件表寫那天除息、減資，股利表卻沒有：標待確認，不當成 0（AC-T-3d）；上櫃轉上市的看代號', async (t) => {
  const s = await setup(t);
  const action = (instrument: string, tradingDay: string, kind?: CorporateAction['kind']): CorporateAction => ({ type: 'corporateAction', v: 0, instrument: instrument as InstrumentId, source: 'exchange', ts: 1, tradingDay, prevClose: 5000, referencePrice: 4900, ...(kind ? { kind } : {}) });
  s.site.twse = [{ code: '0000', day: '2026-02-10', cash: '1' }];
  s.site.tpex = [{ code: '0000', day: '2019-02-11', cash: '0.5' }];
  s.site.split = [{ code: '000008', day: '2025-06-18', prev: '200.02', ref: '50.01' }];
  await s.storage.importCorporateActions([action(A, '2026-02-10', 'dividend'), action(A, '2026-02-12', 'dividend'), action(A, '2026-02-20', 'capitalReduction'), action('TWSE:000008', '2025-06-18')]);
  await s.tick();
  // 同一天除息又減資，只有一邊對得到；兩個市場的表寫的不一樣；沒寫種類的事件，有任何一筆就算對到。
  s.site.twse.push({ code: '000005', day: '2026-02-10', cash: '1' }, { code: '000006', day: '2026-02-10', cash: '1' }, { code: '000007', day: '2026-02-10', cash: '1' });
  s.site.twseReduction = [{ code: '000004', day: '2026-02-10', per1000: '800' }];
  s.site.tpex.push({ code: '000006', day: '2026-02-10', cash: '2' });
  await s.storage.importCorporateActions([action('TWSE:000004', '2026-02-10', 'dividend'), action('TWSE:000005', '2026-02-10', 'capitalReduction'), action('TWSE:000007', '2026-02-10')]);
  await s.tick(at('2026-03-04'));
  assert.deepEqual((await s.events('TWSE:000004', 'TWSE:000005', 'TWSE:000006', 'TWSE:000007')).map(({ instrument: _, day: __, ...e }) => e), [
    { status: 'unclear', ratio: 0.8, cash: null, stock: null }, { status: 'unclear', cash: 1, ratio: null }, { status: 'unclear', cash: null }, { status: 'official', cash: 1 },
  ]);
  assert.deepEqual((await s.events(A, 'TWSE:000008')).map(({ instrument: _, ...e }) => e), [
    { day: '2019-02-11', status: 'official', cash: 0.5 }, { day: '2026-02-10', status: 'official', cash: 1 }, { day: '2026-02-12', status: 'unclear', cash: null, stock: null },
    { day: '2026-02-20', status: 'unclear', ratio: null }, { day: '2025-06-18', status: 'official', ratio: 4 },
  ]);
});

test('減資同時除息：官方結果沒寫那筆現金，用參考價驗算得出來；預告寫過、補得上的就用它；明細的退還看不懂的不當成 0', async (t) => {
  const s = await setup(t);
  const day = '2026-03-09';
  s.site.forecast.twse = [{ code: '000002', day, cash: '1' }, { code: '000003', day, cash: '3' }, { code: '000008', day, cash: '1', stock: '50' }];
  await s.tick(at('2026-03-06'));
  s.site.forecast.twse = [];
  s.site.twse = [{ code: '000008', day, cash: '1' }];
  s.site.twseReduction = [
    { code: '000001', day, per1000: '800', refund: '2', cash: '1' }, { code: '000002', day, per1000: '800', refund: '2', cash: '1' }, { code: '000003', day, per1000: '800', refund: '2', cash: '1' },
    { code: '000004', day, per1000: '800', refund: '2', refundText: '--' }, { code: '000005', day, per1000: '731.5', refund: '2' }, { code: '000009', day, per1000: '800', refund: '2', cash: '0.05' }];
  // 同一天還有現金增資：本來就算不出來，已經知道的留著。
  s.site.twse.push({ code: '000010', day, rights: '1000' });
  s.site.twseReduction.push({ code: '000010', day, per1000: '800', refund: '2', cash: '1' });
  s.site.tpexReduction = [{ code: '000006', day, per1000: '600', cash: '0.5' }, { code: '000007', day, per1000: '600' }];
  await s.tick(at(day));
  assert.deepEqual(await s.events('TWSE:000008'), [{ instrument: 'TWSE:000008', day, status: 'official', cash: 1 }], '官方結果說沒配股，就是沒有');
  // 櫃買的變更面額也有兩個價格，一樣驗算。
  await s.storage.saveShares('tpex.parValue', 'TPEX', [{ code: '000011', day, body: { ratio: '10', prev: '50', ref: '4.9' } }, { code: '000012', day, body: { ratio: '10', prev: '50', ref: '5' } }]);
  assert.deepEqual((await s.events('TPEX:000011', 'TPEX:000012')).map((e) => e.status), ['unclear', 'official']);
  const rest = { ratio: 0.8 };
  assert.deepEqual((await s.events(...[1, 2, 3, 4, 9, 5, 10].map((n) => `TWSE:0000${String(n).padStart(2, '0')}`), 'TPEX:000006', 'TPEX:000007')).map(({ instrument: _, day: __, ...e }) => e), [
    { status: 'unclear', ...rest, cash: null, refund: null }, { status: 'official', ...rest, cash: 1, refund: 2 }, { status: 'unclear', ...rest, cash: null, refund: null },
    { status: 'unclear', ...rest, refund: null }, { status: 'unclear', ...rest, cash: null, refund: null }, { status: 'official', ratio: 0.7315, refund: 2 }, { status: 'official', ...rest, refund: 2, rightsIssue: true, rightsPrice: null, rightsRatio: null }, { status: 'unclear', ratio: 0.6, cash: null, refund: null }, { status: 'official', ratio: 0.6 },
  ]);
});

test('明細沒寫現金、表上卻是「權息」：現金是拿不到，不是沒有', async (t) => {
  const s = await setup(t);
  s.site.twse = [{ code: '0000', day: '2026-02-10', cash: '1', stock: '50' }, { code: '000001', day: '2026-02-11', rights: '1000' }];
  s.site.override.set('TWT49UDetail?STK_NO=0000&', { stat: 'OK', fields: ['股票代號', '(每股配發現金股利)除息', '每千股無償配股', '現金增資', '每千股認購'], data: [['0000', '--', '50 股', '0 股', '0 股']] });
  await s.tick();
  assert.deepEqual((await s.events(A, 'TWSE:000001')).map(({ instrument: _, day: __, ...e }) => e), [{ status: 'unclear', cash: null, stock: 0.05 }, { status: 'official', rightsIssue: true, rightsPrice: null, rightsRatio: null }]);
});

test('除息那天早上，伺服器自己從參考價看出有事：仍然看預告；沒有預告的才待確認', async (t) => {
  const s = await setup(t);
  s.site.forecast.twse = [{ code: '0000', day: '2026-03-04', cash: '1.25' }, { code: '000002', day: '2026-03-04', cash: '1' }];
  await s.tick();
  const seen = (instrument: string): CorporateAction => ({ type: 'corporateAction', v: 0, instrument: instrument as InstrumentId, source: 'core', ts: 1, tradingDay: '2026-03-04', prevClose: 5000, referencePrice: 4900 });
  await s.storage.saveCorporateActions([seen(A), seen('TWSE:000001')]);
  // 交易所說是減資的，不是預告那一件。
  await s.storage.importCorporateActions([{ ...seen('TWSE:000002'), source: 'exchange', kind: 'capitalReduction' }]);
  assert.deepEqual((await s.events('TWSE:000002')).map((e) => [e.status, e.ratio]), [['unclear', null]]);
  assert.deepEqual((await s.events(A, 'TWSE:000001')).map(({ instrument: _, ...e }) => e), [{ day: '2026-03-04', status: 'forecast', cash: 1.25 }, { day: '2026-03-04', status: 'unclear', ratio: null }]);
});

test('往回補時有一年讀不懂：先補更早的，那一段看得出還沒抓到，一週後再試；最近的不因此重抓', async (t) => {
  const s = await setup(t);
  s.site.twse = [{ code: '0000', day: '2010-07-01', cash: '1' }, { code: '0000', day: '2024-07-01', cash: '2' }];
  const year = (u: string) => { const q = new URL(u.split(' ')[0]!).searchParams; return u.includes('TWT49U?') && iso(q.get('startDate')!) <= '2024-07-01' && iso(q.get('endDate')!) >= '2024-07-01'; };
  const bad = { stat: 'OK', fields: ['別的'], data: [['x']] };
  s.flags.onAsk = (url) => { if (year(url)) s.site.override.set('TWT49U?', bad); else s.site.override.delete('TWT49U?'); };
  await s.tick();
  const table = async () => (await s.status()).tables.find((x) => x.id === 'twse.dividend')!;
  const holes = () => s.facts([A]).unknown[A]!.filter((x) => x.table === 'twse.dividend').map((x) => [x.from, x.to]);
  assert.deepEqual([(await table()).from, (await table()).complete, (await s.events(A)).map((e) => e.day)], ['2003-05-05', false, ['2010-07-01']]);
  const [first, gap, last] = holes();
  assert.deepEqual([first, last, holes().length], [['0001-01-01', '2003-05-04'], ['2026-03-04', '9999-12-31'], 3]);
  assert.ok(gap![0]! <= '2024-07-01' && gap![1]! >= '2024-07-01');
  s.flags.onAsk = undefined;
  s.site.override.clear();
  assert.deepEqual((await s.tick(at('2026-03-04'))).filter((u) => year(u)), []);
  assert.equal((await s.tick(at('2026-03-10', 20))).filter((u) => year(u)).length, 1);
  assert.deepEqual([(await table()).complete, (await s.events(A)).map((e) => e.day), holes().length], [true, ['2010-07-01', '2024-07-01'], 2]);
});

test('整年一筆除權息都沒有：不當成真的沒有；一週後再試；官網本來就沒有的早年說得出來', async (t) => {
  const s = await setup(t);
  s.site.quiet = true;
  await s.tick();
  const table = async () => (await s.status()).tables.find((x) => x.id === 'tpex.dividend')!;
  assert.deepEqual([(await table()).complete, (await table()).past, (await table()).gaps!.length > 10], [false, 'empty', true]);
  s.site.quiet = false;
  await s.tick(at('2026-03-11'));
  assert.deepEqual([(await table()).complete, (await table()).gaps], [true, []]);
  const early = (id: string) => s.facts([id]).unknown[id]!.filter((x) => x.from === '0001-01-01').map((x) => `${x.table} ${x.to}`);
  assert.ok(early(B).includes('tpex.dividend 2007-12-16') && early(B).includes('tpex.reduction 2012-12-31'), early(B).join());
  assert.ok(!early(A).some((x) => x.startsWith('tpex')), '沒在上櫃掛牌過');
  s.site.tpex = [{ code: '0000', day: '2026-03-12', cash: '1' }];
  await s.tick(at('2026-03-12'));
  assert.ok(early(A).includes('tpex.dividend 2007-12-16'), '以前在上櫃掛牌過的，兩邊都要看');
  const C = 'TWSE:000003';
  assert.ok(!early(C).some((x) => x.startsWith('tpex')));
  await s.storage.importDailyBars([{ type: 'bar', v: 0, instrument: 'TPEX:000003' as InstrumentId, source: 'exchange', ts: 1, tradingDay: '2015-01-05', interval: '1d', start: at('2015-01-05', 9), open: 1, high: 1, low: 1, close: 1, volume: 1, final: true }]);
  assert.ok(early(C).includes('tpex.dividend 2007-12-16'), '有上櫃的日 K 也算');
});

test('往回補等當天的官方日 K 補完；它一直沒成功時等到半夜', async (t) => {
  const s = await setup(t);
  const count = async (when: number) => (await s.tick(when)).filter((u) => u.includes('TWT49U?')).length;
  s.flags.dailyAt = at('2026-03-02');
  assert.equal(await count(at('2026-03-03', 18)), 1);
  assert.equal(await count(at('2026-03-03', 23, 50)), 0);
  assert.ok(await count(at('2026-03-04', 0, 1)) > 10);
  const other = await setup(t);
  other.flags.dailyAt = at('2026-03-03', 18, 30);
  assert.ok((await other.tick(at('2026-03-03', 18, 40))).filter((u) => u.includes('TWT49U?')).length > 10);
});

test('往回補只在交易日 18:00 以後做；報酬指數排在明細前面，明細被擋也補得完；還沒抓過的說得出來', async (t) => {
  const s = await setup(t);
  assert.deepEqual(s.facts([A]).unknown[A]!.find((x) => x.table === 'tpex.dividend'), { table: 'tpex.dividend', from: '0001-01-01', to: '9999-12-31' });
  s.site.twse = [{ code: '0000', day: '2026-02-10', cash: '1', stock: '50' }];
  s.site.index.from = '2003-01-02';
  s.site.override.set('TWT49UDetail', 'html');
  assert.equal((await s.tick(at('2026-03-03', 14))).filter((u) => u.includes('TWT49U?')).length, 1);
  assert.equal((await s.status()).totalReturn.complete, false);
  await s.tick(at('2026-03-03', 19));
  assert.deepEqual([(await s.status()).totalReturn.complete, (await s.status()).totalReturn.result], [true, 'ok']);
  const { index } = s.facts([A], '2026-03-01');
  assert.deepEqual([index.through, index.days.map((d) => [d.day, typeof d.value])], ['2026-03-03', [['2026-03-02', 'number'], ['2026-03-03', 'number']]]);
});

test('報酬指數的 OpenAPI 隔天清晨才換：當晚改問網頁報表；兩邊都還沒有就每小時再問，不當成今天做完', async (t) => {
  const s = await setup(t);
  s.site.index.from = '2003-01-02';
  await s.tick();
  const index = async () => { const { result, through } = (await s.status()).totalReturn; return [result, through]; };
  const asked = (urls: string[]) => urls.filter((u) => u.includes('MFI94U')).map((u) => (u.includes('openapi') ? 'api' : 'web'));
  s.site.index.api = '2026-03-03';
  assert.deepEqual(asked(await s.tick(at('2026-03-04'))), ['api', 'web']);
  assert.deepEqual(await index(), ['ok', '2026-03-04']);

  Object.assign(s.site.index, { api: '2026-03-04', web: '2026-03-04' });
  assert.deepEqual(asked(await s.tick(at('2026-03-05'))), ['api', 'web']);
  assert.deepEqual(await index(), ['late', '2026-03-04']);
  assert.deepEqual(asked(await s.tick(at('2026-03-05', 19, 30))), []);
  assert.deepEqual(asked(await s.tick(at('2026-03-05', 20, 1))), ['api', 'web']);
  s.site.index.api = '2026-03-05';
  assert.deepEqual(asked(await s.tick(at('2026-03-06', 6))), ['api'], '清晨換了：OpenAPI 就有');
  assert.deepEqual(await index(), ['ok', '2026-03-05']);
  assert.deepEqual(asked(await s.tick(at('2026-03-06', 7, 30))), []);

  s.site.index.api = '2026-03-06';
  await s.tick(at('2026-03-06'));
  assert.deepEqual([asked(await s.tick(at('2026-03-07'))), await index()], [['api'], ['ok', '2026-03-06']], '休市的那天不等');

  // 跨月的第一個交易日：OpenAPI 還是上個月的，問這個月的網頁報表。
  Object.assign(s.site.index, { api: '2026-03-31', web: '2026-04-01' });
  await s.tick(at('2026-03-31'));
  await s.tick(at('2026-04-01'));
  assert.deepEqual([await index(), (await s.status()).totalReturn.missing], [['ok', '2026-04-01'], []]);
});

test('第一次打開時當天的指數還沒有：以前的照樣往回補', async (t) => {
  const s = await setup(t);
  Object.assign(s.site.index, { from: '2003-01-02', api: '2026-03-02', web: '2026-03-02' });
  await s.tick();
  const { result, through, complete, missing } = (await s.status()).totalReturn;
  assert.deepEqual([result, through, complete, missing], ['late', '2026-03-02', true, []]);
});

test('往回補到一半被擋：一個小時後才再試，最近的那一段不受影響', async (t) => {
  for (const path of ['TWT49U?', 'TAIEX/MFI94U']) {
    const s = await setup(t);
    s.site.index.from = '2003-01-02';
    const asked = () => s.site.urls.filter((u) => u.includes(path)).length;
    s.flags.onAsk = () => { if (asked() === 3) s.site.override.set(path, 'html'); };
    await s.tick();
    s.flags.onAsk = undefined;
    s.site.override.clear();
    assert.equal(asked(), 3, path);
    assert.deepEqual(await s.tick(at('2026-03-03', 19, 11)), [], path);
    const { tables, totalReturn } = await s.status();
    assert.deepEqual([tables.find((x) => x.id === 'twse.dividend')!.result, totalReturn.result], ['ok', 'ok']);
    assert.ok((await s.tick(at('2026-03-03', 20, 1))).filter((u) => u.includes(path)).length > 10, path);
  }
});

test('往回補的那一段比以前存的少太多：先跳過，一週後還是一樣就當成真的', async (t) => {
  const s = await setup(t);
  await s.storage.saveShares('twse.reduction', 'TWSE', [{ code: '000001', day: '2015-02-10', body: { ratio: '0.8' } }]);
  await s.tick();
  const state = async () => { const x = (await s.status()).tables.find((y) => y.id === 'twse.reduction')!; return [x.complete, x.gaps!.length, (await s.events('TWSE:000001')).length]; };
  assert.deepEqual(await state(), [false, 1, 1]);
  await s.tick(at('2026-03-11'));
  assert.deepEqual(await state(), [true, 0, 0]);
});

test('整份忽然是空的：先不收，隔兩天還是一樣才算數', async (t) => {
  const s = await setup(t);
  s.site.tpexReduction = [{ code: '000001', day: '2026-02-10', per1000: '800' }];
  s.site.forecast.tpex = [{ code: '000002', day: '2026-03-20', cash: '1' }];
  await s.tick();
  s.site.tpexReduction = [];
  s.site.forecast.tpex = [];
  const result = async () => [(await s.status()).tables.find((x) => x.id === 'tpex.reduction')!.result, (await s.events(B, 'TPEX:000002')).length];
  for (const [day, expected] of [['2026-03-04', ['shrunk', 2]], ['2026-03-05', ['shrunk', 2]], ['2026-03-06', ['ok', 0]]] as const) {
    await s.tick(at(day));
    assert.deepEqual(await result(), expected, day);
  }
  // 中間好過一次，就重新算。
  s.site.tpexReduction = [{ code: '000001', day: '2026-02-10', per1000: '800' }];
  await s.tick(at('2026-03-07'));
  s.site.tpexReduction = [];
  for (const day of ['2026-03-09', '2026-03-10']) {
    await s.tick(at(day));
    assert.deepEqual(await result(), ['shrunk', 1], day);
  }
});

test('時鐘走快過、改回來：不問反過來的區間，當天就恢復；關機時停在那裡', async (t) => {
  const s = await setup(t);
  s.site.twse = [{ code: '0000', day: '2026-03-02', cash: '1' }];
  await s.tick();
  await s.tick(at('2028-03-03'));
  const urls = await s.tick(at('2026-03-04'));
  const ranges = urls.filter((u) => u.includes('TWT49U?')).map((u) => new URL(u).searchParams).map((q) => [q.get('startDate')!, q.get('endDate')!]);
  assert.ok(ranges.length > 0 && ranges.every(([a, b]) => a! <= b!), JSON.stringify(ranges[0]));
  assert.equal((await s.status()).tables.find((x) => x.id === 'twse.dividend')!.through, '2026-03-04');

  const other = await setup(t);
  other.flags.onAsk = () => { if (other.site.urls.length === 12) void other.stop(); };
  await other.tick();
  assert.ok(other.site.urls.length <= 14, String(other.site.urls.length));
  assert.ok(!Object.values(JSON.parse((await other.storage.getMarketMeta('dividend.tables')) ?? '{}') as Record<string, { result: string }>).some((x) => x.result !== 'ok'), '關機不算失敗');
});

test('同一檔同一天寫了兩次、金額不一樣：當成拿不到', async (t) => {
  const s = await setup(t);
  s.site.tpex = [{ code: '000001', day: '2026-02-10', cash: '1' }, { code: '000001', day: '2026-02-10', cash: '2' }, { code: '000002', day: '2026-02-10', cash: '3' }, { code: '000002', day: '2026-02-10', cash: '3' }];
  await s.tick();
  assert.deepEqual((await s.events(B, 'TPEX:000002')).map((e) => [e.status, e.cash]), [['unclear', null], ['official', 3]]);
});

test('不洩漏持股：有沒有看過、存過哪一檔，送出去的請求一模一樣；log 與狀態沒有代號（AC-T-3c）', async (t) => {
  const run = async (prepare: (s: Awaited<ReturnType<typeof setup>>) => Promise<unknown>) => {
    const s = await setup(t);
    s.site.twse = [{ code: '0000', day: '2026-02-10', cash: '1', stock: '10' }, { code: '000077', day: '2026-02-11', stock: '10' }];
    s.site.forecast.twse = [{ code: '000077', day: '2026-03-20', cash: '1' }];
    await prepare(s);
    await s.tick();
    await s.events(A, 'TWSE:000077');
    await s.tick(at('2026-03-04'));
    return { urls: [...s.site.urls].sort(), said: s.log.join('\n') + JSON.stringify(await s.status()) };
  };
  const [empty, held] = [await run(async () => {}), await run(async (s) => { await s.storage.setSetting('watch', '000077'); await s.events('TWSE:000077'); })];
  assert.deepEqual(held.urls, empty.urls);
  assert.ok(held.urls.some((u) => u.includes('STK_NO=000077')) && held.urls.some((u) => u.includes('STK_NO=0000')), '明細是表上有的全部都問');
  for (const said of [empty.said, held.said]) assert.ok(!/000077|"0000"/.test(said), said.slice(0, 300));
});
