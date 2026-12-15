// 到價提醒的條件與穿越規則（docs/tasks/first-release-batch1.md 第 4 段 4a、B1-4-1）：價位對齊、漲跌幅換算、哪些成交算數、穿越。
// 預期值都是手算寫死的（升降單位照證交所的表：10～50 元 0.05、50～100 元 0.1、100～500 元 0.5）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alertTag, alignPrice, changeLevel, countsForAlert, describeCondition, extremeLevel, formatBp, isDailyLevelCondition, isUpCondition, localTextToMicros, reached, shownLevel, step, TICK_RULES, unreachableToday } from '../src/index.ts';

const stock = TICK_RULES['tw-stock']!;
const etf = TICK_RULES['tw-etf']!;
const t = (hms: string) => localTextToMicros(`2026-12-01T${hms}`, 'TWSE');

test('B1-4-1 價位對不齊升降單位時存成最近的一檔（中間的往上；跨區間的往下用下面那一段的單位）', () => {
  assert.equal(alignPrice(stock, 4835), 4835); // 48.35 在 0.05 上
  assert.equal(alignPrice(stock, 4832), 4830); // 48.32 → 48.30
  assert.equal(alignPrice(stock, 4833), 4835); // 48.33 → 48.35
  assert.equal(alignPrice(stock, 10_025), 10_050); // 100.25：0.5 的中間，往上
  assert.equal(alignPrice(stock, 10_024), 10_000);
  assert.equal(alignPrice(stock, 1002), 1000); // 10.02 → 10.00
  assert.equal(alignPrice(stock, 1003), 1005); // 10.03 → 10.05
  assert.equal(alignPrice(stock, 999), 999); // 9.99 在 0.01 上
  assert.equal(alignPrice(etf, 5003), 5005); // ETF 50 元以上 0.05
  assert.throws(() => alignPrice(stock, 0));
  assert.throws(() => alignPrice(stock, 12.5));
});

test('B1-4-1 漲跌幅換算的價位：漲的往上取到升降單位、跌的往下取', () => {
  // 參考價 48.35：+3% = 49.8005 → 49.85；−3% = 46.8995 → 46.85。
  assert.equal(changeLevel(stock, 4835, 300, true), 4985);
  assert.equal(changeLevel(stock, 4835, 300, false), 4685);
  // 剛好在升降單位上的不動：參考價 50.00 +10% = 55.00、−10% = 45.00。
  assert.equal(changeLevel(stock, 5000, 1000, true), 5500);
  assert.equal(changeLevel(stock, 5000, 1000, false), 4500);
  // 跨過區間：參考價 98.00 +2.5% = 100.45 → 100.5（0.5 的區間）。
  assert.equal(changeLevel(stock, 9800, 250, true), 10_050);
  // 參考價 9.90 +1.05% = 10.00395 → 10.05；−0.01% = 9.89901 → 9.89。
  assert.equal(changeLevel(stock, 990, 105, true), 1005);
  assert.equal(changeLevel(stock, 990, 1, false), 989);
  assert.throws(() => changeLevel(stock, 4835, 0, true));
  assert.throws(() => changeLevel(stock, 4835, 9901, true));
  assert.throws(() => changeLevel(stock, 0, 100, true));
});

test('B1-4-1 剛好等於價位算到（≥、≤）', () => {
  assert.equal(reached('price.gte', 5000, 5000), true);
  assert.equal(reached('price.gte', 5000, 4990), false);
  assert.equal(reached('price.lte', 5000, 5000), true);
  assert.equal(reached('price.lte', 5000, 5010), false);
  assert.equal(reached('change.gte', 5500, 5500), true);
  assert.equal(reached('change.lte', 4500, 4500), true);
});

test('B1-4-1 試撮、零股、盤後定價、開盤前與 14:00 以後的成交不算', () => {
  assert.equal(countsForAlert({ ts: t('09:00:01') }, 'TWSE'), true);
  assert.equal(countsForAlert({ ts: t('13:30:00') }, 'TWSE'), true); // 收盤那一筆算進 13:29 那根
  assert.equal(countsForAlert({ ts: t('09:00:01'), trial: true }, 'TWSE'), false);
  assert.equal(countsForAlert({ ts: t('10:00:00'), session: 'oddlot' }, 'TWSE'), false);
  assert.equal(countsForAlert({ ts: t('14:00:00'), session: 'fixed' }, 'TWSE'), false);
  assert.equal(countsForAlert({ ts: t('08:59:59') }, 'TWSE'), false);
  assert.equal(countsForAlert({ ts: t('14:00:00') }, 'TWSE'), false);
});

test('穿越：還沒到 → 已經到才觸發；不知道的第一筆只定邊；今天觸發過的只換邊；已經到的離開變還沒到', () => {
  assert.deepEqual(step('price.gte', 5000, 'pending', 4990, false), { kind: 'same' });
  assert.deepEqual(step('price.gte', 5000, 'pending', 5000, false), { kind: 'trigger' });
  assert.deepEqual(step('price.gte', 5000, 'pending', 5100, true), { kind: 'side', side: 'met' });
  assert.deepEqual(step('price.gte', 5000, 'met', 5100, false), { kind: 'same' });
  assert.deepEqual(step('price.gte', 5000, 'met', 4990, false), { kind: 'side', side: 'pending' });
  assert.deepEqual(step('price.gte', 5000, 'unknown', 5100, false), { kind: 'side', side: 'met' });
  assert.deepEqual(step('price.gte', 5000, 'unknown', 4900, false), { kind: 'side', side: 'pending' });
  assert.deepEqual(step('price.lte', 5000, 'pending', 4900, false), { kind: 'trigger' });
  assert.deepEqual(step('change.lte', 4500, 'met', 4510, false), { kind: 'side', side: 'pending' });
});

test('今天碰不到：價位超出漲跌停；tag 與漲跌幅的寫法', () => {
  assert.equal(unreachableToday('price.gte', 5600, { limitUp: 5500, limitDown: 4500 }), true);
  assert.equal(unreachableToday('price.gte', 5500, { limitUp: 5500, limitDown: 4500 }), false);
  assert.equal(unreachableToday('price.lte', 4400, { limitUp: 5500, limitDown: 4500 }), true);
  assert.equal(unreachableToday('price.lte', 4400, {}), false);
  assert.equal(alertTag('a1', '2026-12-01'), 'alert:a1:2026-12-01');
  assert.equal(formatBp(300), '3%');
  assert.equal(formatBp(250), '2.5%');
  assert.equal(formatBp(1), '0.01%');
});

test('破當日低、過當日高（草稿 P10）：價位是最低減一、最高加一，比它低、高才算到；每天重算；寫給人看的寫當天的最低、最高', () => {
  assert.equal(extremeLevel('day.low', 4950), 4949);
  assert.equal(extremeLevel('day.high', 5080), 5081);
  assert.equal(isUpCondition('day.high'), true);
  assert.equal(isUpCondition('day.low'), false);
  assert.equal(isDailyLevelCondition('day.low') && isDailyLevelCondition('change.gte') && !isDailyLevelCondition('price.gte'), true);
  assert.equal(reached('day.low', 4949, 4950), false, '碰到最低不算');
  assert.equal(reached('day.low', 4949, 4945), true);
  assert.equal(reached('day.high', 5081, 5080), false);
  assert.equal(describeCondition({ condition: 'day.low', value: 0 }, 2, 4949), '破當日低（49.50）');
  assert.equal(describeCondition({ condition: 'day.high', value: 0 }, 2), '過當日高');
  // 畫在圖上、寫在清單上的價位寫當天的最低、最高
  assert.equal(shownLevel('day.low', 4949), 4950);
  assert.equal(shownLevel('day.high', 5081), 5080);
  assert.equal(shownLevel('price.gte', 5100), 5100);
  // 最高已經是漲停：今天碰不到
  assert.equal(unreachableToday('day.high', extremeLevel('day.high', 5500), { limitUp: 5500 }), true);
});
