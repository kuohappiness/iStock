// 美股的核對（src/sources/us-check.ts）：用假的 client 給一份自編的行情，每一行的答案事先算好。和假的 shioaji 走一趟的在 sinopac-server.test.ts。
// 2026-12-02（三）冬令：美東＝UTC−5。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ShioajiClient } from '@istock/adapter-sinopac';
import { marketDays } from '@istock/model';
import { checkUs } from '../src/sources/us-check.ts';

const et = (text: string) => Date.parse(`${text}-05:00`) * 1000;
const utc = (micros: number) => new Date(micros / 1000).toISOString().slice(0, 19).replace('T', ' ');
const NOW = et('2026-12-02T10:30:00');
type Kbar = [end: string, session: number, price: number, volume: number];
const reply = (bars: readonly Kbar[]) => ({
  datetime: bars.map(([end]) => utc(et(end))), Session: bars.map(([, s]) => s), Volume: bars.map((b) => b[3]), Amount: bars.map(() => 1),
  Open: bars.map((b) => b[2]), High: bars.map((b) => b[2]), Low: bars.map((b) => b[2]), Close: bars.map((b) => b[2]),
});
/** 上一個交易日：夜盤、盤前、正規盤頭尾（收盤那一根量很大）、盤後。 */
const YESTERDAY: Kbar[] = [['2026-11-30T21:01:00', 4, 777.1, 10], ['2026-12-01T05:00:00', 1, 777.1, 10], ['2026-12-01T09:31:00', 2, 777.1, 100], ['2026-12-01T12:00:00', 2, 777.1, 100], ['2026-12-01T16:00:00', 2, 777.1, 900], ['2026-12-01T16:01:00', 3, 777.1, 50]];
const TODAY: Kbar[] = [['2026-12-02T09:00:00', 1, 777.1, 100], ['2026-12-02T10:31:00', 2, 777.4, 400], ['2026-12-02T10:32:00', 2, 777.5, 500]];

function source(options: { now: () => number; down?: boolean; today?: Kbar[] }) {
  const row = (code: string) => ({
    region: 'US', security_type: 'STK', code, ts: options.now() * 1000, trade_date: '2026-12-02', session: 'Regular', open: 776, high: 779, low: 775, close: 777.5, last_price: 777.5, ext_close: 771, change_price: 1.5,
    total_volume: 900, total_amount: 1, buy_price: 777.4, buy_volume: 1, sell_price: 777.6, sell_volume: 1,
  });
  const ok = (value: unknown) => ({ ok: true, value });
  const calls: string[] = [];
  const answer = async (path: string, body: Record<string, unknown> = {}) => {
    calls.push(path.split('/').at(-1)!);
    if (options.down) return { ok: false, error: { kind: 'http', status: 503 } };
    if (path.endsWith('/info')) { const code = path.split('/').at(-2)!; return ok({ code, exchange: 'NYSE', reference: 776, reference_date: '2026-12-01' }); }
    if (path.endsWith('/contracts')) return ok({ contracts: [{ code: 'SPY', exchange: 'NYSE' }, { code: 'BRK.A', exchange: 'NYSE' }, { code: 'ABR-D', exchange: 'NYSE' }], total: 3 });
    if (path.endsWith('/snapshots')) return ok((body.contracts as { code: string }[]).map((c) => row(c.code)));
    if (path.endsWith('/kbars')) return ok(reply(body.start === '2026-12-01' && body.end === '2026-12-01' ? YESTERDAY : options.today ?? TODAY));
    return ok({ success: true });
  };
  return { calls, client: { get: (path: string) => answer(path), post: (path: string, body: Record<string, unknown>) => answer(path, body) } as unknown as ShioajiClient };
}
const tick = (at: string, price: string, volume: number, total: number, more: object = {}) => ({ event: 'tick_stk_us', data: JSON.stringify({ code: 'SPY', exchange_datetime: et(at), price, volume, total_volume: total, tick_type: 1, odd_lot: false, updates_last: true, trade_cond: 0, ext_trade_cond: 0, session: 'Regular', ...more }) });

test('每一項的答案：日期、時段、累計量、快照是哪個價、和 1 分 K 對不對得上；價格與量不回', async () => {
  let now = NOW - 500_000;
  const s = source({ now: () => now });
  let listener: ((e: { event: string; data: string }) => void) | undefined;
  const events = [
    tick('2026-12-02T10:30:10', '777.40', 300, 1_300), tick('2026-12-02T10:30:20', '777.41', 7, 1_310, { updates_last: false, trade_cond: 52 }), tick('2026-12-02T10:31:10', '777.500', 100, 1_410), tick('2026-12-02T10:31:20', '790', 100, 1_400, { session: 'PreMarket', trade_cond: 20 }),
    tick('2026-12-02T10:31:30', '777.5', 200, 1_600), { event: 'tick_stk_us', data: JSON.stringify({ code: 'SPY', exchange_datetime: 'x', price: null, session: 'Regular' }) },
    { event: 'bidask_stk_us', data: JSON.stringify({ code: 'SPY', exchange_datetime: et('2026-12-02T10:31:30'), bid_price: ['777.6'], bid_volume: [1], ask_price: ['777.5'], ask_volume: [1] }) },
    { event: 'bidask_stk_us', data: JSON.stringify({ code: 'SPY', exchange_datetime: et('2026-12-02T10:31:30'), bid_price: [null], bid_volume: [null], ask_price: ['0'], ask_volume: [0] }) },
    { event: 'tick_stk', data: 'x' },
  ];
  const got = await checkUs(s.client, (l) => { listener = l; }, marketDays('US'), () => now, 120, async () => {
    for (const e of events) { const at = JSON.parse(e.event === 'tick_stk' ? '{}' : e.data).exchange_datetime; if (typeof at === 'number') now = at + 2_000_000; listener?.(e); }
    now = NOW + 120_000_000;
  });
  const said = Object.fromEntries(got.lines.map((l) => [l.slice(0, l.indexOf('：')), l.slice(l.indexOf('：') + 1)]));
  assert.deepEqual(said, {
    現在的時段: 'regular（交易日 2026-12-02）', 清單查得到: '是', '清單有幾檔、代號有點的、有減號的': '3、1、1', 'BRK.A 在清單裡': '是', '商品資料查到幾檔（共 3 檔）': '3', '參考價已經是今天的幾檔、還沒換的幾檔': '3、0',
    快照寫的時段: 'Regular', 快照的時間離現在幾秒: '0', 快照的交易日和我們算的一樣: '是', '快照的開高低都是 0': '否', 快照有盤外的價: '是', '快照的漲跌是 0': '否', 參考價的日期是上一個交易日: '是', 來源的參考價和快照推出來的前收一樣: '是', '換成標準快照的幾檔（共 2 檔）': '2',
    '上一個交易日的 1 分 K 幾根、時間看不懂的': '6、0',
    '只查上一個交易日，回來的照美東日期算': '同一天 5、前一天 1', '只查上一個交易日，回來的照交易日算': '同一天 6', '只查上一個交易日，回來的照UTC 日期算': '同一天 6',
    '1 分 K 的時段': 'Regular 3、Overnight 1、PreMarket 1、AfterHours 1', '1 分 K 的時段和我們算的': '一樣 6',
    '正規盤第一根、最後一根（美東，開始的時間）': '09:30、15:59', '正規盤最後一根的量是平常的幾倍（收盤集合競價在這一根就會很大）': '9', 盤後第一根的量是平常的幾倍: '0.5',
    '收到成交幾筆、算價格的幾筆、買賣價幾筆': '6、4、2', 成交的時段: 'Regular 5、PreMarket 1', 成交離現在幾秒: '中位數 2、最大 2', '時間看不懂的、比現在晚的': '1、0', '成交標的時段和照時間算的一樣、不一樣': '4、1', 成交價最多幾位小數: '2',
    累計量和上一筆比: '剛好加這一筆 2、多加了（中間有沒送來的） 1、變小 1、沒有累計量 1', '算價格的成交一次跳超過 0.5% 的': '2', '買價高於賣價的、兩邊都空的': '1、1',
    '快照的 close、last_price、ext_close 和最後一筆成交一樣': '是、是、否', 快照的時間離最後一筆成交幾秒: '30', 推播的累計量是快照的幾倍: '1.78', '今天的 1 分 K 幾根': '3', '快照的累計量是今天正規盤 1 分 K 合計的幾倍': '1', '快照的累計量是今天全部時段 1 分 K 合計的幾倍': '0.9',
    '整分鐘都收著、來源也有 1 分 K 的幾分鐘；來源還沒有的': '2；0', '其中最高、最低、收盤一樣的各幾分鐘': '1、2、2', '算價格的成交量合計是 1 分 K 的幾倍（零股不推，會少一點）': '0.78',
  });
  assert.equal(got.conditions['Regular｜條件 52｜盤外 0｜整股｜不更新｜不算'], 1);
  assert.deepEqual([got.warnings['us.not-price'], got.warnings['us.time-invalid']], [1, 1]);
  assert.ok(Object.values(got.stream.unsubscribed).length === 3 && Object.values(got.stream.unsubscribed).every((r) => r.ok));
  const text = JSON.stringify(got);
  for (const x of ['777', '790', '776', '1600', '1,600']) assert.ok(!text.includes(x), `不回 ${x}`);
});

test('來源整個查不到、或轉接器說不要訂：照樣走完，寫查不到與原因', async () => {
  const down = source({ now: () => NOW, down: true });
  let got = await checkUs(down.client, () => {}, marketDays('US'), () => NOW, 1, async () => {});
  assert.ok(got.lines.includes('清單查得到：否') && got.lines.includes('BRK.A 在清單裡：沒有資料') && got.lines.includes('沒有訂推播：商品資料查不到'), got.lines.join('\n'));
  assert.ok(!down.calls.includes('subscribe'));
  const s = source({ now: () => NOW });
  got = await checkUs(s.client, () => {}, marketDays('US'), () => NOW, 1, async () => {}, () => '測試');
  assert.deepEqual([got.stream.skipped, s.calls.includes('subscribe')], ['測試', false]);
});
