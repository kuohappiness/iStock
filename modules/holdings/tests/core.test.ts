// 庫存面板寫什麼（src/core.ts；docs/tasks/accounting.md 第 3 段 3b）。部位全部是虛構的。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { holdingTotal, holdingValue, localToMicros } from '@istock/sdk';
import type { AccountView, ClosedPosition, HoldingAccount, HoldingsRefresh, InstrumentId, Micros, Position, Quote, RefreshReason } from '@istock/sdk';
import { holdingOf, lineRefresh, instrumentsOf, ordered, stockOf, summarize, tagsOf, weights, whenText } from '../src/core.ts';
import type { Holding } from '../src/core.ts';
import { groups } from '../src/index.ts';

const DAY = '2026-03-05';
const at = (h: number, m = 0, day = DAY): Micros => localToMicros('TWSE', day, h, m, 0);
const NOW = at(10, 30);
const position = (symbol: string, quantity: number, avg: number, last: number, over: Partial<Position> = {}): Position => ({
  accountRef: 'fake-S1', instrument: `SIM:${symbol}` as InstrumentId, symbol, name: `虛構${symbol}`, kind: 'cash', side: 'long', currency: 'TWD', multiplier: 1, priceDecimals: 6, quantity,
  avgPrice: avg * 1e6, lastPrice: last * 1e6, unrealizedPnl: (last - avg) * quantity, day: DAY, prevQuantity: quantity, dayBlocked: false, blocked: null, ...over,
});
const account = (over: Partial<HoldingAccount> = {}): HoldingAccount => ({ accountRef: 'fake-S1', at: at(20, 0, '2026-03-04'), emptyAt: null, unreadableAt: null, ...over });
/** prices：現價與參考價（元）；沒寫的照部位的現價、沒有漲跌。 */
function view(positions: Position[], over: Partial<AccountView> = {}, prices: Record<string, [number, number]> = {}): AccountView {
  const rows = positions.map((p) => {
    const [last, reference] = prices[p.symbol] ?? [p.lastPrice! / 1e6, p.lastPrice! / 1e6];
    return { position: p, value: holdingValue(p, { tradingDay: DAY, priceDecimals: 2, last: Math.round(last * 100), referencePrice: Math.round(reference * 100) }) };
  });
  const total = holdingTotal(rows);
  return { accounts: [account()], rows, notCovered: [], collecting: true, refresh: idle(), ...(total ? { total } : {}), ...over };
}
const idle = (over: Partial<HoldingsRefresh> = {}): HoldingsRefresh => ({ state: 'idle', last: null, blocked: null, ...over });
const noteTexts = (v: AccountView) => summarize(v, NOW, true).notes.map((n) => n.text);

test('庫存是什麼時候的：今天、昨天寫字，更早寫日期（台北時間）', () => {
  assert.deepEqual([whenText(at(9, 5), NOW), whenText(at(20, 0, '2026-03-04'), NOW), whenText(at(23, 59, '2026-03-03'), NOW), whenText(at(20, 0, '2026-02-28'), at(0, 0, '2026-03-01'))],
    ['今天 09:05', '昨天 20:00', '3/3 23:59', '昨天 20:00']);
});

test('順序照券商那次的市值，大的在前、同一檔放一起、找不到市場的最後；價格跳動不換位置', () => {
  const rows = [position('9103', 100, 10, 10), position('X', 9_000_000, 10, 10, { instrument: null, blocked: 'venue' }), position('9101', 1000, 50, 50), position('9102', 1000, 40, 40), position('9102', 1000, 40, 40, { kind: 'margin' })];
  const v = view(rows);
  assert.deepEqual(ordered(v.rows).map((r) => `${r.position.symbol}/${r.position.kind}`), ['9102/cash', '9102/margin', '9101/cash', '9103/cash', 'X/cash']);
  assert.deepEqual(instrumentsOf(v), ['SIM:9102', 'SIM:9101', 'SIM:9103']);
  assert.deepEqual(instrumentsOf(view(rows, {}, { 9103: [9000, 10] })), instrumentsOf(v));
  assert.deepEqual(instrumentsOf(null), []);
  // 市值一樣的照代號，不隨伺服器給的順序變
  const same = [position('9105', 10, 10, 10), position('9104', 10, 10, 10)];
  assert.deepEqual(instrumentsOf(view(same)), instrumentsOf(view([...same].reverse())));
});

test('標籤：融資、融券、借券；兩個帳戶以上寫是哪一個；幣別和合計不同的寫出來', () => {
  const p = position('9101', 1, 1, 1);
  const v = view([p, position('9102', 1, 1, 1)]);
  const texts = (x: Position, y: AccountView) => tagsOf(x, y).map((t) => t.text);
  assert.deepEqual([texts(p, v), texts({ ...p, kind: 'margin' }, v), texts({ ...p, kind: 'short' }, v), texts({ ...p, kind: 'sblShort' }, v)], [[], ['融資'], ['融券'], ['借券']]);
  assert.deepEqual(texts({ ...p, kind: 'margin' }, { ...v, accounts: [account(), account({ accountRef: 'fake-S2' })] }), ['融資', 'S1']);
  assert.deepEqual(texts({ ...p, currency: 'USD' }, v), ['USD']);
});

test('平常：按鈕連庫存的時間一起寫，不是今天查的寫出哪一天；沒連上伺服器時按不下去，時間還在', () => {
  const v = view([position('9101', 1000, 50, 51)]);
  const s = summarize(v, NOW, true);
  assert.deepEqual([s.mode, s.line, s.spoken, s.action, s.notes, s.accounts], ['rows', { text: '', warn: false }, '昨天 20:00 的庫存', { label: '即時部位更新(昨天 20:00)', does: 'refresh' }, [], []]);
  assert.deepEqual(summarize(v, NOW, false).action, { label: '即時部位更新(昨天 20:00)', does: null });
  assert.equal(summarize(view([], { accounts: [] }), NOW, true).action.label, '即時部位更新');
});

test('AC-3-5 沒算進去的檔數：算不出來的、別的幣別的，同一檔算一次；「今天」算不出來的另外算', () => {
  const v = view([
    position('9101', 1000, 50, 51), position('9102', 1000, 40, 41, { prevQuantity: null }), position('9103', 10, 10, 10, { blocked: 'corporateAction' }), position('9103', 10, 10, 10, { blocked: 'corporateAction', kind: 'margin' }),
    position('X', 10, 10, 10, { instrument: null, blocked: 'venue' }), position('9104', 10, 10, 10, { currency: 'USD' }),
  ]);
  const s = summarize(v, NOW, true);
  assert.deepEqual([s.notes, s.todayMissing], [[{ text: '3 檔沒算進去', warn: true }], 1]);
});

test('AC-3-5 合計旁邊寫不含期貨、複委託；每天的收集沒打開也寫', () => {
  const rows = [position('9101', 1000, 50, 51)];
  assert.deepEqual(noteTexts(view(rows, { notCovered: ['futures'] })), ['不含期貨']);
  assert.deepEqual(noteTexts(view(rows, { notCovered: ['futures', 'foreign'], collecting: false })), ['不含期貨、複委託', '每天的收集沒打開']);
});

test('按「更新」：查詢中、排著（可以取消）、沒查成留著舊的時間寫原因；後來收集查成了就不再寫沒查成', () => {
  const rows = [position('9101', 1000, 50, 51)];
  const of = (refresh: HoldingsRefresh, accounts = [account()]) => { const s = summarize(view(rows, { refresh, accounts }), NOW, true); assert.equal(s.spoken === '', s.line.text !== '', '時間不唸兩次'); return [s.line.text, s.line.warn, s.action.label, s.action.does]; };
  assert.deepEqual(of(idle({ state: 'running' })), ['正在向券商重查，先看昨天 20:00 的', false, '查詢中', null]);
  assert.deepEqual(of(idle({ state: 'queued' })), ['正在收集，可能要等幾分鐘，先看昨天 20:00 的', false, '取消', 'cancel']);
  const failed = idle({ last: { at: at(10, 20), ok: false, reason: 'timeout' } });
  assert.deepEqual(of(failed), ['券商沒有回應，還是昨天 20:00 的庫存', true, '再試一次', 'refresh']);
  assert.deepEqual(of(failed, [account({ at: at(10, 25) })]), ['', false, '即時部位更新(10:25)', 'refresh']);
  assert.deepEqual(of(idle({ last: { at: at(10, 20), ok: false, reason: 'cancelled' } })), ['取消了更新，還是昨天 20:00 的庫存', false, '再試一次', 'refresh']);
  assert.deepEqual(of(idle({ last: { at: at(10, 20), ok: true } })), ['', false, '即時部位更新(昨天 20:00)', 'refresh']);
});

test('按不動的原因都寫得出來；剛更新過的只讓按鈕變淡；和「沒查成」同一個原因的不寫兩次', () => {
  const rows = [position('9101', 1000, 50, 51)];
  const reasons: RefreshReason[] = ['daily', 'connections', 'market', 'limited', 'dropped', 'confirm', 'noKey', 'unsupported', 'busy', 'timeout', 'cancelled', 'failed'];
  for (const reason of reasons) {
    const v = view(rows, { refresh: idle({ blocked: { reason } }) });
    assert.equal(summarize(v, NOW, true).action.does, null, reason);
    assert.equal(noteTexts(v).length, 1, reason);
    assert.ok(noteTexts(v)[0]!.length > 3 && !/undefined/.test(noteTexts(v)[0]!), reason);
    const last = view(rows, { refresh: idle({ last: { at: NOW, ok: false, reason }, blocked: { reason } }) });
    assert.deepEqual(noteTexts(last), [], reason);
    assert.ok(!/undefined/.test(summarize(last, NOW, true).line.text), reason);
  }
  const recent = view(rows, { refresh: idle({ blocked: { reason: 'recent', until: NOW } }) });
  assert.deepEqual([noteTexts(recent), summarize(recent, NOW, true).action.does], [[], null]);
  assert.deepEqual(noteTexts(view(rows, { refresh: idle({ blocked: { reason: 'dropped', until: at(10, 45) } }) })), ['更新時行情斷過線，10:45 以後才能再更新']);
});

test('AC-3-8 沒有庫存、查到空的還沒確認、還沒有資料、打不開，四種各說各的', () => {
  const title = (over: Partial<AccountView>) => { const s = summarize(view([], over), NOW, true); return [s.mode, s.message!.title]; };
  assert.deepEqual(title({}), ['message', '現在沒有庫存']);
  assert.deepEqual(title({ accounts: [account({ at: null, emptyAt: NOW })] }), ['message', '查到空的，還沒確認']);
  assert.deepEqual(title({ accounts: [account({ emptyAt: NOW })] }), ['message', '查到空的，還沒確認']);
  assert.deepEqual(title({ accounts: [] }), ['message', '還沒有庫存的資料']);
  assert.deepEqual(title({ accounts: [account({ at: null })] }), ['message', '還沒有庫存的資料']);
  assert.deepEqual(title({ accounts: [], problem: 'database' }), ['message', '伺服器打不開帳務資料']);
  // 兩個帳戶，一個確認是空的、另一個沒查成或看不懂：不能說沒有庫存
  const two = (over: Partial<HoldingAccount>) => summarize(view([], { accounts: [account(), account({ accountRef: 'fake-S2', ...over })] }), NOW, true).message!;
  assert.deepEqual(two({ at: null }), { title: '還不能確定沒有庫存', text: 'S2 還沒有查成過，按「更新」再查一次。' });
  assert.deepEqual(two({ unreadableAt: NOW }), { title: '還不能確定沒有庫存', text: 'S2 最近一次查到的看不懂，按「更新」再查一次。' });
  assert.equal(two({}).title, '現在沒有庫存');
  assert.deepEqual(title({ accounts: [account({ unreadableAt: NOW })] }), ['message', '還不能確定沒有庫存']);
  assert.match(summarize(view([], { accounts: [], collecting: false }), NOW, true).message!.text, /收集還沒打開/);
  assert.match(summarize(view([], { accounts: [] }), NOW, true).message!.text, /會自動存/);
  // 沒查成時不能長得像沒有庫存
  const failed = summarize(view([], { accounts: [], refresh: idle({ last: { at: NOW, ok: false, reason: 'failed' } }) }), NOW, true);
  assert.deepEqual([failed.line, failed.message!.title], [{ text: '沒有查成', warn: true }, '還沒有庫存的資料']);
});

test('有庫存時也標：查到空的還沒確認、最近一次看不懂、打不開', () => {
  const rows = [position('9101', 1000, 50, 51)];
  assert.deepEqual(noteTexts(view(rows, { accounts: [account({ emptyAt: NOW, unreadableAt: NOW })], problem: 'database' })), ['伺服器打不開帳務資料', '查到空的，還沒確認', '最近一次查到的看不懂']);
});

test('兩個帳戶：上面寫最舊的那一個，下面各寫各的', () => {
  const v = view([position('9101', 1000, 50, 51)], { accounts: [account({ at: at(10, 0) }), account({ accountRef: 'fake-S2' }), account({ accountRef: 'fake-S3', at: null })] });
  const s = summarize(v, NOW, true);
  assert.deepEqual([s.action.label, s.accounts], ['即時部位更新(昨天 20:00)', ['S1：今天 10:00 的', 'S2：昨天 20:00 的', 'S3：還沒有查成過']]);
});

test('持股比重：同一檔合起來、大的在前、加起來是 1；算不出來的不算；顏色照今天的漲跌', () => {
  const v = view([position('9101', 1000, 50, 50), position('9102', 1000, 40, 40), position('9102', 1000, 40, 40, { kind: 'margin' }), position('9103', 9_000_000, 10, 10, { blocked: 'price' })], {}, { 9101: [50, 50], 9102: [40, 38] });
  const quote = (id: InstrumentId) => ({ referencePrice: id === 'SIM:9102' ? 3800 : 5000 }) as Quote;
  const w = weights(v, quote);
  assert.deepEqual(w.map((x) => [x.id, Number(x.share.toFixed(3)), Number(x.pct.toFixed(2))]), [['SIM:9102', 0.615, 5.26], ['SIM:9101', 0.385, 0]]);
  assert.deepEqual(weights(view([]), quote), []);
  // 別的幣別不混在一起比
  const mixed = view([position('9101', 1000, 50, 50), position('9102', 1000, 40, 40), position('9104', 1000, 40, 40, { currency: 'USD' })]);
  assert.deepEqual(weights(mixed, quote).map((x) => x.id), ['SIM:9101', 'SIM:9102']);
});

test('個股頁那一行的損益：一列有均價；好幾列均價不合併，損益加起來；有一列算不出來就寫原因', () => {
  const v = view([position('9101', 1000, 50, 51), position('9101', 2000, 48, 51, { kind: 'margin' }), position('9102', 10, 10, 12, { kind: 'margin' }), position('9103', 10, 10, 10, { blocked: 'corporateAction' }), position('9101', 5, 1, 1, { instrument: null, blocked: 'venue' })]);
  const of = (id: string, x = v) => holdingOf(x, id as InstrumentId, NOW)!;
  const two = of('SIM:9101');
  assert.deepEqual([two.one, two.count, two.now, two.tags, two.unrealized, two.ratio!.toFixed(4), two.why], [undefined, 2, 3000, [{ text: '2 筆' }], 7000, (7000 / 146_000).toFixed(4), '']);
  const one = of('SIM:9102');
  assert.deepEqual([one.one!.quantity, one.tags.map((t) => t.text), one.unrealized, one.ratio, one.unit], [10, ['融資'], 20, 0.2, '股']);
  const bad = of('SIM:9103');
  assert.deepEqual([bad.unrealized, bad.ratio, bad.why], [undefined, undefined, '除權息等調整過價格']);
  // 好幾列裡有一列算不出來（兩個帳戶一個重查過、一個還沒）：不能只加算得出來的
  const half = of('SIM:9105', view([position('9105', 1000, 50, 51), position('9105', 1000, 50, 51, { accountRef: 'fake-S2', blocked: 'corporateAction' })]));
  assert.deepEqual([half.count, half.unrealized, half.ratio, half.why], [2, undefined, undefined, '除權息等調整過價格']);
  // 成本是 0 的（配股）沒有百分比
  const free = of('SIM:9104', view([position('9104', 10, 0, 12)]));
  assert.deepEqual([free.unrealized, free.ratio], [120, undefined]);
  assert.deepEqual([holdingOf(v, 'SIM:9199', NOW), holdingOf(null, 'SIM:9101', NOW), holdingOf(v, undefined, NOW)], [undefined, undefined, undefined]);
  assert.equal(stockOf(v.rows[4]!.position), '?:9101');
});

/** 個股頁那一行的股數：昨日、現在、幾點查的。預設是今天 10:20 按過「更新」。 */
const closed = (over: Partial<ClosedPosition> = {}): ClosedPosition => ({ accountRef: 'fake-S1', instrument: 'SIM:9101', kind: 'cash', side: 'long', day: DAY, prevQuantity: 1000, ...over });
const shares = (positions: Position[], over: Partial<AccountView> = {}, now = NOW) => holdingOf(view(positions, { accounts: [account({ at: at(10, 20) })], ...over }), 'SIM:9101', now)!;
const both = (h: Holding) => [h.before.label, h.before.quantity, h.now];

test('AC-3-11 昨日與現在：加碼、減碼、今天才買、沒有變；昨日沒存到是沒有，不是 0', () => {
  const p = (quantity: number, prevQuantity: number | null) => both(shares([position('9101', quantity, 50, 51, { prevQuantity })]));
  assert.deepEqual([p(3000, 1000), p(400, 1000), p(3000, 0), p(1000, 1000), p(1000, null)], [['昨', 1000, 3000], ['昨', 1000, 400], ['昨', 0, 3000], ['昨', 1000, 1000], ['昨', undefined, 1000]]);
});

test('AC-3-11 幾點查的：今天開盤以後查的寫幾點；更早查的看得出不含今天的交易', () => {
  const of = (queried: Micros, now = NOW) => { const { time, note, due, hint } = shares([position('9101', 1000, 50, 51)], { accounts: [account({ at: queried })] }, now).asOf; return [time, note, due, hint]; };
  const hint = '不含今天的交易';
  assert.deepEqual(of(at(10, 20)), ['10:20', '', false, '']);
  assert.deepEqual(of(at(9, 0)), ['09:00', '', false, '']);
  assert.deepEqual(of(at(8, 59)), ['08:59', '', true, hint]);
  assert.deepEqual(of(at(20, 0, '2026-03-04')), ['昨天 20:00', '', true, hint]);
  assert.deepEqual(of(at(20, 0, '2026-03-02')), ['3/2 20:00', '', true, hint]);
  // 開盤前今天還沒有交易：昨天收盤後查過的就夠了；昨天盤中、更早查的還是要重查
  assert.deepEqual(of(at(20, 0, '2026-03-04'), at(8, 59)), ['昨天 20:00', '', false, '']);
  assert.deepEqual(of(at(13, 29, '2026-03-04'), at(8, 59)), ['昨天 13:29', '', true, '3/4 收盤後還沒重查']);
  assert.deepEqual(of(at(20, 0, '2026-03-02'), at(8, 59)), ['3/2 20:00', '', true, '3/4 收盤後還沒重查']);
  // 臨時休市：前一個交易日照伺服器送的，不自己算
  const off = (queried: Micros) => { const { due, hint } = shares([position('9101', 1000, 50, 51, { prevDay: '2026-03-03' })], { accounts: [account({ at: queried })] }, at(8, 30)).asOf; return [due, hint]; };
  assert.deepEqual([off(at(20, 0, '2026-03-03')), off(at(13, 0, '2026-03-03'))], [[false, ''], [true, '3/3 收盤後還沒重查']]);
  // 開盤前兩個帳戶一新一舊
  const mix = shares([position('9101', 1000, 50, 51)], { accounts: [account({ at: at(20, 0, '2026-03-04') }), account({ accountRef: 'fake-S2', at: at(20, 0, '2026-03-03') })] }, at(8, 30)).asOf;
  assert.deepEqual([mix.due, mix.note], [true, '有帳戶未更新']);
  assert.deepEqual(of(at(20, 0, '2026-03-04'), at(9, 0)), ['昨天 20:00', '', true, hint]);
});

test('AC-3-11 行情的交易日不是今天（過了午夜、週末）：不寫「昨」，寫日期', () => {
  const monday = '2026-03-09';
  const sunday = at(11, 0, '2026-03-08');
  const friday = (queried: Micros) => shares([position('9101', 3000, 50, 51, { day: '2026-03-06', prevQuantity: 1000 })], { accounts: [account({ at: queried })] }, sunday);
  const h = friday(at(20, 0, '2026-03-06'));
  assert.deepEqual([...both(h), h.asOf.time, h.asOf.due], ['3/5', 1000, 3000, '3/6 20:00', false]);
  // 臨時休市只有伺服器知道：前一個交易日照它送的寫
  assert.equal(shares([position('9101', 3000, 50, 51, { day: '2026-03-06', prevDay: '2026-03-04' })], {}, sunday).before.label, '3/4');
  const old = friday(at(20, 0, '2026-03-05'));
  assert.deepEqual([old.asOf.due, old.asOf.label, old.asOf.hint], [true, '3/6', '不含3/6的交易']);
  // 星期一開盤：昨日是上一個交易日
  const next = shares([position('9101', 3000, 50, 51, { day: monday })], { accounts: [account({ at: at(9, 30, monday) })] }, at(10, 0, monday));
  assert.deepEqual([next.before.label, next.asOf.time, next.asOf.due], ['昨', '09:30', false]);
  // 還沒換日過：不知道是哪一天的，當成還沒含今天的交易
  const none = shares([position('9101', 1000, 50, 51, { day: null, prevQuantity: null })]);
  assert.deepEqual([none.before.label, none.before.quantity, none.asOf.due], ['昨', undefined, true]);
});

test('AC-3-11 今天全部賣光：現在 0 股，沒有均價與損益；庫存清單、合計、比重都和沒有它一樣', () => {
  const h = shares([], { closed: [closed()] });
  assert.deepEqual([...both(h), h.count, h.one, h.unrealized, h.ratio, h.why], ['昨', 1000, 0, 0, undefined, undefined, undefined, '']);
  const rows = [position('9102', 1000, 40, 41)];
  const [plain, sold] = [view(rows), view(rows, { closed: [closed()] })];
  assert.deepEqual(summarize(sold, NOW, true), summarize(plain, NOW, true));
  assert.deepEqual([instrumentsOf(sold), sold.total], [['SIM:9102'], plain.total]);
  assert.deepEqual(weights(sold, () => undefined), weights(plain, () => undefined));
  assert.equal(summarize(view([], { closed: [closed()] }), NOW, true).message!.title, '現在沒有庫存');
  const other = holdingOf(sold, 'SIM:9102', NOW)!;
  assert.deepEqual([other.before.quantity, other.now], [1000, 1000], '別檔賣光的不算進來');
});

test('AC-3-11 同一檔好幾列：股數各自加總（賣光的那一列也算）；有一列的昨日沒存到就沒有；空方標出來；多空都有的不加', () => {
  const p = (quantity: number, prevQuantity: number | null, over: Partial<Position> = {}) => position('9101', quantity, 50, 51, { prevQuantity, ...over });
  assert.deepEqual(both(shares([p(2000, 1000), p(500, 500, { kind: 'margin' })], { closed: [closed({ accountRef: 'fake-S2', prevQuantity: 300 })] })), ['昨', 1800, 2500]);
  assert.deepEqual(both(shares([p(2000, 1000), p(500, null, { accountRef: 'fake-S2' })])), ['昨', undefined, 2500]);
  // 現股賣掉、換成融資：總數沒有變
  assert.deepEqual(both(shares([p(1000, 0, { kind: 'margin' })], { closed: [closed()] })), ['昨', 1000, 1000]);
  const short = { kind: 'short', side: 'short' } as const;
  assert.deepEqual(shares([p(2000, 1000, short), p(500, 500, { ...short, kind: 'sblShort' })]).tags.map((t) => t.text), ['空方', '2 筆']);
  assert.deepEqual(shares([], { closed: [closed(short)] }).tags.map((t) => t.text), ['空方']);
  // 空方的在前面也一樣：不標「空方」與幾筆
  assert.deepEqual(shares([p(500, 500, short), p(2000, 1000)]).tags, []);
  for (const h of [shares([p(2000, 1000), p(500, 500, short)]), shares([p(2000, 1000)], { closed: [closed(short)] })]) {
    assert.deepEqual([h.mixed, h.before.quantity, h.tags.length <= 1, h.why], [true, undefined, true, '多空都有，股數不合計']);
  }
});

test('AC-3-11 個股頁那一行的「更新」：該重查才有；查詢中、排著、沒查成、現在不能查各寫什麼', () => {
  const old = { positions: [position('9101', 1000, 50, 51)], accounts: [account({ at: at(20, 0, '2026-03-04') })] };
  const of = (refresh: Partial<AccountView['refresh']>, online = true, accounts = old.accounts) => {
    const v = view(old.positions, { accounts, refresh: { state: 'idle', last: null, blocked: null, ...refresh } });
    const { text, warn, title, action } = lineRefresh(v, holdingOf(v, 'SIM:9101', NOW)!.asOf, online);
    return [text, warn, title, action?.label, action?.does];
  };
  assert.deepEqual(of({}), ['', false, '', '更新', 'refresh']);
  assert.deepEqual(of({ state: 'running' }), ['', false, '', '查詢中', null]);
  assert.deepEqual(of({ state: 'queued' }), ['', false, '正在收集，可能要等幾分鐘', '排隊中', null]);
  assert.deepEqual(of({ last: { at: at(10, 25), ok: false, reason: 'timeout' } }), ['券商沒有回應', true, '', '再試一次', 'refresh']);
  assert.deepEqual(of({ last: { at: at(10, 25), ok: false, reason: 'cancelled' } }), ['', false, '', '再試一次', 'refresh']);
  // 剛查過一分鐘內：按鈕變淡；其他不能查的：不放按不動的按鈕，寫「未含今天」，原因在滑鼠停上去的字
  assert.deepEqual(of({ last: { at: at(10, 30), ok: false, reason: 'timeout' }, blocked: { reason: 'recent' } }), ['券商沒有回應', true, '', '再試一次', null]);
  assert.deepEqual(of({ blocked: { reason: 'market' } }), ['未含今天', false, '行情連上以後才能更新', undefined, undefined]);
  assert.deepEqual(of({ last: { at: at(10, 25), ok: false, reason: 'timeout' }, blocked: { reason: 'market' } }), ['未含今天', false, '行情連上以後才能更新', undefined, undefined], '還沒含今天的，這一句比沒查成的原因重要');
  assert.deepEqual(of({ blocked: { reason: 'market' } }, true, [account({ at: at(10, 20) }), account({ accountRef: 'fake-S2', at: null })]).slice(0, 1), [''], '已經寫了「有帳戶未更新」');
  assert.deepEqual(of({}, false), ['未含今天', false, '連上伺服器以後才能更新', undefined, undefined]);
});

test('AC-3-11 那一行查過今天的：留一顆只有圖示的「更新」；剛查過變淡、不能查就不放；再查沒查成照樣寫出來', () => {
  const of = (refresh: Partial<HoldingsRefresh>, online = true) => {
    const v = view([position('9101', 1000, 50, 51)], { accounts: [account({ at: at(10, 20) })], refresh: idle(refresh) });
    return lineRefresh(v, holdingOf(v, 'SIM:9101', NOW)!.asOf, online);
  };
  const quiet = { text: '', warn: false, title: '' };
  assert.deepEqual(of({}), { ...quiet, action: { label: '更新', does: 'refresh', icon: true } });
  assert.deepEqual(of({ last: { at: at(10, 20), ok: true }, blocked: { reason: 'recent' } }), { ...quiet, action: { label: '更新', does: null, icon: true } });
  assert.deepEqual(of({ last: { at: at(10, 25), ok: false, reason: 'cancelled' } }), { ...quiet, action: { label: '更新', does: 'refresh', icon: true } }, '自己取消的不用寫');
  assert.deepEqual(of({ blocked: { reason: 'market' } }), { ...quiet, action: undefined });
  assert.deepEqual(of({}, false), { ...quiet, action: undefined });
  // 查到一半斷線、被限流：不能再按，但不能什麼都不寫，看起來會像已經是最新的
  const last = (reason: RefreshReason) => ({ at: at(10, 25), ok: false, reason });
  assert.deepEqual(of({ last: last('dropped'), blocked: { reason: 'dropped', until: at(10, 40) } }), { text: '行情斷線，先停了', warn: true, title: '更新時行情斷過線，10:40 以後才能再更新', action: undefined });
  assert.deepEqual(of({ last: last('timeout'), blocked: { reason: 'market' } }), { text: '券商沒有回應', warn: true, title: '行情連上以後才能更新', action: undefined });
  assert.deepEqual(of({ last: last('timeout') }, false), { text: '券商沒有回應', warn: true, title: '連上伺服器以後才能更新', action: undefined });
  assert.deepEqual(of({ last: last('cancelled'), blocked: { reason: 'market' } }), { ...quiet, action: undefined });
  assert.deepEqual(of({ state: 'running' }).action, { label: '查詢中', does: null });
  assert.deepEqual(of({ state: 'queued' }).action, { label: '排隊中', does: null });
  assert.deepEqual(of({ last: { at: at(10, 25), ok: false, reason: 'timeout' } }), { text: '券商沒有回應', warn: true, title: '', action: { label: '再試一次', does: 'refresh' } });
});

test('AC-3-11 不只一個帳戶：有一個還沒重查、從沒查成過，就寫出來；查到空的還沒確認也寫', () => {
  const two = (first: Partial<HoldingAccount>, second: Partial<HoldingAccount>) => shares([position('9101', 3000, 50, 51, { prevQuantity: 1000 })], { accounts: [account(first), account({ accountRef: 'fake-S2', ...second })] });
  const of = (...accounts: Parameters<typeof two>) => { const { time, note, due, hint } = two(...accounts).asOf; return [time, note, due, hint !== '']; };
  assert.deepEqual(of({ at: at(10, 20) }, {}), ['昨天 20:00', '有帳戶未更新', true, true]);
  assert.deepEqual(of({ at: at(10, 20) }, { at: at(10, 25) }), ['10:20', '', false, false]);
  assert.deepEqual(of({}, {}), ['昨天 20:00', '', true, true]);
  assert.deepEqual(of({ at: at(10, 20) }, { at: null }), ['10:20', '有帳戶未更新', true, true]);
  assert.deepEqual(of({}, { at: null }), ['昨天 20:00', '有帳戶未更新', true, true]);
  assert.equal(two({ at: at(10, 20), emptyAt: at(10, 28) }, {}).why, '查到空的，還沒確認');
  assert.equal(two({ at: at(10, 20) }, { emptyAt: at(10, 28) }).why, '', '別的帳戶的');
  // 可能已經賣光了，比算不出損益的原因重要
  assert.equal(shares([position('9101', 3000, 50, 51, { blocked: 'corporateAction' })], { accounts: [account({ emptyAt: NOW })] }).why, '查到空的，還沒確認');
});

test('庫存群組：沒有帳務的伺服器不出現；有哪幾檔變了才交給主程式；收掉就不再聽', () => {
  let now: AccountView | null = null;
  const listeners = new Set<() => void>();
  const log: unknown[] = [];
  const provider = groups.holdings({
    account: { view: () => now, onChange: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } },
    setShown: (x: boolean) => { log.push(x); }, setItems: (x: readonly InstrumentId[]) => { log.push([...x]); },
  } as never);
  assert.deepEqual(log.splice(0), [false]);
  now = view([position('9101', 1000, 50, 51)]);
  for (const fn of listeners) fn();
  assert.deepEqual(log.splice(0), [true, ['SIM:9101']]);
  for (const fn of listeners) fn();
  assert.deepEqual(log.splice(0), [true]);
  now = null;
  for (const fn of listeners) fn();
  assert.deepEqual(log.splice(0), [false, []]);
  provider.dispose();
  assert.equal(listeners.size, 0);
});
