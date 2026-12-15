// 大盤指數第 0 段的試讀（src/sources/index-probe.ts）的邊界：用假的 client 直接餵怪資料。
// 和真的 shioaji 走一趟的測試在 sinopac-server.test.ts「index-probe」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientError } from '@istock/adapter-sinopac';
import { eventFlags, fitReply, kbarsRequestExtras, probeDepth, probeIndexContracts, probeIndexes, probeIndexInfo, targetsOf } from '../src/sources/index-probe.ts';

type Reply = { ok: true; value: unknown } | { ok: false; error: ClientError };
const noSleep = async () => {};
/** 像身分證字號的代號（執行時才組出來、不合檢查碼）：不該被當成代號回出去。 */
const ID_LIKE = ['B', '9876', '54321'].join('');

test('商品檔：加權要 001 在 TSE、櫃買要 101 在 OTC，同一檔留第一個找到的；不像代號的只數個數；代號最多回 100 個；不認得的市場算 other', async () => {
  const rows = [
    { code: '101', exchange: 'TSE' }, // 市場不對，不算櫃買
    ...Array.from({ length: 120 }, (_, i) => ({ code: `Z${String(i).padStart(3, '0')}`, exchange: 'TSE' })),
    { code: '001', exchange: 'TSE', target_code: null },
    { code: '101', exchange: 'OTC', target_code: '' },
    { code: 'TSE001', exchange: 'TSE', target_code: 'X' }, // 同一檔的另一個寫法在後面：留第一個找到的
    { code: ID_LIKE, exchange: 'TSE' },
    { code: '23456789', exchange: 'TSE' }, // 8 位數（像電話）：不回
    { code: '虛構', exchange: '虛構市場' },
    null,
  ];
  const got = await probeIndexContracts({ get: async () => ({ ok: true, value: { contracts: rows, total: rows.length } }) as Reply as never });
  assert.deepEqual(got.found, { TSE001: { code: '001', exchange: 'TSE', target: false }, OTC101: { code: '101', exchange: 'OTC', target: false } });
  assert.deepEqual([got.rows, got.codeCount, got.otherCodes, got.codes.length], [128, 124, 4, 100]);
  assert.deepEqual(got.byExchange, { TSE: 125, OTC: 1, other: 2 });
  const text = JSON.stringify(got);
  for (const x of [ID_LIKE, '虛構', '23456789']) assert.ok(!text.includes(x), `不回 ${x}`);
});

test('商品檔：清單裡找不到就照預設的代號與市場試，標 fromList 是 false；查清單出錯只回狀態碼', async () => {
  const got = await probeIndexContracts({ get: async () => ({ ok: false, error: { kind: 'http', status: 403, code: 'FORBIDDEN', message: '虛構' } }) as Reply as never });
  assert.deepEqual([got.ok, got.error], [false, { kind: 'http', status: 403, code: 'FORBIDDEN' }]);
  assert.deepEqual(targetsOf(got), [
    { key: 'TSE001', code: '001', exchange: 'TSE', fromList: false },
    { key: 'OTC101', code: '101', exchange: 'OTC', fromList: false },
  ]);
});

test('商品資料：名稱要有中文、20 字以內、沒有連續 3 個數字才回；dataset 照格式；reference 只回有沒有值', async () => {
  const target = { key: 'TSE001', code: '001', exchange: 'TSE', fromList: true } as const;
  const info = (value: unknown) => probeIndexInfo({ get: async (path, query) => {
    assert.equal(path, '/api/v1/data/contracts/001/info');
    assert.deepEqual(query, { security_type: 'IND', region: 'TW', exchange: 'TSE' });
    return { ok: true, value } as Reply as never;
  } }, target);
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
  got = await probeIndexInfo({ get: async () => ({ ok: false, error: { kind: 'timeout' } }) as Reply as never }, target);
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
  } }, { key: 'OTC101', code: '101', exchange: 'OTC', fromList: true }, '2026-12-15');
  assert.deepEqual(asked[0], ['2026-11-15', '2026-11-24']);
  assert.deepEqual(asked[2], ['2025-12-15', '2025-12-24']);
  assert.deepEqual(asked[6], ['2019-12-17', '2019-12-26']);
  assert.deepEqual(got.map((d) => d.daysAgo), [30, 180, 365, 730, 1095, 1825, 2555]);
  assert.deepEqual(got.map((d) => [d.ok, d.count, d.outside]), [[true, 2, 1], [true, 2, 0], [false, 0, 0], [true, 2, 0], [true, 2, 0], [true, 0, 0], [true, 0, 2]]);
  assert.deepEqual([got[6]!.first, got[6]!.last], [undefined, undefined]);
  assert.deepEqual([got[0]!.first, got[0]!.last, got[2]!.error], ['2026-11-15 09:01', '2026-11-15 13:30', { kind: 'http', status: 400, code: 'other' }]);
  assert.ok(!JSON.stringify(got).includes('12345'));
});

test('介面說明：只回歷史 K 請求多出來、像欄位名稱的參數（內文與網址上的）；沒有這條路徑 path false；拿不到說明 ok false', async () => {
  const doc = { openapi: '3.1.0', paths: { '/api/v1/data/kbars': { post: { requestBody: { content: { 'application/json': { schema: { type: 'object', properties: {
    contract: { type: 'object', properties: { code: { type: 'string' }, exchange: { type: 'string' }, security_type: { type: 'string' } } },
    start: { type: 'string' }, end: { type: 'string' }, timeframe: { type: 'string' }, a123: { type: 'integer' }, 虛構: { type: 'string' },
  } } } } }, parameters: [{ name: 'interval', in: 'query' }, { name: '虛構', in: 'query' }, { name: 'b456', in: 'query' }, null, { $ref: '#/components/parameters/Period' }, { $ref: '#/components/parameters/Hop' }, { $ref: '#/components/parameters/Odd%20Name' }, { $ref: '#/components/parameters/Loop' }, { $ref: '#/components/parameters/constructor' }] },
    // 寫在路徑那一層的參數也適用 POST
    parameters: [{ name: 'tz', in: 'query' }, { $ref: '#/components/parameters/Missing' }] } },
    components: { parameters: { Period: { name: 'period', in: 'query' }, Hop: { $ref: '#/components/parameters/Session' }, Session: { name: 'session', in: 'query' }, 'Odd Name': { name: 'adjust', in: 'query' }, Loop: { $ref: '#/components/parameters/Loop' } } } };
  let got = await kbarsRequestExtras({ get: async () => ({ ok: true, value: doc }) as Reply as never });
  assert.deepEqual(got, { ok: true, path: true, extra: ['timeframe: string'], params: ['adjust (query)', 'interval (query)', 'period (query)', 'session (query)', 'tz (query)'] });
  // 說明裡沒有這條路徑：path 是 false（不是「沒有多的參數」）
  got = await kbarsRequestExtras({ get: async () => ({ ok: true, value: { openapi: '3.1.0', paths: {} } }) as Reply as never });
  assert.deepEqual(got, { ok: true, path: false, extra: [], params: [] });
  got = await kbarsRequestExtras({ get: async () => ({ ok: false, error: { kind: 'timeout' } }) as Reply as never });
  assert.deepEqual(got, { ok: false, path: false, extra: [], params: [] });
});

test('事件的旗標：照檔分開，帶出每一檔每種事件的個數與出現過的量、成交金額、試撮', () => {
  assert.deepEqual(eventFlags({
    TSE001: { tick_idx: { count: 2, fields: [], seen: { volume: false, amount: true, simtrade: false, volumeNonZero: false, amountNonZero: true, simtradeTrue: 0 } } },
    OTC101: { tick_idx: { count: 1, fields: ['code: string'], seen: { volume: true, amount: false, simtrade: true, volumeNonZero: true, amountNonZero: false, simtradeTrue: 3 } } },
  }), {
    TSE001: { tick_idx: { count: 2, volume: false, amount: true, simtrade: false, volumeNonZero: false, amountNonZero: true, simtradeTrue: 0 } },
    OTC101: { tick_idx: { count: 1, volume: true, amount: false, simtrade: true, volumeNonZero: true, amountNonZero: false, simtradeTrue: 3 } },
  });
});

test('推播：同一種事件照檔分開數；別檔的欄位不算進來；同一檔的另一種代號寫法（TSE001）也算加權；欄位是這一檔出現過的合起來', async () => {
  let listener: ((e: { event: string; data: string }) => void) | undefined;
  const client = {
    get: async (path: string) => ({ ok: true, value: path === '/openapi.json' ? {} : { contracts: [] } }) as Reply as never,
    post: async (path: string) => ({ ok: true, value: path === '/api/v1/data/kbars' ? { datetime: [] } : { success: true } }) as Reply as never,
  };
  const got = await probeIndexes(client, (l) => { if (l) listener = l; }, '2026-12-15', 1, async () => {
    listener?.({ event: 'tick_idx', data: JSON.stringify({ code: 'ZZ9', volume: 1 }) });
    listener?.({ event: 'tick_idx', data: JSON.stringify({ code: '001', amount: 1 }) });
    listener?.({ event: 'tick_idx', data: JSON.stringify({ code: 'TSE001', close: '1', simtrade: true }) });
    listener?.({ event: 'tick_idx', data: JSON.stringify({ code: '101', total_volume: 1 }) });
  });
  assert.deepEqual([got.stream.events, got.stream.matched], [{ tick_idx: 4 }, 3]);
  assert.deepEqual(got.stream.byKey, {
    TSE001: { tick_idx: { count: 2, fields: ['amount: number', 'close: string', 'code: string', 'simtrade: boolean'], seen: { volume: false, amount: true, simtrade: true, volumeNonZero: false, amountNonZero: true, simtradeTrue: 1 } } },
    OTC101: { tick_idx: { count: 1, fields: ['code: string', 'total_volume: number'], seen: { volume: true, amount: false, simtrade: false, volumeNonZero: true, amountNonZero: false, simtradeTrue: 0 } } },
  });
  assert.deepEqual(got.stream.flags, {
    TSE001: { tick_idx: { count: 2, volume: false, amount: true, simtrade: true, volumeNonZero: false, amountNonZero: true, simtradeTrue: 1 } },
    OTC101: { tick_idx: { count: 1, volume: true, amount: false, simtrade: false, volumeNonZero: true, amountNonZero: false, simtradeTrue: 0 } },
  });
});

test('推播：同一檔同一種事件的欄位滿了 60 個，之後才出現的量、成交金額、試撮照樣標出來', async () => {
  let listener: ((e: { event: string; data: string }) => void) | undefined;
  const client = {
    get: async (path: string) => ({ ok: true, value: path === '/openapi.json' ? {} : { contracts: [] } }) as Reply as never,
    post: async (path: string) => ({ ok: true, value: path === '/api/v1/data/kbars' ? { datetime: [] } : { success: true } }) as Reply as never,
  };
  const wide = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f_${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`, 1]));
  const got = await probeIndexes(client, (l) => { if (l) listener = l; }, '2026-12-15', 1, async () => {
    listener?.({ event: 'tick_idx', data: JSON.stringify({ code: '001', ...wide }) });
    listener?.({ event: 'tick_idx', data: JSON.stringify({ code: '001', volume: 1, amount: 1, simtrade: true }) });
    // 不像欄位名稱的鍵不點亮旗標
    listener?.({ event: 'tick_idx', data: JSON.stringify({ code: '101', 'price-volatility': 1, 'amount-note': 'x' }) });
    // 量、成交金額的欄位一直是 0：有欄位，但沒有不是 0 的值
    listener?.({ event: 'bidask_idx', data: JSON.stringify({ code: '101', total_volume: 0, total_amount: '0.00', simtrade: false }) });
  });
  assert.deepEqual(got.stream.flags.OTC101?.tick_idx, { count: 1, volume: false, amount: false, simtrade: false, volumeNonZero: false, amountNonZero: false, simtradeTrue: 0 });
  assert.deepEqual(got.stream.flags.OTC101?.bidask_idx, { count: 1, volume: true, amount: true, simtrade: true, volumeNonZero: false, amountNonZero: false, simtradeTrue: 0 });
  assert.equal(got.stream.byKey.TSE001?.tick_idx?.fields.length, 60);
  assert.deepEqual(got.stream.flags.TSE001?.tick_idx, { count: 2, volume: true, amount: true, simtrade: true, volumeNonZero: true, amountNonZero: true, simtradeTrue: 1 });
});

test('整個試讀：兩檔各訂成交與五檔，訂閱丟例外也四筆都送退訂（各試兩次）；給了不訂的原因就一個訂閱都不送', async () => {
  const posts: string[] = [];
  let tapNow: unknown = 'unset';
  const client = {
    get: async (path: string) => ({ ok: true, value: path === '/openapi.json' ? {} : { contracts: [] } }) as Reply as never,
    post: async (path: string, body: unknown) => {
      if (path === '/api/v1/data/kbars') return { ok: true, value: { datetime: [] } } as Reply as never;
      const b = body as { code: string; exchange: string; security_type: string; quote_type: string };
      posts.push(`${path}|${b.code}|${b.exchange}|${b.security_type}|${b.quote_type}`);
      throw new Error('boom');
    },
  };
  const got = await probeIndexes(client, (l) => { tapNow = l; }, '2026-12-15', 1, noSleep);
  assert.deepEqual(Object.keys(got.stream.subscribed), ['TSE001.Tick', 'TSE001.BidAsk', 'OTC101.Tick', 'OTC101.BidAsk']);
  assert.deepEqual(posts.filter((p) => p.startsWith('/api/v1/stream/subscribe|')), [
    '/api/v1/stream/subscribe|001|TSE|IND|Tick', '/api/v1/stream/subscribe|001|TSE|IND|BidAsk', '/api/v1/stream/subscribe|101|OTC|IND|Tick', '/api/v1/stream/subscribe|101|OTC|IND|BidAsk',
  ]);
  assert.equal(posts.filter((p) => p.startsWith('/api/v1/stream/unsubscribe|')).length, 8);
  assert.equal(tapNow, undefined);
  posts.length = 0;
  const skipped = await probeIndexes(client, () => {}, '2026-12-15', 1, noSleep, () => '串流沒有連上');
  assert.deepEqual([skipped.stream.skipped, posts], ['串流沒有連上', []]);
});

test('回覆太長：照上限先丟每種事件第一個的欄位與清單的代號，再丟每一檔的欄位名稱，個數與旗標留著；寫出丟了什麼', async () => {
  // 20 種事件加 other、每種 60 個長欄位名稱，兩檔都收到（照查核者的寫法造出約 8 萬字的回覆）
  let listener: ((e: { event: string; data: string }) => void) | undefined;
  const wide = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`field_${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}_xxxxxxxxxxxxxxxxxxxxxxxxxx`, 1]));
  const client = {
    get: async (path: string) => ({ ok: true, value: path === '/openapi.json' ? {} : { contracts: Array.from({ length: 100 }, (_, i) => ({ code: `Z${i}`, exchange: 'TSE' })) } }) as Reply as never,
    post: async (path: string) => ({ ok: true, value: path === '/api/v1/data/kbars' ? { datetime: [] } : { success: true } }) as Reply as never,
  };
  const got = await probeIndexes(client, (l) => { if (l) listener = l; }, '2026-12-15', 1, async () => {
    for (let i = 0; i < 21; i++) for (const code of ['001', '101']) listener?.({ event: `ev_${String.fromCharCode(97 + i)}`, data: JSON.stringify({ code, ...wide }) });
  });
  const full = { connected: true, mode: 'ok', ...got };
  assert.ok(JSON.stringify(full).length > 65_536, '造出來的回覆超過管理通道的上限');
  const fit = fitReply(full);
  assert.ok(JSON.stringify(fit).length <= 60_000);
  assert.deepEqual(fit.trimmed, ['stream.fields', 'contracts.codes', 'stream.byKey.fields']);
  assert.deepEqual([fit.stream.matched, fit.stream.byKey.TSE001?.ev_a, fit.contracts.codeCount], [42, { count: 1, fields: [], seen: { volume: false, amount: false, simtrade: false, volumeNonZero: false, amountNonZero: false, simtradeTrue: 0 } }, 100]);
  assert.equal(fit.stream.flags.TSE001?.ev_a?.count, 1);
  // 只丟第一層就夠時，每一檔的欄位名稱留著
  const mid = fitReply(full, JSON.stringify({ ...full, contracts: { ...full.contracts, codes: [] }, stream: { ...full.stream, fields: {} }, trimmed: ['stream.fields', 'contracts.codes'] }).length);
  assert.deepEqual([mid.trimmed, mid.stream.byKey.TSE001?.ev_a?.fields.length], [['stream.fields', 'contracts.codes'], 60]);
  // 沒超過就原樣回、不標 trimmed
  assert.equal(fitReply(full, 10_000_000), full);
});
