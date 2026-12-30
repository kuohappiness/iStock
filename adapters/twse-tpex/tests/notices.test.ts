// 除權息公告的讀法（docs/tasks/trade-analysis.md 第 1 段）。公告是照官方的格式改寫的，公司、日期、金額都是虛構的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NoticeFeed } from '../src/index.ts';
import { FormatError, noticeDates, NOTICE_FEEDS, parseNotices } from '../src/index.ts';

const [TWSE, TPEX] = NOTICE_FEEDS as readonly [NoticeFeed, NoticeFeed];
const EX = '公告本公司訂定除息基準日相關事宜';
const form = (exDay: string, payDay: string) => ['1.董事會、股東會決議或公司決定日期:115/03/02', '2.除權、息類別（請填入「除權」、「除息」或「除權息」）:除息',
  '3.普通股發放股利種類及金額:', '普通股現金股利每股配發新臺幣1.5元。', `4.除權（息）交易日:${exDay}`, '5.最後過戶日:115/03/17', `12.普通股現金股利發放日期:${payDay}`,
  '13.現金股利之一部或全部是否以外幣發放(請填入「是」或「否」):否'].join('\r\n');
const twse = (code: string, subject: string, text: string, extra: Record<string, unknown> = {}) => ({ 出表日期: '1150303', 發言日期: '1150302', 發言時間: '70102', 公司代號: code, 公司名稱: '虛構', '主旨 ': subject, 符合條款: '第51款', 事實發生日: '1150302', 說明: text, ...extra });
const tpex = (code: string, subject: string, text: string) => ({ Date: '1150303', 發言日期: '1150302', 發言時間: '153000', SecuritiesCompanyCode: code, CompanyName: '虛構', 主旨: subject, 符合條款: '第14款', 事實發生日: '1150302', 說明: text });

test('兩個市場的欄位名稱不同，讀出來一樣：代號、發言日期時間、原文（換行統一）', () => {
  const r = parseNotices(TWSE, [twse('0000', EX, form('115/03/16', '115/04/15'))]);
  assert.deepEqual([r.rows, r.days, r.skipped], [1, ['2026-03-02'], 0]);
  const [n] = r.notices;
  assert.deepEqual([n!.venue, n!.code, n!.day, n!.time, n!.subject, n!.clause], ['TWSE', '0000', '2026-03-02', '070102', EX, '第51款']);
  assert.ok(!n!.text.includes('\r') && n!.text.includes('每股配發新臺幣1.5元'));
  assert.deepEqual(noticeDates(n!), { exDay: '2026-03-16', payDay: '2026-04-15' });
  const o = parseNotices(TPEX, [tpex('0001', EX, form('115/03/16', '115/04/15'))]);
  assert.deepEqual([o.notices[0]!.venue, o.notices[0]!.code, noticeDates(o.notices[0]!).payDay], ['TPEX', '0001', '2026-04-15']);
});

test('只留和股利、減資有關的；收過哪一天看整張表', () => {
  const keep = ['更正本公司現金股利發放日', '公告本公司減資換發新股票作業計畫', '董事會決議以資本公積發放現金', '因颱風順延現金發放日期', '配發現金基準日', '退還股款相關事宜', '公告停止過戶期間'];
  const r = parseNotices(TWSE, [
    ...keep.map((subject, i) => twse(`000${i}`, subject, '說明')),
    twse('0010', '補充說明本公司公告', form('115/03/16', '115/04/15')),
    twse('0011', '補充說明本公司公告', '12.普通股現金股利發放日期:115/04/15'),
    twse('0013', '更正本公司115年3月2日重大訊息', '每股現金股利由1.5元更正為1.2元'),
    twse('0014', '澄清媒體報導', '每股擬配息2元'),
    twse('0015', '補充說明本公司公告', '除權交易日不變'),
    twse('0016', '公告本公司除\r\n息\r\n相關事宜', '說明'),
    twse('0017', '補充說明本公司公告', '現金發\r\n放日順延'),
    twse('0012', '補充說明本公司公告', '本次股利發放作業照原計畫'),
    ...['第14款', '第 １４ 款', '第十四款'].map((c, i) => twse(`002${i}`, '公告董事會決議', '決議不分派', { 符合條款: c })),
    twse('0030', '公告本公司新任財務主管', '1.異動日期:115/03/02'),
    twse('0031', '公告本公司新增背書保證', '說明', { 發言日期: '1150301' }),
  ]);
  assert.deepEqual(r.notices.map((n) => n.code), [...keep.map((_, i) => `000${i}`), '0010', '0011', '0013', '0014', '0015', '0016', '0017', '0012', '0020', '0021', '0022']);
  assert.deepEqual([r.rows, r.days], [20, ['2026-03-01', '2026-03-02']]);
});

test('格式變了：整張表少一欄、沒有一列看得懂日期、不是一列一列的資料，整批不收', () => {
  const { 說明: _, ...short } = twse('0000', EX, '說明');
  assert.throws(() => parseNotices(TWSE, [short, short]), FormatError);
  assert.throws(() => parseNotices(TWSE, [twse('0000', EX, '說明', { 發言日期: '20260302' }), twse('0001', EX, '說明', { 發言日期: '' })]), FormatError);
  assert.throws(() => parseNotices(TWSE, [twse('0000', EX, ''), twse('0001', '', '說明')]), FormatError);
  for (const body of [{ data: [] }, null, 'x', [1]]) assert.throws(() => parseNotices(TWSE, body), FormatError);
  assert.deepEqual(parseNotices(TWSE, []), { notices: [], days: [], rows: 0, skipped: 0 });
});

test('只有幾列怪的：那幾列略過或照原文存，其他照收', () => {
  const r = parseNotices(TWSE, [twse('0000', EX, '說明', { 發言日期: '' }), twse('', EX, '說明'), twse('0001', EX, '說明', { 發言時間: '07:01' }), twse('0002', EX, '說明', { 說明: null }), twse('0003', EX, '說明')]);
  assert.deepEqual([r.skipped, r.notices.map((n) => [n.code, n.time, n.text])], [2, [['0001', '07:01', '說明'], ['0002', '070102', ''], ['0003', '070102', '說明']]]);
  const { 說明: _, '主旨 ': __, ...short } = twse('0004', EX, '說明');
  const odd = parseNotices(TWSE, [null, 1, short, twse('0005', '公告新任發言人', ''), twse('0006', EX, '說明')]);
  assert.deepEqual([odd.rows, odd.skipped, odd.notices.map((n) => n.code)], [5, 4, ['0006']]);
  assert.equal(odd.notices[0]!.subject, EX);
});

test('發放日：全形半形的寫法都認得；不適用、另行公告、空的不給，也不拿別行的日期', () => {
  assert.deepEqual(noticeDates({ text: '4. 除權(息)交易日：115/3/16\n12、現金股利發放日期： 115/04/15（預計）' }), { exDay: '2026-03-16', payDay: '2026-04-15' });
  for (const none of ['不適用', '另行公告', '']) assert.deepEqual(noticeDates({ text: form('不適用', none) }), {}, none);
  assert.deepEqual(noticeDates({ text: '原訂除權（息）交易日:115/03/16 改期\n11.特別股現金股利發放日期:115/04/15' }), {});
});
