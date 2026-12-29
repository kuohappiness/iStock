// E-1、E-2：每一種表用編的回應（照 references 的形狀，代號是 0000 開頭的自編代號，價格是編的）轉出的事件和答案一樣；格式變了整份不收。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FormatError, parseDate, parsePrice, parseReport, REPORTS, requestFor } from '../src/index.ts';
import type { Report } from '../src/index.ts';

const report = (id: string): Report => {
  const r = REPORTS.find((x) => x.id === id);
  assert.ok(r, id);
  return r;
};

test('日期：民國年的三種寫法與西元年都看得懂；看不懂的回 undefined', () => {
  assert.equal(parseDate('115年01月02日'), '2026-01-02');
  assert.equal(parseDate('115/1/2'), '2026-01-02');
  assert.equal(parseDate('1150102'), '2026-01-02');
  assert.equal(parseDate('2026/01/02'), '2026-01-02');
  assert.equal(parseDate(' 93/02/11 '), '2004-02-11');
  for (const bad of ['', '115/13/01', 'abc', '11501', 20260102, null]) assert.equal(parseDate(bad), undefined, String(bad));
});

test('價格：照字面換成整數，千分位與多的 0 去掉；--、負數、0、不在小數位數上的不收', () => {
  assert.equal(parsePrice('1,234.50', 2), 123450);
  assert.equal(parsePrice('12.3400', 2), 1234);
  assert.equal(parsePrice('7', 2), 700);
  assert.equal(parsePrice(' 0.05 ', 2), 5);
  for (const bad of ['--', '', '-1.00', '0.00', '12.345', 'X', null]) assert.equal(parsePrice(bad, 2), undefined, String(bad));
});

test('請求：證交所用 GET 與 yyyymmdd，櫃買用 POST 表單與 yyyy/mm/dd，只送日期與 response', () => {
  assert.deepEqual(requestFor(report('twse.dividend'), '2026-01-01', '2026-12-31'), { url: 'https://www.twse.com.tw/rwd/zh/exRight/TWT49U?startDate=20260101&endDate=20261231&response=json' });
  assert.deepEqual(requestFor(report('tpex.reduction'), '2026-01-01', '2026-12-31'), { url: 'https://www.tpex.org.tw/www/zh-tw/bulletin/revivt', form: { startDate: '2026/01/01', endDate: '2026/12/31', response: 'json' } });
});

const twseFields = ['資料日期', '股票代號', '股票名稱', '除權息前收盤價', '除權息參考價', '權值+息值'];

test('E-1 證交所除權息表：每一列的日期、代號、兩個價格、種類對；價格看不懂的那列不收、記下是哪一檔哪一天', () => {
  const body = {
    stat: 'OK', fields: twseFields,
    data: [
      ['115年07月15日', '000011', '甲', '1,050.00', '1,000.00', '50.00'],
      ['115年07月16日', '000012', '乙', '--', '20.00', '1.00'],
    ],
  };
  assert.deepEqual(parseReport(report('twse.dividend'), body), {
    rows: [{ report: 'twse.dividend', venue: 'TWSE', code: '000011', tradingDay: '2026-07-15', prevClose: '1050.00', referencePrice: '1000.00', kind: 'dividend' }],
    skipped: [{ venue: 'TWSE', code: '000012', tradingDay: '2026-07-16' }],
  });
});

test('E-1 每一種表都讀得到第幾欄的價格（ETF 分割的證交所表多一欄「種類」）', () => {
  const cases: [string, unknown[]][] = [
    ['twse.reduction', ['115/03/02', '000013', '丙', '30.00', '60.00', '66.00']],
    ['twse.parValue', ['115/03/03', '000014', '丁', '500.00', '50.00', '55.00']],
    ['twse.etfSplit', ['115/03/04', '000015', '戊', '分割', '100.00', '25.00', '27.50']],
    ['tpex.dividend', ['115/03/05', '000016', '己', '40.00', '38.00', '41.80']],
    ['tpex.reduction', ['1150306', '000017', '庚', '12.00', '20.00', '22.00']],
    ['tpex.parValue', ['1150309', '000018', '辛', '200.00', '20.00', '22.00']],
    ['tpex.etfSplit', ['1150310', '000019', '壬', '80.00', '20.00', '22.00']],
    ['tpex.etfReverse', ['1150311', '000020', '癸', '5.00', '20.00', '22.00']],
  ];
  for (const [id, row] of cases) {
    const r = report(id);
    const body = r.venue === 'TWSE' ? { stat: 'OK', data: [row] } : { tables: [{ data: [row], totalCount: 1 }] };
    const { rows } = parseReport(r, body);
    assert.equal(rows.length, 1, id);
    const prev = String(row[r.prevCol]);
    const ref = String(row[r.refCol]);
    assert.deepEqual(rows[0], { report: id, venue: r.venue, code: String(row[1]), tradingDay: parseDate(row[0]), prevClose: prev, referencePrice: ref, ...(r.kind ? { kind: r.kind } : {}) }, id);
  }
});

test('查無資料：證交所的 stat、櫃買的空表都回空的，不算錯', () => {
  assert.deepEqual(parseReport(report('twse.reduction'), { stat: '很抱歉，沒有符合條件的資料!' }), { rows: [], skipped: [] });
  assert.deepEqual(parseReport(report('tpex.parValue'), { tables: [{ data: [], totalCount: 0 }] }), { rows: [], skipped: [] });
});

test('E-2 格式變了：欄位名稱對不上、少一欄、代號或日期看不懂、找不到資料表、不是物件、stat 是別的字，都整份丟 FormatError', () => {
  const r = report('twse.dividend');
  const bad: unknown[] = [
    { stat: 'OK', fields: ['資料日期', '股票代號', '股票名稱', '權值+息值', '除權息參考價'], data: [] },
    { stat: 'OK', data: [['115/01/02', '000011', '甲', '10.00']] },
    { stat: 'OK', data: [['115/01/02', '代號', '甲', '10.00', '9.00']] },
    { stat: 'OK', data: [['某天', '000011', '甲', '10.00', '9.00']] },
    { stat: 'OK', rows: [] },
    { stat: 'OK', data: ['115/01/02'] },
    [],
    'html',
    { stat: '查詢日期大於今日' },
  ];
  for (const body of bad) assert.throws(() => parseReport(r, body), FormatError, JSON.stringify(body));
  assert.throws(() => parseReport(report('tpex.dividend'), { tables: [] }), FormatError);
});
