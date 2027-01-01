// 每股股利、換發率、報酬指數的讀法（docs/tasks/trade-analysis.md 第 1 段）。形狀照 2026-12-30 看到的官方回應，代號與數字是虛構的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ETF_PAYOUTS, FORECAST_TABLES, FormatError, matchesReference, noticeDates, SHARE_TABLES, TOTAL_RETURN } from '../src/index.ts';

const table = (id: string) => SHARE_TABLES.find((t) => t.id === id)!;
const bodies = (id: string, body: unknown) => table(id).parse(body).map((r) => r.body);

const EX = ['資料日期', '股票代號', '股票名稱', '除權息前收盤價', '除權息參考價', '權值+息值', '權/息', '詳細資料'];
const ex = (...rows: [kind: string, total: string][]) => ({ stat: 'OK', fields: EX, data: rows.map(([kind, total]) => ['115年07月01日', '0000', '甲', '1,024.00', '1,023.20', total, kind, '0000,20260701']) });

test('證交所的結果：只除息的合計就是現金；有除權的要看明細，還沒看到以前不當成 0', () => {
  assert.deepEqual(table('twse.dividend').parse(ex(['息', '1,000.800000'])), [{ code: '0000', day: '2026-07-01', body: { cash: '1000.8' } }]);
  assert.deepEqual(bodies('twse.dividend', ex(['權息', '2.500125'], ['權', '0.5'], ['息', '-'])), [
    { cash: null, stock: null, total: '2.500125', detail: '0000,20260701' }, { stock: null, total: '0.5', detail: '0000,20260701' }, { cash: null },
  ]);
  assert.throws(() => bodies('twse.dividend', ex(['股', '1'])), FormatError);
  assert.throws(() => bodies('twse.dividend', { ...ex(['息', '1']), fields: EX.filter((f) => f !== '權值+息值') }), FormatError);
  assert.throws(() => bodies('twse.dividend', { stat: 'OK', data: ex(['息', '1']).data }), /沒有欄位名稱/);
  const bad = ex(['息', '1']);
  bad.data[0]![0] = '不是日期';
  assert.throws(() => bodies('twse.dividend', bad), FormatError);
  assert.deepEqual(bodies('twse.dividend', { stat: '很抱歉，沒有符合條件的資料!' }), []);
});

test('除權息的明細頁：每千股換成每股；現金增資另外標；沒有資料、三樣都是 0 的是沒有答案', () => {
  const { detail } = table('twse.dividend');
  const page = (cash: string, stock: string, rights = '0 股', per = '0.00000000 股', price = '0 元／股') => ({ stat: 'ok', fields: ['股票代號', '股票名稱', '(每股配發現金股利)除息', '(增資配股) 除權', 'A. 按普通股股東持股比例每千股無償配股', 'B. 員工紅利轉增資', 'C. (有償) 現金增資', '每股認購金額', 'a. 公開承銷', 'b. 員工認購', ' c. 原股東認購', '按股東持股比例每千股認購'], data: [['0000  ', '甲  ', cash, '', stock, '0 股', rights, price, '0 股', '0 股', '0 股', per]] });
  assert.match(detail!.request('0000,20260701').url, /TWT49UDetail\?STK_NO=0000&T1=20260701&response=json$/);
  assert.deepEqual([page('1.500125 元／股', '20 股'), page('0 元／股', '1,000 股'), page('0 元／股', '199.99990001 股', '0 股'), page('0.5 元／股', '0 股', '7,000,000 股', '100.5 股'), page('0 元／股', '0 股', '7,000,000 股', '1,411.71686499 股', '22.50 元／股'), page('0 元／股', '0 股'), { stat: '無相關資料' }].map((b) => detail!.parse(b)), [
    { cash: '1.500125', stock: '0.02' }, { stock: '1' }, { stock: '0.19999990001' }, { cash: '0.5', rights: true, rightsPrice: null, rightsRatio: '0.1005' }, { rights: true, rightsPrice: '22.5', rightsRatio: '1.41171686499' }, undefined, undefined,
  ]);
  // 只多存起來的兩格：改了欄名不能讓別的數字也收不到；也不寫成「官方沒有」，之後才會再問。
  const renamed = page('0.5 元／股', '0 股', '7 股', '100 股', '20 元／股');
  renamed.fields = renamed.fields.map((f) => (/認購金額|每千股認購/.test(f) ? '別的' : f));
  assert.deepEqual(detail!.parse(renamed), { cash: '0.5', rights: true });
});

test('減資：證交所看明細頁，彌補虧損的沒有退還；讀不到換發率的沒有答案', () => {
  const list = { stat: 'OK', fields: ['恢復買賣日期', '股票代號', '名稱', '停止買賣前收盤價格', '恢復買賣參考價', '減資原因', '詳細資料'], data: [['115/01/12', '0000', '甲', '12.00', '20.00', '彌補虧損', '0000,20260112'], ['115/01/13', '000001', '乙', '50', '60', '退還股款', '000001,20260113']] };
  assert.deepEqual(bodies('twse.reduction', list), [{ ratio: null, prev: '12', ref: '20', detail: '0000,20260112' }, { ratio: null, refund: null, prev: '50', ref: '60', detail: '000001,20260113' }]);
  const { detail } = table('twse.reduction');
  const page = (kept: string, refund: string) => ({ stat: 'OK', fields: ['股票代號', '名稱', '停止買賣日期', '每壹仟股換發新股票', '每股退還股款'], data: [['0000', '甲', '114/12/31', kept, refund]] });
  assert.match(detail!.request('0000,20260112').url, /TWTAVUDetail\?STK_NO=0000&FILE_DATE=20260112&/);
  assert.deepEqual([page('600.00000000 股', '0 元/股'), page('512.5 股', '4.25 元/股'), page('NA', 'NA')].map((b) => detail!.parse(b)), [{ ratio: '0.6' }, { ratio: '0.5125', refund: '4.25' }, undefined]);
});

const TPEX_EX = ['除權息日期', '代號', '名稱', '權/息', '現金股利', '每仟股無償配股', '現金增資股數'];
test('櫃買的結果：權值與息值分開；早年多一欄，照欄名找', () => {
  const rows = [['97/07/04', '000001', '甲  ', '除權息', '1.00000000', '100.00000000', '0'], ['97/07/05', '000002', '乙', '除權', '0.00000000', '0.00000000', '7000000'], ['97/07/06', '000003', '丙', '除權息', '0.00000000', '0.00000000', '0']];
  const expected = [{ cash: '1', stock: '0.1' }, { rights: true }, { cash: null, stock: null }];
  assert.deepEqual(bodies('tpex.dividend', { stat: 'ok', tables: [{ fields: TPEX_EX, data: rows }] }), expected);
  const priced = { fields: [...TPEX_EX, '現金增資認購價', '公開承銷股數', '員工認購股數', '原股東認購股數', '按持股比例仟股認購'], data: rows.map((r) => [...r, '22.00', '1', '2', '3', r[6] === '0' ? '0.00000000' : '411.71686499']) };
  assert.deepEqual(bodies('tpex.dividend', { stat: 'ok', tables: [priced] }), [expected[0], { rights: true, rightsPrice: '22', rightsRatio: '0.41171686499' }, expected[2]]);
  const wider = (row: string[]) => [...row.slice(0, 4), 'x', ...row.slice(4)];
  assert.deepEqual(bodies('tpex.dividend', { stat: 'ok', tables: [{ fields: wider(TPEX_EX), data: rows.map(wider) }] }), expected);
  assert.throws(() => bodies('tpex.dividend', { stat: 'ok', tables: [{ fields: TPEX_EX.slice(0, 6), data: rows }] }), /現金增資/);
});

test('櫃買的減資與變更面額：數字在一段 HTML 裡', () => {
  const html = (items: Record<string, string>) => `<table>${Object.entries(items).map(([k, v]) => `<tr><th>${k}:</th><td>${v}</td></tr>`).join('')}</table>`;
  const page = (...details: string[]) => ({ stat: 'ok', tables: [{ fields: ['恢復買賣日期', '股票代號', '名稱', '最後交易日之收盤價格', '減資恢復買賣開始日參考價格', '詳細資料'], data: details.map((d) => ['1150112', '0000', '甲', '1,010.00', '20.5', d]) }] });
  assert.deepEqual(bodies('tpex.reduction', page(
    html({ 每壹仟股換發新股票: '600.00000000&nbsp股', 每股退還股款: '0.00000000&nbsp元/股', 現金增資配股率: 'NA' }), html({ 每壹仟股換發新股票: '1,512.50000000&nbsp股', 每股退還股款: '4.25&nbsp元/股' }),
    html({ 每壹仟股換發新股票: '600&nbsp股', 每股退還股款: '0&nbsp元/股', 現金增資配股率: '0.2' }), '改版了')), [{ ratio: '0.6' }, { ratio: '1.5125', refund: '4.25' }, { ratio: '0.6', rights: true }, { ratio: null, refund: null }].map((b) => ({ ...b, prev: '1010', ref: '20.5' })));
  assert.deepEqual(bodies('tpex.parValue', page(html({ 變更股票面額換股率: '10.00000000' }), 'x')), [{ ratio: '10', prev: '1010', ref: '20.5' }, { ratio: null, prev: '1010', ref: '20.5' }]);
});

test('分割、反分割沒有寫換發率：兩個價格剛好差整數倍才認', () => {
  const rows = (...prices: [string, string][]) => ({ stat: 'OK', fields: ['恢復買賣日', '代號', '名稱', '種類', '停止買賣前收盤價', '恢復買賣參考價'], data: prices.map(([a, b]) => ['114/06/18', '0000', '甲', '分割', a, b]) });
  assert.deepEqual(bodies('twse.etfSplit', rows(['200.02', '50.01'], ['4.01', '28.07'], ['50.00', '40.00'], ['50.00', '12.54'], ['0.30', '0.01'], ['--', '1'])).map((b) => b.ratio), ['4', String(1 / 7), null, null, null, null]);
});

test('預告：還沒公告的是空的、「尚未公告」、0，都不當成 0；只有現金增資的不寫配股', () => {
  const [twse, tpex] = FORECAST_TABLES;
  const a = (kind: string, cash: string, stock = '', rights = '') => ({ Date: '1160107', Code: '0000', Name: '甲', Exdividend: kind, StockDividendRatio: stock, SubscriptionRatio: rights, SubscriptionPricePerShare: '尚未公告', CashDividend: cash });
  assert.deepEqual(twse!.parse([a('息', ''), a('息', '3.500000'), a('權', '0', '', '0.04'), a('權息', '1', '0.05')]).map((r) => [r.day, r.body]), [
    ['2027-01-07', { cash: null }], ['2027-01-07', { cash: '3.5' }], ['2027-01-07', { rights: true }], ['2027-01-07', { cash: '1', stock: '0.05' }],
  ]);
  const b = (kind: string, cash: string) => ({ ExRrightsExDividendDate: '1160106', SecuritiesCompanyCode: '000001', ExRrightsExDividend: kind, StockDividendRatio: '0.00000000', SubscriptionRatioToNewSharesIssued: '0.00000000', CashDividend: cash });
  assert.deepEqual(tpex!.parse([b('除息', '尚未公告'), b('除權', '0.00000000')]).map((r) => r.body), [{ cash: null }, { stock: null }]);
  const { CashDividend: _, ...short } = b('除息', '1');
  for (const body of [[short], [null], { stat: 'OK' }, [{ ...b('除息', '1'), SecuritiesCompanyCode: '' }]]) assert.throws(() => tpex!.parse(body), FormatError);
});

test('ETF 的收益分配換成公告的樣子：除息日與發放日讀得回來', () => {
  const body = { status: 'ok', fields: ['證券代號', '證券簡稱', '除息交易日', '收益分配基準日', '收益分配發放日', '收益分配金額 (每1受益權益單位)'], data: [['0000A', '甲', '116年01月07日', '116年01月13日', '116年02月02日', null]] };
  const [notice] = ETF_PAYOUTS.parse(body);
  assert.deepEqual([notice!.code, notice!.day, noticeDates(notice!)], ['0000A', '2027-01-07', { exDay: '2027-01-07', payDay: '2027-02-02' }]);
  assert.throws(() => ETF_PAYOUTS.parse({ ...body, fields: body.fields.filter((f) => f !== '收益分配發放日') }), FormatError);
});

test('報酬指數：網頁的一個月與 OpenAPI 的當月，讀出來一樣', () => {
  assert.deepEqual(TOTAL_RETURN.parse({ stat: 'OK', fields: ['日期', '指數'], data: [[' 92/01/02', '10,000.56'], ['115/12/01', '20,000.40']] }), [{ day: '2003-01-02', value: '10000.56' }, { day: '2026-12-01', value: '20000.4' }]);
  assert.deepEqual(TOTAL_RETURN.parse([{ Date: '1151201', TAIEXTotalReturnIndex: '20000.40' }]), [{ day: '2026-12-01', value: '20000.4' }]);
  for (const body of [[{ Date: '1151201', 別的: '1' }], { stat: 'OK', data: [['115/12/01', '--']] }, [{ Date: '1151201', TAIEXTotalReturnIndex: '0' }]]) assert.throws(() => TOTAL_RETURN.parse(body), FormatError);
  assert.match(TOTAL_RETURN.month('2003-01').url, /date=20030101&/);
});

test('參考價的寫法：證交所捨去到分，櫃買四捨五入；分割除不盡也認得', () => {
  assert.deepEqual([[66.6666, 66.66], [66.6666, 66.67], [66.6622, 66.66], [66.68, 66.66], [66.64, 66.66]].map(([exact, ref]) => [matchesReference('TWSE', exact!, ref!), matchesReference('TPEX', exact!, ref!)]),
    [[true, false], [true, true], [true, true], [false, false], [false, false]]);
  const page = (ref: string) => [['114/06/18', '0000', '甲', '分割', '200.00', ref]];
  const fields = ['恢復買賣日', '代號', '名稱', '種類', '停止買賣前收盤價', '恢復買賣參考價'];
  assert.deepEqual(bodies('twse.etfSplit', { stat: 'OK', fields, data: page('66.66') })[0]!.ratio, '3');
  assert.deepEqual(bodies('tpex.etfSplit', { stat: 'ok', tables: [{ fields, data: page('66.66') }] })[0]!.ratio, null);
});

test('櫃買從哪天起才有資料：更早的不拿來問', () => {
  assert.deepEqual(['tpex.dividend', 'tpex.reduction'].map((id) => table(id).earliest), ['2007-12-17', '2013-01-01']);
});
