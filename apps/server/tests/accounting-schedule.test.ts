// 帳務每天的收集什麼時候查什麼（src/accounting/schedule.ts）：只有判斷，時間與資料庫的進度都由測試給。
import '../src/markets.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AccountProgress } from '@istock/accounting';
import { marketDays } from '@istock/model';
import { backfillNext, dueKinds, nextTry, realizedRanges, recheckDue, retryAt, slotAt, usDay } from '../src/accounting/schedule.ts';
import type { Slot } from '../src/accounting/schedule.ts';

const at = (text: string) => Date.parse(`${text}:00+08:00`);
const [tw, futures, us] = [marketDays('TWSE'), marketDays('TAIFEX'), marketDays('US')];
const slot = (text: string): Slot | undefined => slotAt(at(text), tw, futures);
const progress = (over: Partial<AccountProgress> = {}): AccountProgress => ({ account: 'sinopac-S1', source: 'sinopac', type: 'securities', days: {}, unsettled: [], realized: undefined, recheck: [], missingLots: [], checks: [], unknownVenue: 0, lastFetchedAt: undefined, ...over });

test('哪個時間在哪一段：交易日 14:45、20:30，過了午夜到下一個交易日 08:45', () => {
  // 2026-12-24 星期四、12-25 休市、12-28 星期一。
  for (const [text, id] of [
    ['2026-12-24T14:44', undefined], ['2026-12-24T14:45', '2026-12-24/close'], ['2026-12-24T14:56', '2026-12-24/close'], ['2026-12-24T14:57', undefined], ['2026-12-24T20:29', undefined],
    ['2026-12-24T20:30', '2026-12-24/daily'], ['2026-12-24T23:59', '2026-12-24/daily'], ['2026-12-25T00:00', '2026-12-24/late'],
    // 休市日與週末還補得到前一個交易日的，沒有自己的。
    ['2026-12-25T14:45', '2026-12-24/late'], ['2026-12-25T20:30', '2026-12-24/late'], ['2026-12-27T21:00', '2026-12-24/late'],
    ['2026-12-28T08:44', '2026-12-24/late'], ['2026-12-28T08:45', undefined], ['2026-12-28T10:00', undefined], ['2026-12-28T20:30', '2026-12-28/daily'],
  ] as const) assert.equal(slot(text)?.id, id, text);
  assert.equal(slot('2026-12-24T21:00')!.until, at('2026-12-28T09:00'), '下一個交易日開盤之後查到的不算');
  assert.equal(slot('2026-12-24T14:45')!.until, at('2026-12-24T15:00'), '夜盤開了就不算');
  assert.equal(slotAt(at('2026-12-24T14:45'), tw, undefined), undefined, '沒開期貨市場');
});

test('失敗之後再試：晚上隔 5、10、20、40、60 分鐘最多 6 次；隔天早上第 1 次馬上，後面的等到 07:00', () => {
  const [night, morning, close] = [slot('2026-12-28T20:30')!, slot('2026-12-29T00:10')!, slot('2026-12-28T14:45')!];
  const minutes = (kind: Slot['kind'], n: number) => (retryAt(kind, n, 0)) / 60_000;
  assert.deepEqual([1, 2, 3, 4, 5].map((n) => minutes('daily', n)), [5, 10, 20, 40, 60]);
  assert.deepEqual([minutes('close', 1), minutes('close', 2), minutes('late', 1), minutes('late', 2)], [3, 3, 30, 30]);
  const tried = (n: number, nextAt: number) => ({ n, nextAt, reason: 'timeout' });
  assert.equal(nextTry(night, undefined), at('2026-12-28T20:30'));
  assert.equal(nextTry(night, tried(5, 123)), 123);
  assert.equal(nextTry(night, tried(6, 123)), undefined);
  assert.equal(nextTry(morning, undefined), at('2026-12-28T20:30'), '剛恢復就馬上補');
  assert.equal(nextTry(morning, tried(1, at('2026-12-29T00:40'))), at('2026-12-29T07:00'), '半夜失敗的，開盤前再試');
  assert.equal(nextTry(morning, tried(2, at('2026-12-29T07:31'))), at('2026-12-29T07:31'));
  assert.equal(nextTry(morning, tried(3, 0)), undefined);
  assert.equal(nextTry(close, tried(3, 0)), undefined);
  // 連假：早上的那幾次在下一個交易日開盤前，不是休市的早上。
  assert.equal(nextTry(slot('2026-12-25T03:00')!, tried(1, 0)), at('2026-12-28T07:00'));
});

test('該查哪幾種：過了午夜餘額、交割款補不回來；查到的不重查；可疑的不在這裡重查', () => {
  const [night, morning, close] = [slot('2026-12-28T20:30')!, slot('2026-12-29T07:00')!, slot('2026-12-28T14:45')!];
  const due = (s: Slot, type: 'S' | 'F' | 'H', p: AccountProgress | undefined, now: string) => dueKinds(s, type, p, at(now), us);
  assert.deepEqual(due(night, 'S', undefined, '2026-12-28T20:30'), ['balance', 'settlements', 'positions', 'realized']);
  assert.deepEqual(due(morning, 'S', undefined, '2026-12-29T07:00'), ['positions', 'realized']);
  assert.deepEqual(due(close, 'S', undefined, '2026-12-28T14:45'), []);
  assert.deepEqual(due(close, 'F', undefined, '2026-12-28T14:45'), ['margin', 'positions']);
  assert.deepEqual(due(night, 'F', undefined, '2026-12-28T20:30'), ['realized'], '夜盤開了，庫存與保證金已經混進下一天');
  assert.deepEqual(due(night, 'H', undefined, '2026-12-28T20:30'), ['balance', 'settlements', 'positions', 'realized']);
  assert.deepEqual(due(night, 'H', undefined, '2026-12-28T23:00'), ['realized'], '美股又開盤了，分不清是哪一天的');
  const realized = (next: string) => ({ from: '2026-12-01', start: '2026-12-14', firstRows: undefined, next });
  const done = progress({ days: { balance: ['2026-12-28'], settlements: ['2026-12-28'], positions: ['2026-12-28'] }, realized: realized('2026-12-29') });
  assert.deepEqual(due(night, 'S', done, '2026-12-28T20:30'), []);
  assert.deepEqual(due(night, 'S', { ...done, realized: realized('2026-12-28') }, '2026-12-28T20:30'), ['realized'], '今天的還沒查過');
  assert.deepEqual(due(morning, 'S', { ...done, realized: realized('2026-12-29') }, '2026-12-29T07:00'), [], '早上只要查到前一天');
  const micros = at('2026-12-28T20:30') * 1000;
  const empty = progress({ ...done, days: { balance: ['2026-12-28'], settlements: ['2026-12-28'] }, unsettled: [{ day: '2026-12-28', state: 'suspicious' }], recheck: [{ what: 'positions', day: '2026-12-28', at: micros }] });
  assert.deepEqual(due(night, 'S', empty, '2026-12-28T20:35'), []);
  assert.deepEqual(due(night, 'S', { ...empty, recheck: [], unsettled: [{ day: '2026-12-28', state: 'lots_missing' }] }, '2026-12-28T20:35'), ['positions'], '缺明細的要重查');
  // 可疑的：10 分鐘後、最多兩次、只看這一段查到的。
  assert.deepEqual(recheckDue(night, empty, undefined)?.at, at('2026-12-28T20:40') + 20_000);
  assert.equal(recheckDue(night, empty, { n: 0, nextAt: 0, reason: 'ok', rechecks: 2 }), undefined);
  assert.equal(recheckDue(slot('2026-12-29T20:30')!, empty, undefined), undefined, '昨天的可疑，今天照常查就會再看到');
});

test('複委託的那一天：最近一個收盤了的美股交易日，又開盤了就不知道', () => {
  assert.equal(usDay(at('2026-12-28T20:30'), us), '2026-12-24', '12-25 休市');
  assert.equal(usDay(at('2026-12-29T20:30'), us), '2026-12-28');
  assert.equal(usDay(at('2026-12-29T06:30'), us), '2026-12-28', '剛收盤');
  assert.equal(usDay(at('2026-12-29T04:00'), us), undefined, '還在盤中');
});

test('已實現查哪幾天：最近 10 個交易日，或第一個沒查過的日子起，中間沒有洞；太長的照月分開', () => {
  const ranges = (text: string, next?: string) => realizedRanges(at(text), tw, next).map((r) => `${r.from}~${r.to}`);
  assert.deepEqual(ranges('2026-12-28T20:30'), ['2026-12-14~2026-12-28'], '往前 10 個交易日（12-25 休市）');
  assert.deepEqual(ranges('2026-12-28T20:30', '2026-12-28'), ['2026-12-14~2026-12-28']);
  assert.deepEqual(ranges('2026-12-29T07:00', '2026-12-28'), ['2026-12-14~2026-12-28'], '今天的帳還沒算數，只到昨天');
  assert.deepEqual(ranges('2026-12-28T20:30', '2026-12-05'), ['2026-12-05~2026-12-28']);
  assert.deepEqual(ranges('2026-12-28T20:30', '2026-10-20'), ['2026-10-20~2026-10-31', '2026-11-01~2026-11-30', '2026-12-01~2026-12-28']);
});

test('往回補的下一個月：從最早查過的那天往前，連續 24 個月沒有資料就停', () => {
  const next = (from: string, firstRows?: string, start = '2026-12-14') => { const r = backfillNext({ from, start, firstRows, next: '2026-12-29' }); return r && `${r.from}~${r.to}`; };
  assert.equal(backfillNext(undefined), undefined);
  assert.equal(next('2026-12-14'), '2026-12-01~2026-12-13');
  assert.equal(next('2026-12-01'), '2026-11-01~2026-11-30');
  assert.equal(next('2025-01-01'), '2024-12-01~2024-12-31');
  assert.equal(next('2024-12-01'), undefined, '一筆都沒有：從開始收集的那個月往前 24 個月');
  assert.equal(next('2024-12-01', '2025-06-01'), '2024-11-01~2024-11-30', '從有資料的最早那個月重新數');
  assert.equal(next('2023-06-01', '2025-06-01'), undefined);
  assert.equal(next('2011-12-01', '2011-12-01'), undefined, '最多 15 年');
});
