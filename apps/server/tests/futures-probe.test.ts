// 台指期第 0 段的試讀（src/sources/futures-probe.ts）的邊界：用假的 client 直接餵怪資料（獨立查核第 2 輪 3、4、8）。
// 和真的 shioaji 走一趟的測試在 sinopac-server.test.ts「futures-probe」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientError } from '@istock/adapter-sinopac';
import { localToMicros, marketDays } from '@istock/model';
import { createTickFacts, futuresFacts } from '../src/sources/futures-facts.ts';
import { errorOf, fieldsOf, probeBars, probeContracts, probeStream } from '../src/sources/futures-probe.ts';

type Reply = { ok: true; value: unknown } | { ok: false; error: ClientError };
const noSleep = async () => {};

test('錯誤碼：列過的或 4 位以內的數字才回，5 位以上的數字與其他字寫 other；訊息不回', () => {
  assert.deepEqual(errorOf({ kind: 'http', status: 403, code: 'FORBIDDEN', message: 'x' }), { kind: 'http', status: 403, code: 'FORBIDDEN' });
  assert.deepEqual(errorOf({ kind: 'http', status: 400, code: '1234' }), { kind: 'http', status: 400, code: '1234' });
  assert.deepEqual(errorOf({ kind: 'http', status: 400, code: '12345' }), { kind: 'http', status: 400, code: 'other' });
  assert.deepEqual(errorOf({ kind: 'http', status: 400, code: 'ZZCODE' }), { kind: 'http', status: 400, code: 'other' });
  assert.deepEqual(errorOf({ kind: 'timeout' }), { kind: 'timeout' });
});

test('欄位名稱：最多 60 個，連續 3 個數字、不像名稱的只數個數', () => {
  const many = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`f_${String.fromCharCode(97 + (i % 26))}${Math.floor(i / 26)}`, i]));
  const got = fieldsOf({ ...many, a123: 1, 'x y': 2 });
  assert.equal(got.fields.length, 60);
  assert.equal(got.others, 42);
  assert.ok(!got.fields.some((f) => f.startsWith('a123')));
});

test('商品檔：查滿 40 頁還沒完就標 truncated；每頁給得比要的少、讀到的比 total 少也標；total 不合理的不回', async () => {
  const full = (page: number) => Array.from({ length: 500 }, (_, i) => ({ code: `ZZ${page}x${i % 10}`, exchange: 'TAIFEX' }));
  let calls = 0;
  let got = await probeContracts({ get: async (_p, q) => { calls++; return { ok: true, value: { contracts: full(Number(q?.page)), max_page: 99 } } as Reply as never; } });
  assert.deepEqual([got.pages, got.truncated, calls], [40, true, 40]);
  // shioaji 每頁只給 100 筆、total 704、TXFR1 在第 2 頁：照 total 繼續查，查到空頁或讀滿為止
  const small = (page: number) => page > 8 ? [] : [...full(page).slice(0, page === 2 ? 99 : 100), ...(page === 2 ? [{ code: 'TXFR1', exchange: 'TAIFEX', target_code: 'TXFL6' }] : [])];
  got = await probeContracts({ get: async (_p, q) => ({ ok: true, value: { contracts: small(Number(q?.page)).slice(0, Number(q?.page) === 8 ? 4 : 100), total: 704 } }) as Reply as never });
  assert.deepEqual([got.pages, got.rows, got.total, got.truncated, got.found.TXFR1?.target], [8, 704, 704, false, 'TXFL6']);
  // total 說還有、卻給了空頁：停下、標沒查完
  got = await probeContracts({ get: async (_p, q) => ({ ok: true, value: { contracts: Number(q?.page) === 1 ? full(1).slice(0, 100) : [], total: 704 } }) as Reply as never });
  assert.deepEqual([got.pages, got.rows, got.truncated], [2, 100, true]);
  for (const total of [704.5, 2345678, -1]) {
    got = await probeContracts({ get: async () => ({ ok: true, value: { contracts: [], total } }) as Reply as never });
    assert.equal(got.total, undefined, `total ${total} 不回`);
  }
  // 月份代號最多 24 個（總數照數）；連續合約代號（TXFR1）不算月份代號
  const months = Array.from({ length: 30 }, (_, i) => ({ code: `TXF${String.fromCharCode(65 + (i % 12))}${i % 10}`, exchange: 'TAIFEX' }));
  got = await probeContracts({ get: async () => ({ ok: true, value: { contracts: [...months, { code: 'TXFR1', exchange: 'TAIFEX', target_code: 'TXFL6' }] } }) as Reply as never });
  assert.deepEqual([got.monthCount, got.monthCodes.length, got.found.TXFR1], [30, 24, { target: 'TXFL6', exchange: 'TAIFEX' }]);
});

test('歷史 K：不存在的日期、分鐘大於 59 的算看不懂；範圍外的另外數；時區的寫法分開數', async () => {
  const datetime = ['2026-12-08 15:00:00', '2026-12-15 04:59:00', '2026-12-16 00:01:00', '2026-12-07 23:59:00', '2026-12-17 08:46:00', '2026-12-10 09:60:00', '2026-12-10T01:00:00Z', '2026-12-10T09:00:00+0800', '2026-12-10T09:01:00+00:00'];
  let got = await probeBars({ post: async () => ({ ok: true, value: { datetime } }) as Reply as never }, 'TXFR1', 'TXFL6', '2026-12-08', '2026-12-15');
  assert.deepEqual([got.count, got.unparsed, got.first, got.last], [9, 1, '2026-12-08 15:00', '2026-12-10 09:01'], '結束日的隔天還算');
  assert.deepEqual(got.outOfRange, { before: 1, after: 1 });
  assert.deepEqual(got.zones, { none: 3, utc: 1, taipei: 1, otherOffset: 1 });
  // 跨年的範圍：字串比大小會放過不存在的日期，要先確認是真的日期
  got = await probeBars({ post: async () => ({ ok: true, value: { datetime: ['2026-87-65 12:34:00', '2026-12-31 15:00:00', '2027-02-30 09:00:00'] } }) as Reply as never }, 'TXFR1', null, '2026-12-28', '2027-01-04');
  assert.deepEqual([got.unparsed, got.first, got.last], [2, '2026-12-31 15:00', '2026-12-31 15:00']);
});

test('推播：送訂閱時丟例外，兩種照樣送退訂（各試兩次）；結束時清掉 tap；給了不訂的原因就一個請求都不送', async () => {
  const sent: string[] = [];
  let tapNow: unknown = 'unset';
  const tap = (l: unknown) => { tapNow = l; };
  const got = await probeStream({ post: async (path, body) => { sent.push(`${path}|${(body as { quote_type: string }).quote_type}`); throw new Error('boom'); } }, tap, 'TXFR1', 'TXFL6', 1, noSleep);
  assert.deepEqual(got.subscribed, { Tick: { ok: false, error: { kind: 'exception' } }, BidAsk: { ok: false, error: { kind: 'exception' } } });
  assert.equal(sent.filter((s) => s.startsWith('/api/v1/stream/unsubscribe')).length, 4);
  assert.equal(tapNow, undefined);
  sent.length = 0;
  const skipped = await probeStream({ post: async (path) => { sent.push(path); return { ok: true, value: { success: true } } as Reply as never; } }, tap, 'TXFR1', null, 1, noSleep, '串流沒有連上');
  assert.deepEqual([skipped.skipped, sent], ['串流沒有連上', []]);
});

test('推播：訂閱回 500、逾時（含 408）、409、429、被拒（其他 4xx、success 是 false）都照樣送退訂；被拒的才標 notNeeded', async () => {
  const cases: [Reply, boolean][] = [
    [{ ok: false, error: { kind: 'http', status: 500 } }, false],
    [{ ok: false, error: { kind: 'timeout' } }, false],
    [{ ok: false, error: { kind: 'http', status: 408 } }, false], // 逾時：那邊可能晚一點才訂上，不算被拒
    [{ ok: false, error: { kind: 'http', status: 409 } }, false], // 可能是前一次已經訂了：不算被拒
    [{ ok: false, error: { kind: 'http', status: 429, code: 'RATE_LIMITED' } }, false], // 限流：前一次留下的分不出來
    [{ ok: false, error: { kind: 'http', status: 403, code: 'FORBIDDEN' } }, true],
    [{ ok: true, value: { success: false } }, true],
  ];
  for (const [reply, notNeeded] of cases) {
    const sent: string[] = [];
    const got = await probeStream({ post: async (path) => { sent.push(path); return (path.endsWith('/subscribe') ? reply : { ok: true, value: { success: true } }) as never; } }, () => {}, 'TXFR1', null, 1, noSleep);
    assert.equal(sent.filter((p) => p.endsWith('/unsubscribe')).length, 2, JSON.stringify(reply));
    assert.equal(got.unsubscribed.Tick?.notNeeded === true, notNeeded, JSON.stringify(reply));
  }
});

test('推播：事件最多記 20 種，之後的算 other；回覆不多出指數用的欄位', async () => {
  let listener: ((e: { event: string; data: string }) => void) | undefined;
  const got = await probeStream({ post: async () => ({ ok: true, value: { success: true } }) as Reply as never }, (l) => { if (l) listener = l; }, 'TXFR1', null, 1, async () => {
    for (let i = 0; i < 25; i++) listener?.({ event: `ev_${String.fromCharCode(97 + i)}`, data: '{}' });
  });
  assert.equal(Object.keys(got.events).length, 21);
  assert.equal(got.events.other, 5);
  assert.ok(!('byKey' in got) && !('matchedBy' in got), '期貨的回覆照原本的形狀');
});

test('核對：參考價和推播反推的、累計量算到哪裡、成交金額的單位、成交的時間；都只回一不一樣', async () => {
  const days = marketDays('TAIFEX');
  // 12-16 的日盤 10:00：夜盤 700 口、日盤 100 口
  const now = localToMicros('TAIFEX', '2026-12-16', 10, 0);
  const ask = async (row: object, amount = 1) => {
    const seen = createTickFacts(days, () => now);
    const tick = { date: '2026-12-16', time: '10:00:00', close: '30050', price_chg: '50', chg_type: 2, simtrade: false };
    for (const more of [{}, { time: '10:00:30' }, { time: '10:05:00' }, { time: '09:55:00' }, { time: '14:20:00' }, { simtrade: true, close: '1' }]) seen.add({ event: 'tick_fop', data: JSON.stringify({ ...tick, ...more }) });
    seen.add({ event: 'tick_stk', data: '不是期貨的不看' });
    const datetime = ['2026-12-15 13:45:00', '2026-12-15 15:01:00', '2026-12-16 08:46:00', '2026-12-16 13:46:00'];
    const post = async (path: string) => ({ ok: true, value: path.endsWith('kbars') ? { datetime, Close: [9, 30000, 30000, 0], Volume: [999, 700, 100, 0], Amount: [999 * 9 * amount, 21_000_000 * amount, 3_000_000 * amount, 0] } : [{ datetime: '2026-12-16T09:59:59', close: 30050, change_price: 40, total_volume: 800, ...row }] });
    const get = async () => ({ ok: true, value: { reference: 30000, update_date: '2026/12/14' } });
    return futuresFacts({ get, post } as never, 'TXFR1', 'TXFL6', days, now, seen);
  };
  const got = await ask({});
  assert.deepEqual(got, {
    reference: { snapshot: 'different', ticks: 'same', updatedDaysAgo: 2, snapshotDay: 'today' }, volume: 'today', amount: 'points',
    ticks: { count: 6, trial: 1, ahead: 2, behind: 1, offSession: 1 },
  });
  assert.deepEqual([(await ask({ total_volume: 100 })).volume, (await ask({ total_volume: 400 })).volume, (await ask({}, 200)).amount, (await ask({}, 5)).amount], ['session', 'other', 'ntd', 'other']);
  // 還在夜盤：兩種算法一樣，不說
  const night = await ask({ datetime: '2026-12-15T21:00:00' });
  assert.equal(night.volume, 'unknown');
  const old = await ask({ datetime: '2026-12-14T21:00:00' });
  assert.deepEqual([old.reference.snapshotDay, old.volume], ['earlier', 'unknown']);
});

test('核對：查不到時都說不知道，不丟錯', async () => {
  const days = marketDays('TAIFEX');
  const now = localToMicros('TAIFEX', '2026-12-16', 10, 0);
  const fail = async () => ({ ok: false, error: { kind: 'timeout' } });
  assert.deepEqual(await futuresFacts({ get: fail, post: fail } as never, 'TXFR1', null, days, now, createTickFacts(days, () => now)), {
    reference: { snapshot: 'unknown', ticks: 'unknown', updatedDaysAgo: null, snapshotDay: 'unknown' }, volume: 'unknown', amount: 'unknown', ticks: { count: 0, trial: 0, ahead: 0, behind: 0, offSession: 0 },
  });
});
