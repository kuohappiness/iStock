// 美股市場模組（modules/market-us，美股第 1 段）：夜盤算哪一天、休市日前後、提早收盤、日光節約時間、台北時間、升降單位與價格的寫法。
// 預期值的來源：docs/references/us-exchanges/README.md（交易所公告的搜尋摘錄與開源行事曆），不是從說明書算回來的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays, createMarketDays, displayParts, formatPrice, isValidInstrument, kindRules, localTextToMicros, marketDays, marketOf, microsToDisplayText, microsToLocalText, mergeBars, minuteBarOf, minuteBarStart, normalizePrice, tickRule, tickSize, venueSchedule,
} from '@istock/model';
import type { Bar } from '@istock/model';
import './fake-markets.ts';

const V = 'US';
const days = marketDays(V);
const at = (text: string) => localTextToMicros(text, V);
const hm = (ts: number) => microsToLocalText(ts, V).slice(0, 16);
const taipei = (ts: number) => microsToDisplayText(ts, V).slice(0, 16);

test('一般的星期二：21:00 換日，四段接著，20:00～21:00 沒有盤', () => {
  // 美東時間、現在的交易日、成交算哪一天哪一段（不在時段裡是 undefined）、階段
  const cases = [
    ['2026-12-14T20:59:59', '2026-12-14', undefined, undefined, 'closed'],
    ['2026-12-14T21:00:00', '2026-12-15', '2026-12-15', 'overnight', 'continuous'],
    ['2026-12-14T23:59:59', '2026-12-15', '2026-12-15', 'overnight', 'continuous'],
    ['2026-12-15T00:00:00', '2026-12-15', '2026-12-15', 'overnight', 'continuous'],
    ['2026-12-15T03:59:59', '2026-12-15', '2026-12-15', 'overnight', 'continuous'],
    ['2026-12-15T04:00:00', '2026-12-15', '2026-12-15', 'pre', 'continuous'],
    ['2026-12-15T09:29:59', '2026-12-15', '2026-12-15', 'pre', 'continuous'],
    ['2026-12-15T09:30:00', '2026-12-15', '2026-12-15', 'regular', 'continuous'],
    ['2026-12-15T15:59:59', '2026-12-15', '2026-12-15', 'regular', 'continuous'],
    ['2026-12-15T16:00:00', '2026-12-15', '2026-12-15', 'post', 'continuous'],
    ['2026-12-15T19:59:59', '2026-12-15', '2026-12-15', 'post', 'continuous'],
    ['2026-12-15T20:00:00', '2026-12-15', '2026-12-15', 'post', 'closed'], // 剛好在收盤那一刻的，併進最後一根
    ['2026-12-15T20:05:00', '2026-12-15', undefined, undefined, 'closed'],
  ] as const;
  for (const [text, current, day, id, phase] of cases) {
    const s = days.at(at(text));
    assert.deepEqual([days.current(at(text)), s?.tradingDay, s?.id, days.phase(at(text))], [current, day, id, phase], text);
  }
  assert.deepEqual(days.sessions('2026-12-15').map((s) => [s.id, s.extended ?? false]), [['overnight', true], ['pre', true], ['regular', false], ['post', true]]);
  assert.deepEqual(marketOf(V).sessions.map((s) => s.title), ['夜盤', '盤前', '正規盤', '盤後']);
});

test('夜盤開在前一個日曆日：星期一的從星期日晚上開始，星期五、六晚上沒有', () => {
  const cases = [
    ['2026-12-11T21:00:00', undefined, '2026-12-11'], // 星期五晚上
    ['2026-12-12T21:00:00', undefined, '2026-12-11'], // 星期六晚上
    ['2026-12-13T20:59:59', undefined, '2026-12-11'],
    ['2026-12-13T21:00:00', '2026-12-14', '2026-12-14'], // 星期日晚上
    ['2026-12-14T03:59:59', '2026-12-14', '2026-12-14'],
  ] as const;
  for (const [text, day, current] of cases) assert.deepEqual([days.at(at(text))?.tradingDay, days.current(at(text))], [day, current], text);
  assert.deepEqual(days.sessions('2026-12-14').map((s) => [hm(s.start), hm(s.end), s.opensOn, s.endsOn])[0], ['2026-12-13T21:00', '2026-12-14T04:00', '2026-12-13', '2026-12-14']);
});

test('休市日：前一晚沒有夜盤，休市那天晚上開始的是下一個交易日的', () => {
  // 感恩節（星期四）、聖誕節（星期五）與星期一休市的前後；星期三休市見下一個測試
  const cases = [
    ['2026-11-25T21:00:00', undefined, '2026-11-25'], // 感恩節前一晚
    ['2026-11-26T12:00:00', '2026-11-26', '2026-11-25'], // 休市當天來源照樣推來的，看得懂是哪一天的；不換日
    ['2026-11-26T21:00:00', '2026-11-27', '2026-11-27'],
    ['2026-12-24T21:00:00', undefined, '2026-12-24'], // 聖誕節（星期五）前一晚
    ['2026-12-25T21:00:00', undefined, '2026-12-24'],
    ['2026-12-27T21:00:00', '2026-12-28', '2026-12-28'],
    ['2027-01-17T21:00:00', undefined, '2027-01-15'], // 星期一休市：星期日晚上不開
    ['2027-01-18T21:00:00', '2027-01-19', '2027-01-19'],
  ] as const;
  for (const [text, day, current] of cases) assert.deepEqual([days.at(at(text))?.tradingDay, days.current(at(text))], [day, current], text);
  assert.equal(days.phase(at('2026-11-26T12:00:00')), 'closed');
  assert.deepEqual(venueSchedule(V).sessions('2026-11-26'), []);
});

test('星期三休市（標記的臨時休市）：星期二 21:00 沒有開盤，星期三 21:00 的成交算星期四', () => {
  const marked = createMarketDays(V, (day) => days.isOpen(day) && day !== '2026-12-16');
  const cases = [
    ['2026-12-15T19:59:00', '2026-12-15', '2026-12-15', 'continuous'],
    ['2026-12-15T21:00:00', undefined, '2026-12-15', 'closed'],
    ['2026-12-16T02:00:00', undefined, '2026-12-15', 'closed'],
    ['2026-12-16T20:59:59', undefined, '2026-12-15', 'closed'],
    ['2026-12-16T21:00:00', '2026-12-17', '2026-12-17', 'continuous'],
    ['2026-12-17T10:00:00', '2026-12-17', '2026-12-17', 'continuous'],
  ] as const;
  for (const [text, day, current, phase] of cases) assert.deepEqual([marked.at(at(text))?.tradingDay, marked.current(at(text)), marked.phase(at(text))], [day, current, phase], text);
});

test('休市日表：2026、2027 年各 251 個交易日，提早收盤的正規盤 13:00 收、盤後 17:00 收', () => {
  const count = (year: number) => { let n = 0; for (let day = `${year}-01-01`; day <= `${year}-12-31`; day = addDays(day, 1)) if (days.isOpen(day)) n++; return n; };
  assert.deepEqual([count(2026), count(2027)], [251, 251]);
  const closed = marketOf(V).rules.holidays!.closed.map((c) => c.day);
  assert.deepEqual(closed, [
    '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
    '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
  ]);
  for (const day of ['2026-11-27', '2026-12-24', '2027-11-26']) {
    assert.deepEqual(days.sessions(day).map((s) => [s.id, hm(s.start), hm(s.end), hm(s.lateEnd), s.extended ?? false]), [
      ['overnight', `${addDays(day, -1)}T21:00`, `${day}T04:00`, `${day}T04:00`, true], ['pre', `${day}T04:00`, `${day}T09:30`, `${day}T09:30`, true],
      ['regular', `${day}T09:30`, `${day}T13:00`, `${day}T13:00`, false], ['post', `${day}T13:00`, `${day}T17:00`, `${day}T17:05`, true],
    ], day);
    assert.equal(days.phase(at(`${day}T17:00:00`)), 'closed');
  }
  assert.equal([...marketOf(V).exceptions.keys()].length, 3);
});

test('日光節約時間：開盤都是美東 09:30，台北時間冬天 22:30、夏天 21:30；換日的整點跟著移', () => {
  const opens = [['2027-03-12', '22:30'], ['2027-03-15', '21:30'], ['2027-11-05', '21:30'], ['2027-11-08', '22:30']] as const;
  for (const [day, clock] of opens) {
    const [overnight, , regular] = days.sessions(day);
    assert.equal(hm(regular!.start), `${day}T09:30`);
    assert.equal(taipei(regular!.start), `${day}T${clock}`, day);
    assert.equal(taipei(overnight!.start).slice(11), clock === '22:30' ? '10:00' : '09:00', day);
    assert.equal(overnight!.end - overnight!.start, 7 * 3600 * 1e6, '夜盤七個小時，不跨時差改變的那一刻');
  }
  // 正規盤過了台北的午夜：畫面寫的日期是隔天，交易日還是當天
  assert.equal(displayParts(at('2026-12-15T15:00:00'), V).day, '2026-12-16');
  assert.equal(days.tradingDayOf(at('2026-12-15T15:00:00')), '2026-12-15');
});

test('沒寫 displayTimeZone 的市場，畫面的時間就是當地時間', () => {
  const ts = localTextToMicros('2026-12-01T09:00:00', 'TWSE');
  assert.equal(microsToDisplayText(ts, 'TWSE'), microsToLocalText(ts, 'TWSE'));
  assert.equal(microsToDisplayText(localTextToMicros('2026-12-01T09:30:00', 'ZONE'), 'ZONE'), '2026-12-01T09:30:00.000000');
});

test('1 分 K 從每一段的開盤起算；四段中間不混', () => {
  const start = (text: string) => { const s = minuteBarStart({ ts: at(text) }, V); return s === undefined ? undefined : hm(s); };
  assert.deepEqual(['2026-12-14T21:00:30', '2026-12-15T03:59:59', '2026-12-15T04:00:00', '2026-12-15T09:29:59', '2026-12-15T09:30:00', '2026-12-15T16:00:00', '2026-12-15T20:03:00', '2026-12-15T20:30:00'].map(start),
    ['2026-12-14T21:00', '2026-12-15T03:59', '2026-12-15T04:00', '2026-12-15T09:29', '2026-12-15T09:30', '2026-12-15T16:00', '2026-12-15T19:59', undefined]);
});

test('商品：一股一個單位、USD、不從參考價推除權息、沒有漲跌停；代號可以帶點與 -', () => {
  for (const kind of ['stock', 'etf'] as const) assert.deepEqual(kindRules(V, kind), { lotSize: 1, tickRule: 'us-stock', corporateActions: false, priceLimit: false });
  assert.equal(kindRules(V, 'future'), undefined);
  assert.deepEqual([marketOf(V).rules.currency, marketOf(V).rules.venues], ['USD', ['US']], '市場代碼只有一個，不照交易所分');
  assert.deepEqual(['US:SPY', 'US:ABC.B', 'US:ABC-PA', 'US:ABC/B', 'US:ABC B'].map(isValidInstrument), [true, true, true, false, false]);
});

test('價格存 4 位、多的四捨五入；1 美元以上跳 0.01、以下 0.0001；落在中間不警告，看不懂的照樣警告', () => {
  const rule = tickRule('us-stock');
  assert.deepEqual([9999, 10000, 6_000_000].map((p) => tickSize(rule, p)), [1, 100, 100]);
  const cases = [['600.12', 6_001_200], ['600.123456', 6_001_235], ['600.12344', 6_001_234], [600.123456, 6_001_235], ['0.5001', 5001]] as const;
  for (const [input, value] of cases) assert.deepEqual(normalizePrice(input, rule), { value, warnings: [] }, String(input));
  assert.deepEqual([0.00004, '0.00004', 0].map((p) => normalizePrice(p, rule)), [{ warnings: [] }, { warnings: [] }, { warnings: [] }], '不到最小的一位：沒有價格，不是跌到 0 元');
  assert.deepEqual(normalizePrice('abc', rule).warnings.map((w) => w.code), ['price.invalid']);
  // 台股照舊：不在升降單位上、小數太多都警告
  assert.deepEqual(normalizePrice('48.3512', tickRule('tw-stock')).warnings.map((w) => w.code), ['price.precision']);
  assert.deepEqual(normalizePrice('48.32', tickRule('tw-stock')).warnings.map((w) => w.code), ['price.offTick']);
});

test('畫面寫 2 位，第 3、4 位不是 0 才寫；2 位以下的市場照舊', () => {
  assert.deepEqual([6_001_200, 6_000_000, 6_001_230, 6_001_234, 6_000_050, 5001, -5000, 0].map((v) => formatPrice(v, 4)), ['600.12', '600.00', '600.123', '600.1234', '600.005', '0.5001', '-0.50', '0.00']);
  assert.deepEqual([formatPrice(105000, 2), formatPrice(23000, 0), formatPrice(50, 1)], ['1050.00', '23000', '5.0']);
});

test('來源標的時段：晚到 15 分鐘、早到 1 分鐘以內照它；差太多、不認得、沒標的照時間', () => {
  const cases = [
    ['2026-12-15T16:00:03', 'regular', 'regular', '15:59'], // 收盤那一筆
    ['2026-12-15T16:14:59', 'regular', 'regular', '15:59'],
    ['2026-12-15T16:15:00', 'regular', 'post', '16:15'],
    ['2026-12-15T09:29:00', 'regular', 'regular', '09:30'], // 併進第一根
    ['2026-12-15T09:28:59', 'regular', 'pre', '09:28'],
    ['2026-12-15T16:00:03', undefined, 'post', '16:00'],
    ['2026-12-15T16:00:03', 'whatever', 'post', '16:00'],
    ['2026-12-15T12:00:00', 'post', 'regular', '12:00'],
    ['2026-12-15T09:30:01', 'pre', 'pre', '09:29'],
    ['2026-12-15T20:05:00', 'post', 'post', '19:59'],
    ['2026-12-15T20:05:00', undefined, undefined, undefined],
  ] as const;
  for (const [text, marketSession, id, bar] of cases) {
    const trade = { ts: at(text), ...(marketSession === undefined ? {} : { marketSession }) };
    const start = minuteBarOf(trade, days)?.start;
    assert.deepEqual([days.place(trade)?.id, start && hm(start).slice(11)], [id, bar], `${text} ${marketSession}`);
  }
  assert.equal(days.place({ ts: at('2026-12-15T20:59:30'), marketSession: 'overnight' })?.tradingDay, '2026-12-16', '夜盤早到的算隔天');
});

test('算進日 K 的只有正規盤：regular 那一段、日 K 的合併；沒有盤外的市場是每一段', () => {
  assert.deepEqual(days.regular('2026-12-15').map((s) => s.id), ['regular']);
  assert.deepEqual(days.regular('2026-12-24').map((s) => hm(s.end)), ['2026-12-24T13:00']);
  assert.equal(days.hasExtended, true);
  const nite = marketDays('NITE');
  assert.deepEqual([nite.hasExtended, nite.regular('2026-12-15').map((s) => s.id)], [false, ['night', 'day']]);
  // 換過休市日（refresh）之後不沿用舊的
  let closed: string[] = [];
  const own = createMarketDays(V, (day) => !closed.includes(day));
  const before = own.regular('2026-12-15');
  closed = ['2026-12-14'];
  own.refresh();
  assert.notEqual(own.regular('2026-12-15'), before);
  const bar = (text: string, price: number): Bar => ({ type: 'bar', v: 0, instrument: 'US:SPY', source: 'sim', ts: at(text), interval: '1m', start: at(text), tradingDay: '2026-12-15', open: price, high: price + 1, low: price - 1, close: price, volume: 1, final: true });
  const bars = [bar('2026-12-14T22:00:00', 900), bar('2026-12-15T08:00:00', 100), bar('2026-12-15T09:30:00', 500), bar('2026-12-15T15:59:00', 510), bar('2026-12-15T16:00:00', 990)];
  assert.deepEqual(mergeBars(bars, '1d').map((b) => [b.tradingDay, b.open, b.high, b.low, b.close, b.volume]), [['2026-12-15', 500, 511, 499, 510, 2]]);
  assert.equal(mergeBars(bars.slice(0, 2), '1d').length, 0, '只有盤外的不出一根日 K');
  assert.equal(mergeBars(bars, '60m').length, 5, '分鐘週期照樣有盤外的');
});

test('送裝置的量：整個市場的清單留在伺服器、買賣價每秒最多送 4 次、只有一檔、逐筆不是全部；台股、台指期沒有這幾項', () => {
  assert.deepEqual([marketOf(V).rules.listing, marketOf(V).rules.booksPerSecond, marketOf(V).rules.bookLevels, marketOf(V).rules.partialTrades], ['search', 4, 1, true]);
  for (const venue of ['TWSE', 'TPEX', 'SIM', 'TAIFEX']) assert.deepEqual([marketOf(venue).rules.listing, marketOf(venue).rules.booksPerSecond, marketOf(venue).rules.bookLevels, marketOf(venue).rules.partialTrades], [undefined, undefined, undefined, undefined], venue);
});
