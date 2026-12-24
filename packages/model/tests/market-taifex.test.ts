// 期貨市場模組（modules/market-taifex，台指期第 2 段）：夜盤、換日、休市日前後、結算日照期交所的規則算。
// 預期值的來源：docs/references/taifex/README.md（期交所的問答與公告、期貨行事曆的搜尋摘錄），不是從說明書算回來的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, barsFromTrades, installedMarkets, kindRules, localTextToMicros, marketDays, marketOf, mergeBars, microsToLocalText, minuteBarStart, tickRule, venueSchedule, weekday } from '@istock/model';
import type { Bar, Trade } from '@istock/model';

const V = 'TAIFEX';
const days = marketDays(V);
const at = (text: string) => localTextToMicros(text, V);
const hm = (ts: number) => microsToLocalText(ts, V).slice(0, 16);
const closedOf = (id: string) => installedMarkets().find((m) => m.rules.id === id)!.rules.holidays!;

test('換日與跨午夜：15:00 換到下一個交易日，午夜前後是同一天，05:00 收', () => {
  // 時間、現在的交易日、成交算哪一天（不在時段裡是 undefined）、階段
  const cases = [
    ['2026-12-01T13:44:59', '2026-12-01', '2026-12-01', 'continuous'],
    ['2026-12-01T13:45:00', '2026-12-01', '2026-12-01', 'closed'], // 剛好在收盤那一刻的，併進最後一根
    ['2026-12-01T13:50:00', '2026-12-01', undefined, 'closed'],
    ['2026-12-01T14:49:59', '2026-12-01', undefined, 'closed'],
    ['2026-12-01T14:50:00', '2026-12-01', undefined, 'openingAuction'],
    ['2026-12-01T14:59:59', '2026-12-01', undefined, 'openingAuction'],
    ['2026-12-01T15:00:00', '2026-12-02', '2026-12-02', 'continuous'],
    ['2026-12-01T15:01:00', '2026-12-02', '2026-12-02', 'continuous'],
    ['2026-12-01T23:59:59', '2026-12-02', '2026-12-02', 'continuous'],
    ['2026-12-02T00:00:00', '2026-12-02', '2026-12-02', 'continuous'],
    ['2026-12-02T04:59:59', '2026-12-02', '2026-12-02', 'continuous'],
    ['2026-12-02T05:00:00', '2026-12-02', '2026-12-02', 'closed'],
    ['2026-12-02T05:05:00', '2026-12-02', undefined, 'closed'],
    ['2026-12-02T08:30:00', '2026-12-02', undefined, 'openingAuction'],
    ['2026-12-02T08:45:00', '2026-12-02', '2026-12-02', 'continuous'],
  ] as const;
  for (const [text, current, belongs, phase] of cases) assert.deepEqual([days.current(at(text)), days.at(at(text))?.tradingDay, days.phase(at(text))], [current, belongs, phase], text);
});

test('休市日前一天的夜盤照開，算進休市之後的第一個交易日；休市日當天晚上沒有夜盤', () => {
  const cases = [
    ['2026-12-04T20:00:00', '2026-12-07'], // 星期五晚上
    ['2026-12-05T04:59:00', '2026-12-07'], // 星期六凌晨
    ['2026-12-05T15:00:00', undefined], ['2026-12-06T15:00:00', undefined], // 星期六、日晚上
    ['2026-12-24T15:00:00', '2026-12-28'], // 12/25 行憲紀念日
    ['2026-12-25T15:00:00', undefined],
    ['2026-02-11T15:00:00', '2026-02-23'], ['2026-02-12T04:59:59', '2026-02-23'], // 封關日的夜盤 → 開紅盤
    ['2026-02-12T15:00:00', undefined], ['2026-02-22T15:00:00', undefined],
    ['2027-02-01T15:00:00', '2027-02-11'], ['2027-02-02T15:00:00', undefined], ['2027-02-10T15:00:00', undefined],
    ['2026-07-09T21:00:00', '2026-07-13'], ['2026-07-10T15:00:00', undefined], // 巴威颱風：7/10 星期五臨時休市
    ['2026-10-22T21:00:00', '2026-10-27'], ['2026-10-23T15:00:00', undefined], ['2026-10-26T15:00:00', undefined], // 薔琵颱風接著補假
  ] as const;
  for (const [text, day] of cases) assert.equal(days.at(at(text))?.tradingDay, day, text);
  assert.deepEqual(days.sessions('2026-02-23').map((s) => [s.id, hm(s.start), hm(s.end)]), [['night', '2026-02-11T15:00', '2026-02-12T05:00'], ['day', '2026-02-23T08:45', '2026-02-23T13:45']]);
  assert.deepEqual(venueSchedule(V).sessions('2026-12-25'), []);
  // 2/11 晚上就換到開紅盤那一天，整個春節都是它。
  for (const text of ['2026-02-11T15:00:00', '2026-02-16T12:00:00', '2026-02-23T13:00:00']) assert.equal(days.current(at(text)), '2026-02-23', text);
});

test('休市日表：2026、2027 年和台股同一份日子（每年兩個模組都要更新），全年 241、242 個交易日', () => {
  const [taifex, tw] = [closedOf('taifex'), closedOf('tw')];
  assert.deepEqual([taifex.years, taifex.closed.map((c) => c.day)], [tw.years, tw.closed.map((c) => c.day)]);
  const count = (year: number) => { let n = 0; for (let day = `${year}-01-01`; day <= `${year}-12-31`; day = addDays(day, 1)) if (days.isOpen(day)) n++; return n; };
  assert.deepEqual([count(2026), count(2027)], [241, 242]);
});

/** 第三個星期三，休市就順延到下一個交易日。 */
function settlementDay(month: string): string {
  let day = `${month}-01`;
  while (weekday(day) !== 3) day = addDays(day, 1);
  day = addDays(day, 14);
  return days.isOpen(day) ? day : days.next(day);
}

test('結算日：照期貨行事曆公布的日子；那天 15:00 起是新的月份、新的交易日', () => {
  const published = {
    2026: ['01-21', '02-23', '03-18', '04-15', '05-20', '06-17', '07-15', '08-19', '09-16', '10-21', '11-18', '12-16'],
    2027: ['01-20', '02-17', '03-17', '04-21', '05-19', '06-16', '07-21', '08-18', '09-16', '10-20', '11-17', '12-15'],
  };
  for (const [year, list] of Object.entries(published)) {
    assert.deepEqual(list.map((d) => settlementDay(`${year}-${d.slice(0, 2)}`)), list.map((d) => `${year}-${d}`));
  }
  // 舊月份最後能成交的那一刻（13:30）算結算日，15:00 的第一筆（新月份）算下一個交易日。
  assert.equal(days.at(at('2026-12-16T13:29:59'))?.tradingDay, '2026-12-16');
  assert.equal(days.at(at('2026-12-16T15:00:00'))?.tradingDay, '2026-12-17');
  assert.equal(days.at(at('2027-09-16T15:00:00'))?.tradingDay, '2027-09-17');
});

test('一口、一點 200 元、跳動 1 點、整數；參考價是結算價，不算除權息', () => {
  assert.deepEqual(kindRules(V, 'future'), { lotSize: 1, tickRule: 'taifex-tx', multiplier: 200, corporateActions: false, settlement: { week: 3, weekday: 3, close: '13:30' } });
  assert.deepEqual(tickRule('taifex-tx'), { name: 'taifex-tx', decimals: 0, bands: [{ from: 0, tick: 1 }] });
  assert.equal(kindRules(V, 'stock'), undefined);
});

test('K 棒：跨午夜接著切，收盤那一刻的併進前一根，兩段各自從開盤起算；日 K 一根含夜盤', () => {
  const trade = (text: string, price: number): Trade => ({ type: 'trade', v: 0, instrument: 'TAIFEX:TXFR1', source: 'test', ts: at(text), price, size: 1, side: 'unknown' });
  assert.equal(minuteBarStart(trade('2026-12-01T14:55:00', 1), V), undefined, '收單期間的不進 K 棒');
  const bars = barsFromTrades([
    trade('2026-12-24T15:00:00', 100), trade('2026-12-24T23:59:59', 130), trade('2026-12-25T00:00:00', 125), trade('2026-12-25T05:00:00', 90),
    trade('2026-12-28T08:45:00', 95), trade('2026-12-28T13:45:00', 110),
  ], { instrument: 'TAIFEX:TXFR1', priceDecimals: 0 });
  assert.deepEqual(bars.map((b) => hm(b.start)), ['2026-12-24T15:00', '2026-12-24T23:59', '2026-12-25T00:00', '2026-12-25T04:59', '2026-12-28T08:45', '2026-12-28T13:44']);
  assert.ok(bars.every((b) => b.tradingDay === '2026-12-28'));
  assert.deepEqual(mergeBars(bars, '60m').map((b) => hm(b.start)), ['2026-12-24T15:00', '2026-12-24T23:00', '2026-12-25T00:00', '2026-12-25T04:00', '2026-12-28T08:45', '2026-12-28T12:45']);
  assert.deepEqual(mergeBars(bars, '1d').map((b) => [hm(b.start), b.open, b.high, b.low, b.close, b.volume]), [['2026-12-28T00:00', 100, 130, 90, 110, 6]]);
});

test('合 K 棒照每一根自己的交易日：臨時休市前一晚的夜盤，伺服器說算進再下一天，裝置合出來的一樣', () => {
  // 12-02 臨時休市（規則表上沒有）：12-01 晚上的夜盤與 12-03 的日盤是同一天
  const bar = (text: string, close: number): Bar => ({ type: 'bar', v: 0, instrument: 'TAIFEX:TXFR1', source: 'test', ts: at(text), interval: '1m', start: at(text), tradingDay: '2026-12-03', open: close, high: close, low: close, close, volume: 1, final: true });
  const bars = [bar('2026-12-01T15:00:00', 100), bar('2026-12-02T00:00:00', 120), bar('2026-12-03T08:45:00', 90)];
  assert.deepEqual(mergeBars(bars, '60m').map((b) => [hm(b.start), b.tradingDay]), [['2026-12-01T15:00', '2026-12-03'], ['2026-12-02T00:00', '2026-12-03'], ['2026-12-03T08:45', '2026-12-03']]);
  assert.deepEqual(mergeBars(bars, '1d').map((b) => [hm(b.start), b.tradingDay, b.open, b.high, b.low, b.close]), [['2026-12-03T00:00', '2026-12-03', 100, 120, 90, 90]]);
});

test('時段的名稱寫在說明書裡（畫面上的「夜盤」「日盤」）', () => {
  assert.deepEqual(marketOf(V).sessions.map((s) => s.title), ['夜盤', '日盤']);
});
