// 美股試讀（src/sources/us-probe.ts）的邊界：用假的 client 直接餵怪資料。
// 和假的 shioaji 走一趟的測試在 sinopac-server.test.ts「us-probe」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientError } from '@istock/adapter-sinopac';
import { createUsFacts, probeUs, probeUsContracts, probeUsDepth, probeUsInfo, sessionLabel, targetsOf, usTradeDay } from '../src/sources/us-probe.ts';

type Reply = { ok: true; value: unknown } | { ok: false; error: ClientError };
const micros = (iso: string) => Date.parse(iso) * 1000;
/** 像身分證字號的字（執行時才組出來、不合檢查碼）：不該回出去。 */
const ID_LIKE = ['B', '9876', '54321'].join('');
const ALL = ['PreMarket', 'Regular', 'AfterHours', 'Overnight'];

test('美股的交易日：美東 20:00 換日，冬令、夏令都對；台北半夜還是美東前一天', () => {
  assert.equal(usTradeDay(micros('2026-12-24T00:59:59Z')), '2026-12-23', '冬令 19:59');
  assert.equal(usTradeDay(micros('2026-12-24T01:00:00Z')), '2026-12-24', '冬令 20:00');
  assert.equal(usTradeDay(micros('2026-06-30T23:59:59Z')), '2026-06-30', '夏令 19:59');
  assert.equal(usTradeDay(micros('2026-07-01T00:00:00Z')), '2026-07-01', '夏令 20:00');
  assert.equal(usTradeDay(micros('2026-12-29T01:30:00+08:00')), '2026-12-28', '台北 12/29 半夜是美東 12/28 盤中');
});

test('時段：推播的名稱與歷史 K 的 1～4 對到同一套，其他的是 other', () => {
  assert.deepEqual([1, 2, 3, 4].map(sessionLabel), ALL);
  assert.deepEqual(ALL.map(sessionLabel), ALL);
  assert.deepEqual([0, 5, '2', null, undefined, ID_LIKE].map(sessionLabel), Array(6).fill('other'));
});

test('商品檔：查美國的證券，數各交易所幾筆、要找的幾檔掛在哪裡；不像交易所的算 other，其他代號不回', async () => {
  const rows = [
    { code: 'A', exchange: 'NYSE' }, { code: 'SPY', exchange: 'ARCA' }, { code: 'NVDA', exchange: 'NASDAQ' }, { code: 'VOO', exchange: ID_LIKE },
    { code: 'ZZTOP', exchange: '虛構' }, { code: 'IVV' }, null,
  ];
  const got = await probeUsContracts({ get: async (path, query) => {
    assert.equal(path, '/api/v1/data/contracts');
    assert.deepEqual([query?.security_type, query?.region], ['STK', 'US']);
    return { ok: true, value: { contracts: rows, total: rows.length } } as Reply as never;
  } });
  assert.deepEqual([got.ok, got.rows, got.truncated], [true, 7, false]);
  assert.deepEqual(got.byExchange, { NYSE: 1, ARCA: 1, NASDAQ: 1, other: 4 });
  assert.deepEqual(got.found, { SPY: 'ARCA', NVDA: 'NASDAQ', VOO: 'other', IVV: 'other' });
  for (const x of ['ZZTOP', '虛構', ID_LIKE]) assert.ok(!JSON.stringify(got).includes(x), `不回 ${x}`);
});

test('商品檔：同一個代號出現兩次，看得懂的交易所優先，不被後面看不懂的蓋掉', async () => {
  for (const rows of [[{ code: 'SPY', exchange: 'ARCA' }, { code: 'SPY', exchange: '虛構' }], [{ code: 'SPY' }, { code: 'SPY', exchange: 'ARCA' }]]) {
    const got = await probeUsContracts({ get: async () => ({ ok: true, value: { contracts: rows, total: 2 } }) as Reply as never });
    assert.deepEqual(got.found, { SPY: 'ARCA' });
  }
});

test('商品檔：交易所的種類再多也只列 12 種，其他的算 other', async () => {
  const rows = Array.from({ length: 26 }, (_, i) => ({ code: 'A', exchange: `X${String.fromCharCode(65 + i)}` }));
  const got = await probeUsContracts({ get: async () => ({ ok: true, value: { contracts: rows, total: rows.length } }) as Reply as never });
  assert.equal(Object.keys(got.byExchange).length, 13);
  assert.equal(got.byExchange.other, 14);
});

test('要試的一檔：照 SPY、VOO、IVV、SPYM 的順序挑清單裡有的；都沒有就用 SPY 配 ARCA、標 fromList 是 false', () => {
  assert.deepEqual(targetsOf({ found: { IVV: 'ARCA', VOO: 'NYSE', NVDA: 'NASDAQ' } }), {
    etf: { code: 'VOO', exchange: 'NYSE', fromList: true }, control: { code: 'NVDA', exchange: 'NASDAQ', fromList: true },
  });
  assert.equal(targetsOf({ found: { SPY: 'other', IVV: 'ARCA' } }).etf.code, 'IVV', '交易所看不懂的不能拿來訂');
  assert.deepEqual(targetsOf({ found: {} }), {
    etf: { code: 'SPY', exchange: 'ARCA', fromList: false }, control: { code: 'NVDA', exchange: 'NASDAQ', fromList: false },
  });
});

test('商品資料：種類與市場代碼照樣子過濾，昨收只回有沒有，查不到只回狀態碼', async () => {
  const target = { code: 'SPY', exchange: 'ARCA', fromList: true };
  const info = (reply: Reply) => probeUsInfo({ get: async (path, query) => {
    assert.equal(path, '/api/v1/data/contracts/SPY/info');
    assert.deepEqual(query, { security_type: 'STK', region: 'US', exchange: 'ARCA' });
    return reply as never;
  } }, target);
  let got = await info({ ok: true, value: { instrument_type: 'ETF', exchange_mic: 'ARCX', reference: 738.12, name: '虛構名稱', [ID_LIKE]: 1 } });
  assert.deepEqual([got.ok, got.instrumentType, got.mic, got.hasReference, got.others], [true, 'ETF', 'ARCX', true, 1]);
  assert.deepEqual(got.fields, ['exchange_mic: string', 'instrument_type: string', 'name: string', 'reference: number']);
  for (const x of ['738', '虛構', ID_LIKE]) assert.ok(!JSON.stringify(got).includes(x), `不回 ${x}`);
  got = await info({ ok: true, value: { instrument_type: ID_LIKE, exchange_mic: '虛構', reference: 0 } });
  assert.deepEqual([got.instrumentType, got.mic, got.hasReference], [undefined, undefined, false], '0 等於沒有昨收');
  got = await info({ ok: true, value: { reference: '738.12' } });
  assert.deepEqual([got.hasReference, got.fields], [true, ['reference: string']], '價格寫成文字也算有');
  got = await info({ ok: true, value: null });
  assert.deepEqual([got.ok, got.hasReference, got.fields], [true, false, []]);
  got = await info({ ok: false, error: { kind: 'http', status: 404, code: '404', message: '虛構' } });
  assert.deepEqual(got, { ok: false, error: { kind: 'http', status: 404, code: '404' }, hasReference: false, fields: [], others: 0 });
});

test('往前查：30 天到 7 年各 7 天、全部時段；UTC 的隔天算在範圍裡，再後面的不算；一段出錯不影響別段', async () => {
  const asked: { start: string; end: string }[] = [];
  const got = await probeUsDepth({ post: async (path, body) => {
    const b = body as { contract: unknown; start: string; end: string; sessions: unknown };
    assert.equal(path, '/api/v1/data/kbars');
    assert.deepEqual([b.contract, b.sessions], [{ code: 'SPY', exchange: 'ARCA', security_type: 'STK', region: 'US' }, ALL]);
    asked.push({ start: b.start, end: b.end });
    if (asked.length === 2) return { ok: false, error: { kind: 'http', status: 400 } } as Reply as never;
    if (asked.length === 3) return { ok: true, value: { datetime: [] } } as Reply as never;
    return { ok: true, value: {
      datetime: [`${b.start}T14:31:00Z`, `${b.start}T21:30:00Z`, `${usNext(b.end)}T00:59:00Z`, `${usNext(usNext(b.end))}T00:59:00Z`, '虛構'],
      Session: [2, 3, 3, 3, 3], Close: [738.12, 1, 1, 1, 1],
    } } as Reply as never;
  } }, { code: 'SPY', exchange: 'ARCA', fromList: true }, '2026-12-24');
  assert.deepEqual(asked[0], { start: '2026-11-24', end: '2026-11-30' });
  assert.deepEqual(got.map((d) => d.daysAgo), [30, 180, 365, 730, 1095, 1825, 2555]);
  assert.deepEqual([got[0]!.count, got[0]!.outside, got[0]!.sessions], [3, 2, { Regular: 1, AfterHours: 2 }]);
  assert.deepEqual([got[1]!.ok, got[1]!.error, got[1]!.count, got[1]!.sessions], [false, { kind: 'http', status: 400 }, 0, {}]);
  assert.deepEqual([got[2]!.ok, got[2]!.count, got[2]!.sessions], [true, 0, {}]);
  assert.equal(got[6]!.count, 3);
  assert.ok(!JSON.stringify(got).includes('738'));
});
const usNext = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

test('推播的事實：照代號與事件分開數時段、零股、會不會更新正規盤的價、小數位數與延遲；別的代號、別的事件不算', () => {
  const now = micros('2026-12-28T15:00:10Z');
  const facts = createUsFacts(new Set(['SPY']), () => now);
  const at = (secondsAgo: number) => now - secondsAgo * 1_000_000;
  const tick = (over: Record<string, unknown>) => facts.add({ event: 'tick_stk_us', data: JSON.stringify({ code: 'SPY', price: '738.12', session: 'Regular', updates_last: true, odd_lot: false, exchange_datetime: at(1), ...over }) });
  tick({});
  tick({ price: '738.1234', session: 'Overnight', updates_last: false, odd_lot: true, exchange_datetime: at(3) });
  tick({ price: 738, exchange_datetime: undefined, datetime: at(9) }); // 沒有交易所時間就用送出的時間
  tick({ datetime: at(5000) }); // 兩個時間都有：用交易所的（1 秒前）
  tick({ exchange_datetime: '738.12' }); // 看不懂的時間不算延遲（不能當成西元 738 年）
  tick({ code: 'NVDA' });
  facts.add({ event: 'tick_stk', data: '{"code":"SPY"}' });
  facts.add({ event: 'bidask_stk_us', data: JSON.stringify({ code: 'SPY', bid_price: ['738.12'], session: 'Regular', datetime: '2026-12-28T15:00:08Z' }) });
  facts.add({ event: 'bidask_stk_us', data: 'null' });
  const got = facts.result();
  assert.deepEqual(Object.keys(got).sort(), ['SPY.bidask_stk_us', 'SPY.tick_stk_us']);
  const { chars, ...tickFacts } = got['SPY.tick_stk_us']!;
  assert.deepEqual(tickFacts, { count: 5, sessions: { Regular: 4, Overnight: 1 }, updatesLast: 4, oddLot: 1, priceDecimals: 4, lagSeconds: { median: 3, max: 9 } }, '延遲 1、3、9、1 秒');
  assert.ok(chars > 300);
  assert.deepEqual([got['SPY.bidask_stk_us']!.count, got['SPY.bidask_stk_us']!.lagSeconds, got['SPY.bidask_stk_us']!.updatesLast], [1, { median: 2, max: 2 }, 0]);
  assert.ok(!JSON.stringify(got).includes('738'));
});

test('推播的事實：一筆都看不懂時間時延遲是 null；內容壞掉的丟出去、不留半筆（呼叫的地方接住）', () => {
  const facts = createUsFacts(new Set(['SPY']), () => 0);
  facts.add({ event: 'tick_stk_us', data: '{"code":"SPY"}' });
  assert.throws(() => facts.add({ event: 'tick_stk_us', data: '{' }));
  assert.deepEqual(facts.result()['SPY.tick_stk_us'], { count: 1, chars: 14, sessions: { other: 1 }, updatesLast: 0, oddLot: 0, priceDecimals: 0, lagSeconds: null });
});

test('整個試讀：清單裡沒有 SPY 時換交易所查商品資料，查得到的那個拿來查歷史 K 與訂閱；歷史 K 查最近 7 天；代號寫法不同時留著事件的欄位名稱', async () => {
  const asked: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  let listener: ((event: { event: string; data: string }) => void) | undefined;
  const got = await probeUs({
    get: async (path, query) => {
      if (path === '/api/v1/data/contracts') return { ok: true, value: { contracts: [], total: 0 } } as Reply as never;
      asked.push(`${path.split('/')[5]}@${query?.exchange}`);
      return (query?.exchange === 'NYSE' ? { ok: true, value: { instrument_type: 'ETF' } } : { ok: false, error: { kind: 'http', status: 404 } }) as Reply as never;
    },
    post: async (_path, body) => { bodies.push(body as Record<string, unknown>); return { ok: true, value: { success: true, datetime: ['虛構', '2026-12-22T14:31:00Z'], Session: [2, 2] } } as Reply as never; },
  }, (l) => { listener = l; }, () => micros('2026-12-28T15:00:00Z'), 60, async () => { listener?.({ event: 'tick_stk_us', data: '{"code":"SPY.US","price":"738.12"}' }); });
  assert.deepEqual(asked, ['SPY@ARCA', 'SPY@NYSE', 'NVDA@NASDAQ'], '查到就停；對照那一檔只試 NASDAQ');
  assert.deepEqual([got.targets.etf, got.info.SPY?.instrumentType], [{ code: 'SPY', exchange: 'NYSE', fromList: false }, 'ETF']);
  const kbars = bodies.filter((b) => b.start !== undefined).slice(0, 2);
  assert.deepEqual(kbars.map((b) => [b.start, b.end, (b.contract as { exchange: string }).exchange]), Array(2).fill(['2026-12-21', '2026-12-28', 'NYSE']));
  assert.deepEqual([got.bars.all.count, got.bars.all.returned, got.bars.all.labels], [1, 2, { Regular: 1 }]);
  assert.deepEqual([got.stream.matched, got.stream.fields, got.facts], [0, { tick_stk_us: ['code: string', 'price: string'] }, {}]);
  assert.ok(!JSON.stringify(got).includes('738'));
});

test('整個試讀：清單裡有 SPY 時照清單的交易所，商品資料查不到也不換別家', async () => {
  const asked: string[] = [];
  const got = await probeUs({
    get: async (path, query) => {
      if (path === '/api/v1/data/contracts') return { ok: true, value: { contracts: [{ code: 'SPY', exchange: 'NYSE' }], total: 1 } } as Reply as never;
      asked.push(`${path.split('/')[5]}@${query?.exchange}`);
      return { ok: false, error: { kind: 'timeout' } } as Reply as never;
    },
    post: async () => ({ ok: true, value: { success: true } }) as Reply as never,
  }, () => {}, () => micros('2026-12-28T15:00:00Z'), 60, async () => {});
  assert.deepEqual(asked, ['SPY@NYSE', 'NVDA@NASDAQ']);
  assert.deepEqual([got.targets.etf, got.info.SPY?.error], [{ code: 'SPY', exchange: 'NYSE', fromList: true }, { kind: 'timeout' }]);
});

test('整個試讀：什麼都查不到也走得完；給了不訂的原因就一筆都不訂', async () => {
  const posts: string[] = [];
  const denied = { ok: false, error: { kind: 'http', status: 403 } } as Reply;
  const got = await probeUs({ get: async () => denied as never, post: async (path) => { posts.push(path); return denied as never; } }, () => {}, () => micros('2026-12-28T15:00:00Z'), 60, async () => {}, () => '串流沒有連上');
  assert.deepEqual([got.today, got.contracts.ok, got.targets.etf.code, got.info.SPY?.ok, got.bars.regular.ok, got.bars.all.ok, got.snapshot.ok], ['2026-12-28', false, 'SPY', false, false, false, false]);
  assert.deepEqual([got.stream.skipped, got.stream.subscribed, got.facts], ['串流沒有連上', {}, {}]);
  assert.ok(posts.every((p) => !p.includes('/stream/')));
});
