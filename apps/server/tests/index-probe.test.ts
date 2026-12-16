// 大盤指數第 0 段的試讀（src/sources/index-probe.ts）的邊界：用假的 client 直接餵怪資料。
// 和真的 shioaji 走一趟的測試在 sinopac-server.test.ts「index-probe」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientError } from '@istock/adapter-sinopac';
import { compareSeries, eventFlags, fitReply, otherSubsOf, probeDepth, probeIndexContracts, probeIndexes, probeIndexInfo, probeSnapshot, quoteTypes, requestExtras, subsOf, targetsOf } from '../src/sources/index-probe.ts';

type Reply = { ok: true; value: unknown } | { ok: false; error: ClientError };
const noSleep = async () => {};
/** 像身分證字號的代號（執行時才組出來、不合檢查碼）：不該被當成代號回出去。 */
const ID_LIKE = ['B', '9876', '54321'].join('');

test('商品檔：每種寫法記在不在清單與市場（市場對的那筆優先），照優先順序挑：IX0001 先於 001；不像代號的只數個數；代號全部回（上限 400）；不認得的市場算 other', async () => {
  const rows = [
    { code: '101', exchange: 'TSE' }, // 市場不對：先記著，後面有市場對的就換掉
    ...Array.from({ length: 120 }, (_, i) => ({ code: `Z${String(i).padStart(3, '0')}`, exchange: 'TSE' })),
    { code: '001', exchange: 'TSE', target_code: null },
    { code: '101', exchange: 'OTC', target_code: '' },
    { code: 'IX0001', exchange: 'TSE', target_code: 'X' }, // 排在後面，但優先順序比 001 前面
    { code: 'IX0043', exchange: 'TSE' }, // 市場不對：記著，但不算櫃買
    { code: ID_LIKE, exchange: 'TSE' },
    { code: '23456789', exchange: 'TSE' }, // 8 位數（像電話）：不回
    { code: '虛構', exchange: '虛構市場' },
    null,
  ];
  const got = await probeIndexContracts({ get: async () => ({ ok: true, value: { contracts: rows, total: rows.length } }) as Reply as never });
  assert.deepEqual(got.listed, {
    '101': { exchange: 'OTC', target: false }, '001': { exchange: 'TSE', target: false },
    IX0001: { exchange: 'TSE', target: true }, IX0043: { exchange: 'TSE', target: false },
  });
  assert.deepEqual(got.found, { TSE: { code: 'IX0001', exchange: 'TSE', target: true }, OTC: { code: '101', exchange: 'OTC', target: false } });
  assert.deepEqual(targetsOf(got), [
    { key: 'TSE', code: 'IX0001', exchange: 'TSE', fromList: true, others: ['001'] },
    { key: 'OTC', code: '101', exchange: 'OTC', fromList: true, others: ['IX0043'] },
  ]);
  assert.deepEqual([got.rows, got.codeCount, got.otherCodes, got.codes.length], [129, 125, 4, 125]);
  assert.deepEqual(got.byExchange, { TSE: 126, OTC: 1, other: 2 });
  const text = JSON.stringify(got);
  for (const x of [ID_LIKE, '虛構', '23456789']) assert.ok(!text.includes(x), `不回 ${x}`);
});

test('商品檔：清單裡找不到就用官方套件的寫法（IX0001、IX0043）試、對照舊寫法，標 fromList 是 false；查清單出錯只回狀態碼', async () => {
  const got = await probeIndexContracts({ get: async () => ({ ok: false, error: { kind: 'http', status: 403, code: 'FORBIDDEN', message: '虛構' } }) as Reply as never });
  assert.deepEqual([got.ok, got.error, got.listed], [false, { kind: 'http', status: 403, code: 'FORBIDDEN' }, {}]);
  assert.deepEqual(targetsOf(got), [
    { key: 'TSE', code: 'IX0001', exchange: 'TSE', fromList: false, others: ['001'] },
    { key: 'OTC', code: 'IX0043', exchange: 'OTC', fromList: false, others: ['101'] },
  ]);
});

test('商品檔：清單只有第三種寫法（TSE001）時，官方與舊的寫法都拿來對照；代號最多回 400 個', async () => {
  const rows = [{ code: 'TSE001', exchange: 'TSE' }, ...Array.from({ length: 450 }, (_, i) => ({ code: `Z${i}`, exchange: 'TSE' }))];
  const got = await probeIndexContracts({ get: async () => ({ ok: true, value: { contracts: rows, total: rows.length } }) as Reply as never });
  assert.deepEqual(targetsOf(got)[0], { key: 'TSE', code: 'TSE001', exchange: 'TSE', fromList: true, others: ['IX0001', '001'] });
  assert.deepEqual([got.codeCount, got.codes.length], [451, 400]);
});

test('商品資料：名稱要有中文、20 字以內、沒有連續 3 個數字才回；dataset 照格式；reference 只回有沒有值', async () => {
  const info = (value: unknown) => probeIndexInfo({ get: async (path, query) => {
    assert.equal(path, '/api/v1/data/contracts/001/info');
    assert.deepEqual(query, { security_type: 'IND', region: 'TW', exchange: 'TSE' });
    return { ok: true, value } as Reply as never;
  } }, '001', 'TSE');
  let got = await info({ code: '001', dataset: 'TW/IND', name: '發行量加權股價指數', reference: 23456.78 });
  assert.deepEqual([got.ok, got.dataset, got.name, got.reference], [true, 'TW/IND', '發行量加權股價指數', 'number']);
  assert.ok(!JSON.stringify(got).includes('23456'));
  got = await info({ dataset: '虛構', name: '<b>虛構</b>', reference: null });
  assert.deepEqual([got.dataset, got.name, got.reference], [undefined, undefined, 'null']);
  got = await info({ name: '這個名稱寫得太長了超過二十個字的話就不回出去了喔' });
  assert.deepEqual([got.name, got.reference], [undefined, 'missing']);
  for (const name of ['23456', 'ABCDE', '櫃買 0912345']) {
    got = await info({ name });
    assert.equal(got.name, undefined, `名稱 ${name} 不回`);
  }
  got = await info({ name: '櫃買指數 TPEx' });
  assert.equal(got.name, '櫃買指數 TPEx');
  got = await info({ reference: 0 });
  assert.equal(got.reference, 'zero', '0 等於拿不到昨收');
  got = await info({ reference: '23456' });
  assert.equal(got.reference, 'other');
  got = await probeIndexInfo({ get: async () => ({ ok: false, error: { kind: 'timeout' } }) as Reply as never }, '001', 'TSE');
  assert.deepEqual([got.ok, got.error, got.reference], [false, { kind: 'timeout' }, 'missing']);
});

test('往前查：7 段，每段 10 天；起點是今天往前 30 天、半年、1、2、3、5、7 年；一段出錯不影響其他段；範圍外與看不懂的時間不算根數', async () => {
  const asked: [string, string][] = [];
  const got = await probeDepth({ post: async (_p, body) => {
    const b = body as { contract: Record<string, unknown>; start: string; end: string };
    assert.deepEqual(b.contract, { code: '101', exchange: 'OTC', security_type: 'IND', region: 'TW' });
    asked.push([b.start, b.end]);
    if (asked.length === 3) return { ok: false, error: { kind: 'http', status: 400, code: 'ZZCODE' } } as Reply as never;
    // 最後一段：回今天的時間與看不懂的時間（來源忽略日期時），不算進這一段的根數
    if (asked.length === 7) return { ok: true, value: { datetime: ['2026-12-15 09:01:00', '虛構時間'] } } as Reply as never;
    // 第一段：多回了結束日的隔天（指數沒有夜盤，算範圍外）
    if (asked.length === 1) return { ok: true, value: { datetime: [`${b.start} 09:01:00`, `${b.start} 13:30:00`, '2026-11-25 13:30:00'] } } as Reply as never;
    return { ok: true, value: { datetime: asked.length > 5 ? [] : [`${b.start} 09:01:00`, `${b.start} 13:30:00`], Close: [12345] } } as Reply as never;
  } }, { key: 'OTC', code: '101', exchange: 'OTC', fromList: true, others: ['IX0043'] }, '2026-12-15');
  assert.deepEqual(asked[0], ['2026-11-15', '2026-11-24']);
  assert.deepEqual(asked[2], ['2025-12-15', '2025-12-24']);
  assert.deepEqual(asked[6], ['2019-12-17', '2019-12-26']);
  assert.deepEqual(got.map((d) => d.daysAgo), [30, 180, 365, 730, 1095, 1825, 2555]);
  assert.deepEqual(got.map((d) => [d.ok, d.count, d.outside]), [[true, 2, 1], [true, 2, 0], [false, 0, 0], [true, 2, 0], [true, 2, 0], [true, 0, 0], [true, 0, 2]]);
  assert.deepEqual([got[6]!.first, got[6]!.last], [undefined, undefined]);
  assert.deepEqual([got[0]!.first, got[0]!.last, got[2]!.error], ['2026-11-15 09:01', '2026-11-15 13:30', { kind: 'http', status: 400, code: 'other' }]);
  assert.ok(!JSON.stringify(got).includes('12345'));
});

test('介面說明：只回指定請求（歷史 K、訂閱）多出來、像欄位名稱的參數（內文與網址上的）；沒有這條路徑 path false；拿不到說明 ok false', async () => {
  const doc = { openapi: '3.1.0', paths: { '/api/v1/data/kbars': { post: { requestBody: { content: { 'application/json': { schema: { type: 'object', properties: {
    contract: { type: 'object', properties: { code: { type: 'string' }, exchange: { type: 'string' }, security_type: { type: 'string' } } },
    start: { type: 'string' }, end: { type: 'string' }, timeframe: { type: 'string' }, a123: { type: 'integer' }, 虛構: { type: 'string' },
  } } } } }, parameters: [{ name: 'interval', in: 'query' }, { name: '虛構', in: 'query' }, { name: 'b456', in: 'query' }, null, { $ref: '#/components/parameters/Period' }, { $ref: '#/components/parameters/Hop' }, { $ref: '#/components/parameters/Odd%20Name' }, { $ref: '#/components/parameters/Loop' }, { $ref: '#/components/parameters/constructor' }] },
    // 寫在路徑那一層的參數也適用 POST
    parameters: [{ name: 'tz', in: 'query' }, { $ref: '#/components/parameters/Missing' }] } },
    components: { parameters: { Period: { name: 'period', in: 'query' }, Hop: { $ref: '#/components/parameters/Session' }, Session: { name: 'session', in: 'query' }, 'Odd Name': { name: 'adjust', in: 'query' }, Loop: { $ref: '#/components/parameters/Loop' } } } };
  let got = requestExtras({ ok: true, value: doc }, '/api/v1/data/kbars');
  assert.deepEqual(got, { ok: true, path: true, extra: ['timeframe: string'], params: ['adjust (query)', 'interval (query)', 'period (query)', 'session (query)', 'tz (query)'] });
  // 同一份說明裡沒有訂閱這條路徑：path 是 false（不是「沒有多的參數」）
  got = requestExtras({ ok: true, value: doc }, '/api/v1/stream/subscribe');
  assert.deepEqual(got, { ok: true, path: false, extra: [], params: [] });
  // 訂閱多了 version：照路徑分開，不會把歷史 K 的算進來
  const sub = { openapi: '3.1.0', paths: { ...doc.paths, '/api/v1/stream/subscribe': { post: { requestBody: { content: { 'application/json': { schema: { type: 'object', properties: {
    code: { type: 'string' }, exchange: { type: 'string' }, security_type: { type: 'string' }, quote_type: { type: 'string' }, intraday_odd: { type: 'boolean' }, version: { type: 'string' },
  } } } } } } } }, components: doc.components };
  assert.deepEqual(requestExtras({ ok: true, value: sub }, '/api/v1/stream/subscribe'), { ok: true, path: true, extra: ['version: string'], params: [] });
  got = requestExtras({ ok: false, error: { kind: 'timeout' } }, '/api/v1/data/kbars');
  assert.deepEqual(got, { ok: false, path: false, extra: [], params: [] });
});

test('介面說明：訂閱的 quote_type 可以填哪些，照 $ref 與 allOf、anyOf 找 enum 與 const；只回短的英文字；拿不到說明 ok false', () => {
  const doc = { openapi: '3.1.0', paths: { '/api/v1/stream/subscribe': { post: { requestBody: { $ref: '#/components/requestBodies/Sub' } } } }, components: {
    requestBodies: { Sub: { content: { 'application/json': { schema: { allOf: [{ $ref: '#/components/schemas/Base' }, { type: 'object', properties: { quote_type: { anyOf: [{ $ref: '#/components/schemas/QuoteType' }, { const: 'KBar' }, { type: 'null' }] } } }] } } } } },
    schemas: { Base: { type: 'object', properties: { code: { type: 'string' } } }, QuoteType: { type: 'string', enum: ['Tick', 'BidAsk', 'Quote', '虛構', 'x'.repeat(30), 12, null] }, Loop: { $ref: '#/components/schemas/Loop' } },
  } };
  assert.deepEqual(quoteTypes({ ok: true, value: doc }), { ok: true, values: ['BidAsk', 'KBar', 'Quote', 'Tick'] });
  assert.deepEqual(quoteTypes({ ok: true, value: { openapi: '3.1.0', paths: {} } }), { ok: true, values: [] });
  assert.deepEqual(quoteTypes({ ok: false, error: { kind: 'timeout' } }), { ok: false, values: [] });
});

test('同一串：昨天往前 6 天、時間與開高低收一模一樣才算 same（回覆裡別的欄位不算）；有一邊查不到或是空的算 unknown；同一檔只查一次', async () => {
  const asked: string[] = [];
  const series: Record<string, unknown> = {
    'TSE|IX0001': { datetime: ['2026-12-14 09:01:00'], Close: [23456.78], code: 'IX0001' },
    'TSE|001': { datetime: ['2026-12-14 09:01:00'], Close: [23456.78], code: '001' },
    'OTC|IX0043': { datetime: ['2026-12-14 09:01:00'], Close: [234.56] },
    'OTC|101': { datetime: [] },
    'TSE|TSE001': { datetime: ['2026-12-14 09:01:00'] }, // 沒有收盤價：只比得到時間，不算數
  };
  const got = await compareSeries({ post: async (path: string, body: unknown) => {
    const b = body as { contract: { code: string; exchange: string; security_type: string; region: string }; start: string; end: string };
    assert.deepEqual([path, b.contract.security_type, b.contract.region, b.start, b.end], ['/api/v1/data/kbars', 'IND', 'TW', '2026-12-09', '2026-12-14']);
    asked.push(`${b.contract.exchange}|${b.contract.code}`);
    if (b.contract.code === 'ZZ1') return { ok: false, error: { kind: 'timeout' } } as Reply as never;
    return { ok: true, value: series[`${b.contract.exchange}|${b.contract.code}`] } as Reply as never;
  } }, [
    [['TSE.IX0001', 'IX0001', 'TSE'], ['TSE.001', '001', 'TSE']],
    [['OTC.IX0043', 'IX0043', 'OTC'], ['OTC.101', '101', 'OTC']],
    [['TSE.IX0001', 'IX0001', 'TSE'], ['OTC.IX0043', 'IX0043', 'OTC']],
    [['TSE.IX0001', 'IX0001', 'TSE'], ['TSE.ZZ1', 'ZZ1', 'TSE']],
    [['TSE.IX0001', 'IX0001', 'TSE'], ['TSE.TSE001', 'TSE001', 'TSE']],
  ], '2026-12-15');
  assert.deepEqual(got, { 'TSE.IX0001=TSE.001': 'same', 'OTC.IX0043=OTC.101': 'unknown', 'TSE.IX0001=OTC.IX0043': 'different', 'TSE.IX0001=TSE.ZZ1': 'unknown', 'TSE.IX0001=TSE.TSE001': 'unknown' });
  assert.deepEqual(asked, ['TSE|IX0001', 'TSE|001', 'OTC|IX0043', 'OTC|101', 'TSE|ZZ1', 'TSE|TSE001']);
  assert.ok(!JSON.stringify(got).includes('23456'));
});

test('快照：一種寫法查一次；記回了幾列、第一列的欄位與不是 0 的欄位名稱（值不回，代號、時間不算）；出錯只回狀態碼；不是陣列算 shape', async () => {
  let sent: unknown;
  const got = await probeSnapshot({ post: async (path: string, body: unknown) => {
    assert.equal(path, '/api/v1/data/snapshots');
    sent = body;
    return { ok: true, value: [
      { code: '001', exchange: 'TSE', datetime: '2026-12-15T13:30:00', close: 23456.78, change_price: -12.5, total_amount: 0, total_volume: '0', 'odd-key': 1, [ID_LIKE]: 1 },
      { code: '001', close: 1 },
    ] } as Reply as never;
  } }, '001', 'TSE');
  assert.deepEqual(sent, { contracts: [{ code: '001', exchange: 'TSE', security_type: 'IND' }] });
  assert.deepEqual([got.ok, got.rows, got.nonZero, got.others], [true, 2, ['change_price', 'close'], 2]);
  const text = JSON.stringify(got);
  for (const x of ['23456', '12.5', ID_LIKE, 'odd-key']) assert.ok(!text.includes(x), `不回 ${x}`);
  const empty = await probeSnapshot({ post: async () => ({ ok: true, value: [] }) as Reply as never }, 'IX0001', 'TSE');
  assert.deepEqual(empty, { ok: true, rows: 0, fields: [], others: 0, nonZero: [] });
  const bad = await probeSnapshot({ post: async () => ({ ok: false, error: { kind: 'http', status: 404, code: 'ZZCODE', message: '虛構' } }) as Reply as never }, '101', 'OTC');
  assert.deepEqual(bad, { ok: false, error: { kind: 'http', status: 404, code: 'other' }, rows: 0, fields: [], others: 0, nonZero: [] });
  const shape = await probeSnapshot({ post: async () => ({ ok: true, value: { 虛構: 1 } }) as Reply as never }, '101', 'OTC');
  assert.deepEqual([shape.ok, shape.error, shape.rows], [false, { kind: 'shape' }, 0]);
});

test('訂閱：第一段清單的寫法訂 Quote 與 Tick，第二段其他寫法各訂 Quote；名稱是 檔.代號.種類', () => {
  const t = { key: 'TSE', code: 'TSE001', exchange: 'TSE', fromList: true, others: ['IX0001', '001'] } as const;
  assert.deepEqual(subsOf({ ...t, others: [...t.others] }), [
    { label: 'TSE.TSE001.Quote', body: { code: 'TSE001', exchange: 'TSE', security_type: 'IND', quote_type: 'Quote', intraday_odd: false } },
    { label: 'TSE.TSE001.Tick', body: { code: 'TSE001', exchange: 'TSE', security_type: 'IND', quote_type: 'Tick', intraday_odd: false } },
  ]);
  assert.deepEqual(otherSubsOf({ ...t, others: [...t.others] }), [
    { label: 'TSE.IX0001.Quote', body: { code: 'IX0001', exchange: 'TSE', security_type: 'IND', quote_type: 'Quote', intraday_odd: false } },
    { label: 'TSE.001.Quote', body: { code: '001', exchange: 'TSE', security_type: 'IND', quote_type: 'Quote', intraday_odd: false } },
  ]);
});

test('事件的旗標：照寫法分開，帶出每種事件的個數與出現過的量、成交金額、試撮', () => {
  assert.deepEqual(eventFlags({
    'TSE.IX0001': { quote_idx: { count: 2, fields: [], seen: { volume: false, amount: true, simtrade: false, volumeNonZero: false, amountNonZero: true, simtradeTrue: 0 } } },
    'OTC.101': { quote_idx: { count: 1, fields: ['code: string'], seen: { volume: true, amount: false, simtrade: true, volumeNonZero: true, amountNonZero: false, simtradeTrue: 3 } } },
  }), {
    'TSE.IX0001': { quote_idx: { count: 2, volume: false, amount: true, simtrade: false, volumeNonZero: false, amountNonZero: true, simtradeTrue: 0 } },
    'OTC.101': { quote_idx: { count: 1, volume: true, amount: false, simtrade: true, volumeNonZero: true, amountNonZero: false, simtradeTrue: 3 } },
  });
});

test('推播：同一種事件照寫法分開數（IX0001、001、TSE001 各自一份）；別檔的不算進來；欄位是這種寫法出現過的合起來', async () => {
  let listener: ((e: { event: string; data: string }) => void) | undefined;
  let phase = 0;
  const client = {
    get: async (path: string) => ({ ok: true, value: path === '/openapi.json' ? {} : { contracts: [] } }) as Reply as never,
    post: async (path: string) => ({ ok: true, value: path === '/api/v1/data/kbars' ? { datetime: [] } : path === '/api/v1/data/snapshots' ? [] : { success: true } }) as Reply as never,
  };
  const got = await probeIndexes(client, (l) => { if (l) listener = l; }, '2026-12-15', 1, async () => {
    if (phase++) return; // 第二段（其他寫法）不送
    listener?.({ event: 'quote_idx', data: JSON.stringify({ code: 'ZZ9', volume: 1 }) });
    listener?.({ event: 'quote_idx', data: JSON.stringify({ code: 'IX0001', amount: '1' }) });
    listener?.({ event: 'quote_idx', data: JSON.stringify({ code: 'IX0001', close: '1', amount_sum: '2' }) });
    listener?.({ event: 'quote_idx', data: JSON.stringify({ code: 'TSE001', simtrade: true }) });
    listener?.({ event: 'quote_idx', data: JSON.stringify({ code: '101', vol_sum: 1 }) });
  });
  assert.deepEqual([got.stream.events, got.stream.matched], [{ quote_idx: 5 }, 4]);
  assert.deepEqual(got.stream.byKey, {
    'TSE.IX0001': { quote_idx: { count: 2, fields: ['amount: string', 'amount_sum: string', 'close: string', 'code: string'], seen: { volume: false, amount: true, simtrade: false, volumeNonZero: false, amountNonZero: true, simtradeTrue: 0 } } },
    'TSE.TSE001': { quote_idx: { count: 1, fields: ['code: string', 'simtrade: boolean'], seen: { volume: false, amount: false, simtrade: true, volumeNonZero: false, amountNonZero: false, simtradeTrue: 1 } } },
    'OTC.101': { quote_idx: { count: 1, fields: ['code: string', 'vol_sum: number'], seen: { volume: true, amount: false, simtrade: false, volumeNonZero: true, amountNonZero: false, simtradeTrue: 0 } } },
  });
  assert.deepEqual(Object.keys(got.stream.flags), ['TSE.IX0001', 'TSE.TSE001', 'OTC.101']);
});

test('推播：同一檔同一種事件的欄位滿了 60 個，之後才出現的量、成交金額、試撮照樣標出來', async () => {
  let listener: ((e: { event: string; data: string }) => void) | undefined;
  let phase = 0;
  const client = {
    get: async (path: string) => ({ ok: true, value: path === '/openapi.json' ? {} : { contracts: [] } }) as Reply as never,
    post: async (path: string) => ({ ok: true, value: path === '/api/v1/data/kbars' ? { datetime: [] } : path === '/api/v1/data/snapshots' ? [] : { success: true } }) as Reply as never,
  };
  const wide = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f_${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`, 1]));
  const got = await probeIndexes(client, (l) => { if (l) listener = l; }, '2026-12-15', 1, async () => {
    if (phase++) return; // 第二段（其他寫法）不送
    listener?.({ event: 'tick_idx', data: JSON.stringify({ code: '001', ...wide }) });
    listener?.({ event: 'tick_idx', data: JSON.stringify({ code: '001', volume: 1, amount: 1, simtrade: true }) });
    // 不像欄位名稱的鍵不點亮旗標
    listener?.({ event: 'tick_idx', data: JSON.stringify({ code: '101', 'price-volatility': 1, 'amount-note': 'x' }) });
    // 量、成交金額的欄位一直是 0：有欄位，但沒有不是 0 的值
    listener?.({ event: 'bidask_idx', data: JSON.stringify({ code: '101', total_volume: 0, total_amount: '0.00', simtrade: false }) });
  });
  assert.deepEqual(got.stream.flags['OTC.101']?.tick_idx, { count: 1, volume: false, amount: false, simtrade: false, volumeNonZero: false, amountNonZero: false, simtradeTrue: 0 });
  assert.deepEqual(got.stream.flags['OTC.101']?.bidask_idx, { count: 1, volume: true, amount: true, simtrade: true, volumeNonZero: false, amountNonZero: false, simtradeTrue: 0 });
  assert.equal(got.stream.byKey['TSE.001']?.tick_idx?.fields.length, 60);
  assert.deepEqual(got.stream.flags['TSE.001']?.tick_idx, { count: 2, volume: true, amount: true, simtrade: true, volumeNonZero: true, amountNonZero: true, simtradeTrue: 1 });
});

test('整個試讀：兩檔各訂三筆（清單的寫法 Quote、Tick，舊寫法 Quote），訂閱丟例外也六筆都送退訂（各試兩次）；給了不訂的原因就一個訂閱都不送', async () => {
  const posts: string[] = [];
  let tapNow: unknown = 'unset';
  const client = {
    get: async (path: string) => ({ ok: true, value: path === '/openapi.json' ? {} : { contracts: [] } }) as Reply as never,
    post: async (path: string, body: unknown) => {
      if (path === '/api/v1/data/kbars') return { ok: true, value: { datetime: [] } } as Reply as never;
      if (path === '/api/v1/data/snapshots') return { ok: true, value: [] } as Reply as never;
      const b = body as { code: string; exchange: string; security_type: string; quote_type: string };
      posts.push(`${path}|${b.code}|${b.exchange}|${b.security_type}|${b.quote_type}`);
      throw new Error('boom');
    },
  };
  const got = await probeIndexes(client, (l) => { tapNow = l; }, '2026-12-15', 1, noSleep);
  assert.deepEqual(Object.keys(got.stream.subscribed), ['TSE.IX0001.Quote', 'TSE.IX0001.Tick', 'OTC.IX0043.Quote', 'OTC.IX0043.Tick']);
  assert.deepEqual(Object.keys(got.otherStream.subscribed), ['TSE.001.Quote', 'OTC.101.Quote']);
  // 第一段訂、退完，才訂第二段
  assert.deepEqual(posts.filter((p) => p.startsWith('/api/v1/stream/')).map((p) => p.split('|').slice(0, 2).join('|')), [
    ...['IX0001', 'IX0001', 'IX0043', 'IX0043'].map((c) => `/api/v1/stream/subscribe|${c}`),
    ...['IX0001', 'IX0001', 'IX0001', 'IX0001', 'IX0043', 'IX0043', 'IX0043', 'IX0043'].map((c) => `/api/v1/stream/unsubscribe|${c}`),
    ...['001', '101'].map((c) => `/api/v1/stream/subscribe|${c}`),
    ...['001', '001', '101', '101'].map((c) => `/api/v1/stream/unsubscribe|${c}`),
  ]);
  assert.equal(tapNow, undefined);
  posts.length = 0;
  const skipped = await probeIndexes(client, () => {}, '2026-12-15', 1, noSleep, () => '串流沒有連上');
  assert.deepEqual([skipped.stream.skipped, skipped.otherStream.skipped, posts], ['串流沒有連上', '串流沒有連上', []]);
});

test('回覆太長：照上限先丟每種事件第一個的欄位與清單的代號，再丟每一檔的欄位名稱，個數與旗標留著；寫出丟了什麼', async () => {
  // 20 種事件加 other、每種 60 個長欄位名稱，兩檔都收到（照查核者的寫法造出約 8 萬字的回覆）
  let listener: ((e: { event: string; data: string }) => void) | undefined;
  let phase = 0;
  const wide = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`field_${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}_xxxxxxxxxxxxxxxxxxxxxxxxxx`, 1]));
  const client = {
    get: async (path: string) => ({ ok: true, value: path === '/openapi.json' ? {} : { contracts: Array.from({ length: 100 }, (_, i) => ({ code: `Z${i}`, exchange: 'TSE' })) } }) as Reply as never,
    post: async (path: string) => ({ ok: true, value: path === '/api/v1/data/kbars' ? { datetime: [] } : path === '/api/v1/data/snapshots' ? [] : { success: true } }) as Reply as never,
  };
  const got = await probeIndexes(client, (l) => { if (l) listener = l; }, '2026-12-15', 1, async () => {
    if (phase++) return; // 第二段（其他寫法）不送
    for (let i = 0; i < 21; i++) for (const code of ['001', '101']) listener?.({ event: `ev_${String.fromCharCode(97 + i)}`, data: JSON.stringify({ code, ...wide }) });
  });
  const full = { connected: true, mode: 'ok', ...got };
  assert.ok(JSON.stringify(full).length > 65_536, '造出來的回覆超過管理通道的上限');
  const fit = fitReply(full);
  assert.ok(JSON.stringify(fit).length <= 60_000);
  assert.deepEqual(fit.trimmed, ['stream.fields', 'contracts.codes', 'stream.byKey.fields']);
  // 再擠：整個 byKey 與快照、商品資料的欄位也丟，flags 留著
  const tight = fitReply(full, JSON.stringify(fit).length - 1);
  assert.deepEqual([tight.trimmed, tight.stream.byKey, tight.stream.flags['TSE.001']?.ev_a?.count, tight.info['TSE.IX0001']?.fields], [['stream.fields', 'contracts.codes', 'stream.byKey.fields', 'stream.byKey', 'fields'], {}, 1, []]);
  assert.deepEqual([fit.stream.matched, fit.stream.byKey['TSE.001']?.ev_a, fit.contracts.codeCount], [42, { count: 1, fields: [], seen: { volume: false, amount: false, simtrade: false, volumeNonZero: false, amountNonZero: false, simtradeTrue: 0 } }, 100]);
  assert.equal(fit.stream.flags['TSE.001']?.ev_a?.count, 1);
  // 只丟第一層就夠時，每一檔的欄位名稱留著
  const mid = fitReply(full, JSON.stringify({ ...full, contracts: { ...full.contracts, codes: [] }, stream: { ...full.stream, fields: {} }, otherStream: { ...full.otherStream, fields: {} }, trimmed: ['stream.fields', 'contracts.codes'] }).length);
  assert.deepEqual([mid.trimmed, mid.stream.byKey['TSE.001']?.ev_a?.fields.length], [['stream.fields', 'contracts.codes'], 60]);
  // 沒超過就原樣回、不標 trimmed
  assert.equal(fitReply(full, 10_000_000), full);
});

test('大盤指數第 1 段審查：退訂前逐筆問 keep，回了原因的那一筆（轉接器也訂著的 Quote）不送退訂、記下原因，其他照退', async () => {
  const sent: { path: string; body: Record<string, unknown> }[] = [];
  const client = {
    get: async (path: string) => ({ ok: true, value: path === '/openapi.json' ? {} : { contracts: [] } }) as Reply as never,
    post: async (path: string, body: Record<string, unknown>) => { sent.push({ path, body }); return ({ ok: true, value: path === '/api/v1/data/kbars' ? { datetime: [] } : path === '/api/v1/data/snapshots' ? [] : { success: true } }) as Reply as never; },
  };
  const keep = (sub: { body: Record<string, unknown> }) => (sub.body.quote_type === 'Quote' && sub.body.code === 'IX0001' ? '轉接器正在訂指數' : undefined);
  const got = await probeIndexes(client as never, () => {}, '2026-12-15', 1, async () => {}, () => undefined, keep);
  const all = { ...got.stream.unsubscribed, ...got.otherStream.unsubscribed };
  const kept = Object.entries(all).filter(([, r]) => r.kept !== undefined).map(([label, r]) => [label, r.kept]);
  assert.equal(kept.length, 1, JSON.stringify(all));
  assert.equal(kept[0]![1], '轉接器正在訂指數');
  assert.ok(Object.values(all).filter((r) => r.kept === undefined).every((r) => r.ok), '其他照退');
  const unsub = sent.filter((x) => x.path === '/api/v1/stream/unsubscribe');
  assert.ok(!unsub.some((x) => x.body.quote_type === 'Quote' && x.body.code === 'IX0001'), '轉接器的那一筆沒退');
  assert.ok(unsub.some((x) => x.body.quote_type === 'Tick' && x.body.code === 'IX0001'), '同一檔的 Tick 照退');
  assert.equal(unsub.length, Object.keys(all).length - 1);
});
