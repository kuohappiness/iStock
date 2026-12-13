// 第一批 4d 提醒面板寫給人看的字：紀錄的標記（晚到、判斷不了、沒補查到、通知沒送到）、時間（中斷期間的不編時間）、
// 價格（成交或現價）、提醒的狀態。畫面的部分在 apps/web/e2e/alerts.e2e.ts。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros } from '@istock/sdk';
import type { Alert, AlertEvent } from '@istock/sdk';
import { alertStatus, eventMarks, eventPrice, eventWhen } from '../src/index.ts';

const DAY = '2026-12-04';
const t = (h: number, m: number, s = 0) => localToMicros('SIM', DAY, h, m, s);
const event = (extra: Partial<AlertEvent> = {}): AlertEvent => ({
  id: 1, alertId: 'a', instrument: 'SIM:A001', condition: 'price.gte', value: 5100, tradingDay: DAY, kind: 'trigger',
  tradeTs: t(10, 31, 5), price: 5100, recvTs: t(10, 31, 6), late: 'no', via: 'trade', push: 'sent', createdAt: 0, ...extra,
});
const alert = (extra: Partial<Alert> = {}): Alert => ({
  id: 'a', instrument: 'SIM:A001', condition: 'price.gte', value: 5100, enabled: true, daily: false, side: 'pending', level: 5100, revision: 0, createdAt: 0, updatedAt: 0, ...extra,
});

test('第一批 4d 紀錄的標記：晚到（快照另外寫）、判斷不了、沒補查到、通知沒送到；準時的沒有標記', () => {
  assert.deepEqual(eventMarks(event()), []);
  assert.deepEqual(eventMarks(event({ late: 'late', via: 'backfill' })), ['晚到']);
  assert.deepEqual(eventMarks(event({ late: 'late', via: 'snapshot' })), ['晚到（快照）']);
  assert.deepEqual(eventMarks(event({ kind: 'unsure', late: 'unknown' })), ['判斷不了']);
  assert.deepEqual(eventMarks(event({ kind: 'noBackfill', late: 'unknown', push: 'failed' })), ['沒補查到', '通知沒送到']);
  assert.deepEqual(eventMarks(event({ push: 'failed' })), ['通知沒送到']);
});

test('第一批 4d 紀錄的時間：有成交的寫成交時間；中斷期間碰到的寫中斷的時段、不編時間；快照寫判斷的時間；不是今天的加日期', () => {
  assert.equal(eventWhen(event(), 'SIM:A001', DAY), '10:31:05');
  const backfill = event({ tradeTs: undefined, via: 'backfill', late: 'late', gapFrom: t(9, 10), gapTo: t(9, 12), recvTs: t(10, 32, 5) });
  assert.equal(eventWhen(backfill, 'SIM:A001', DAY), '中斷 09:10～09:12', '不是補查完成的 10:32:05');
  assert.equal(eventWhen({ ...backfill, gapFrom: undefined }, 'SIM:A001', DAY), '中斷～09:12', '伺服器重開，看不出從幾點開始');
  assert.equal(eventWhen(event({ tradeTs: undefined, via: 'snapshot', late: 'late', recvTs: t(11, 0, 30) }), 'SIM:A001', DAY), '快照 11:00');
  assert.equal(eventWhen(event({ kind: 'noBackfill', instrument: undefined, tradeTs: undefined, via: 'backfill', gapFrom: t(9, 10), gapTo: t(9, 12) }), 'SIM:A002', DAY), '中斷 09:10～09:12');
  assert.equal(eventWhen(event(), 'SIM:A001', '2026-12-07'), '12/04 10:31:05');
  assert.equal(eventWhen(event(), undefined, '2026-12-07'), '12/04', '不知道哪個市場：不寫時間');
});

test('第一批 4d 紀錄的價格：成交觸發的寫「成交」，補查、快照的是判斷那一刻的「現價」', () => {
  assert.equal(eventPrice(event(), 2), '成交 51.00');
  assert.equal(eventPrice(event({ via: 'backfill', price: 5020 }), 2), '現價 50.20');
  assert.equal(eventPrice(event({ via: 'snapshot', price: 5020 }), 2), '現價 50.20');
  assert.equal(eventPrice(event({ price: undefined }), 2), '');
});

test('第一批 4d 提醒的狀態：停用、今天響過、等參考價、等第一筆成交、已經到了、改用快照、每天', () => {
  assert.equal(alertStatus(alert(), DAY, false), '');
  assert.equal(alertStatus(alert({ enabled: false }), DAY, false), '停用');
  assert.equal(alertStatus(alert({ enabled: false, lastTriggeredDay: DAY }), DAY, false), '已觸發、停用');
  assert.equal(alertStatus(alert({ daily: true, lastTriggeredDay: DAY, side: 'met' }), DAY, false), '今天響過・每天');
  assert.equal(alertStatus(alert({ condition: 'change.gte', value: 300, level: undefined }), DAY, false), '等今天的參考價');
  assert.equal(alertStatus(alert({ side: 'unknown' }), DAY, false), '等第一筆成交');
  assert.match(alertStatus(alert({ side: 'met' }), DAY, false), /價格已經到了：離開這個價位再回來才會響/);
  assert.equal(alertStatus(alert(), DAY, true), '改用快照，可能晚到');
});

test('個股頁的提醒：條件寫短的、還差多少 %、今天觸發過的是已觸發', async () => {
  const { shortCondition, distance, stockAlertState } = await import('../src/stock.ts');
  assert.equal(shortCondition({ condition: 'price.gte', value: 25500 }, 2), '≥ 255.00');
  assert.equal(shortCondition({ condition: 'price.lte', value: 8000 }, 2), '≤ 80.00');
  assert.equal(shortCondition({ condition: 'change.gte', value: 300 }, 2), '≥ +3.00%');
  assert.equal(shortCondition({ condition: 'change.lte', value: 250 }, 2), '≤ −2.50%');
  // 現價 251.50、價位 255.00：還要漲 1.39%
  assert.equal(distance(25500, 25150), '還差 +1.39%');
  assert.equal(distance(24000, 25000), '還差 −4.00%');
  assert.equal(distance(25000, 25000), '還差 0.00%');
  assert.equal(distance(undefined, 25000), undefined);
  assert.equal(distance(25000, undefined), undefined);
  assert.equal(stockAlertState({ enabled: true }, '2026-12-01'), 'waiting');
  assert.equal(stockAlertState({ enabled: false, lastTriggeredDay: '2026-12-01' }, '2026-12-01'), 'triggered');
  assert.equal(stockAlertState({ enabled: true, lastTriggeredDay: '2026-12-01' }, '2026-12-01'), 'triggered', '每天的提醒今天響過也算已觸發');
  assert.equal(stockAlertState({ enabled: false, lastTriggeredDay: '2026-11-30' }, '2026-12-01'), 'off');
});

test('電腦版左下「到價提醒」標籤的數字：0 不寫、超過 99 寫 99+', async () => {
  const { unseenBadge } = await import('../src/stock.ts');
  assert.equal(unseenBadge(0), '');
  assert.equal(unseenBadge(1), '1');
  assert.equal(unseenBadge(99), '99');
  assert.equal(unseenBadge(100), '99+');
});
