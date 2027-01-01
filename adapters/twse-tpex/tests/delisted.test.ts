// 下市、下櫃的清單（docs/tasks/twse-tpex-adapter.md 3.11）。回應照官方的格式改寫，公司與日期都是虛構的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DELISTED_TABLES, FormatError, listedSpans } from '../src/index.ts';
import type { DelistedTable } from '../src/index.ts';

const [TWSE, TPEX] = DELISTED_TABLES as readonly [DelistedTable, DelistedTable];
const fields = ['股票代號', '公司名稱', '終止上櫃日期', '終止上櫃原因', '公司資料網址'];
const tpex = (data: unknown[][], totalCount: unknown = data.length, names: unknown = fields) => ({ date: 'ALL', stat: 'ok', tables: [{ fields: names, data, totalCount }] });

test('兩個市場各一次拿整份，請求裡只有固定的條件，沒有代號', () => {
  assert.deepEqual([TWSE.venue, TWSE.site, TWSE.request], ['TWSE', 'TWSE-OPENAPI', { url: 'https://openapi.twse.com.tw/v1/company/suspendListingCsvAndHtml' }]);
  assert.deepEqual([TPEX.venue, TPEX.site, TPEX.request.url, TPEX.request.form], ['TPEX', 'TPEX', 'https://www.tpex.org.tw/www/zh-tw/company/deListed',
    { date: 'ALL', code: '', reason: '', 'paging-offset': '0', 'paging-size': '5000', response: 'json' }]);
});

test('兩種日期寫法、前後的空白、名稱的「股份有限公司」；還沒到的日子照收', () => {
  assert.deepEqual(TWSE.parse([{ DelistingDate: '115/12/31', Company: '虛構一', Code: '9101' }, { DelistingDate: '097/09/01', Company: '虛構-DR', Code: '910199' }]),
    [{ code: '9101', name: '虛構一', day: '2026-12-31' }, { code: '910199', name: '虛構-DR', day: '2008-09-01' }]);
  assert.deepEqual(TPEX.parse(tpex([['9102 ', '虛構二股份有限公司', '114-02-03', '', ''], ['9103', '虛構三', '81-10-27', '', '']])),
    [{ code: '9102', name: '虛構二', day: '2025-02-03' }, { code: '9103', name: '虛構三', day: '1992-10-27' }]);
});

test('整份不收：一列都沒有、不是清單、少一欄、有一列看不懂、櫃買的筆數和它說的不合', () => {
  const good = { DelistingDate: '115/12/31', Company: '虛構一', Code: '9101' };
  for (const body of [[], null, {}, 'x', [null], [good, { ...good, Code: '9 1' }], [good, { ...good, DelistingDate: '--' }], [good, { ...good, Company: '' }], [{ ...good, Code: undefined }]]) assert.throws(() => TWSE.parse(body), FormatError, JSON.stringify(body));
  const row = ['9102', '虛構二', '114-02-03', '', ''];
  for (const body of [tpex([]), null, { stat: 'error' }, tpex([row], 2), tpex([row], null), tpex([row], 1, fields.slice(1)), tpex([row], 1, null), tpex([row, ['', '虛構', '114-02-03']])]) assert.throws(() => TPEX.parse(body), FormatError, JSON.stringify(body));
});

test('同一個代號好幾列：照終止的日子排，不管是哪一張表、表上的順序', () => {
  const spans = listedSpans({ TWSE: [{ code: '9101', name: '乙', day: '2020-01-02' }], TPEX: [{ code: '9101', name: '丙', day: '2024-05-06' }, { code: '9101', name: '甲', day: '2010-03-04' }, { code: '9102', name: '丁', day: '2011-01-01' }] });
  assert.deepEqual(spans.get('9101'), [{ venue: 'TPEX', name: '甲', until: '2010-03-04' }, { venue: 'TWSE', name: '乙', until: '2020-01-02' }, { venue: 'TPEX', name: '丙', until: '2024-05-06' }]);
  assert.deepEqual([...spans.keys()].sort(), ['9101', '9102']);
});
