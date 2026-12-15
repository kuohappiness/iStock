// 模擬指數（大盤指數第 1 段，docs/tasks/market-index.md、D-011）：一檔 SIM:IX0001，沒有五檔、試撮、盤後定價、漲跌停與除權息。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, isOnTick, localParts } from '@istock/sdk';
import type { MarketData, Trade } from '@istock/sdk';
import { createSimAdapter, DEFAULT_CONFIG } from '../src/adapter.ts';
import { createClock } from '../src/clock.ts';
import type { ManualClock } from '../src/clock.ts';
import { createMarket } from '../src/market.ts';

const DAY = '2026-12-01';
const market = createMarket({ seed: 1, instruments: 20, scenario: 'normal' });
const index = market.find('SIM:IX0001')!;

test('模擬指數排在股票後面：種類 index、升降單位 tw-index、名稱模擬加權；股票的檔數不變', () => {
  assert.ok(index);
  assert.equal(market.instruments.length, 21);
  assert.equal(market.instruments.at(-1)!.id, 'SIM:IX0001');
  assert.deepEqual([index.kind, index.tickRuleName, index.name, index.symbol], ['index', 'tw-index', '模擬加權', 'IX0001']);
  assert.equal(market.instruments.filter((i) => i.kind === 'index').length, 1);
});

test('商品資料：指數的 lotSize 是 1；當日資料只有參考價（沒有漲跌停、當沖），參考價是 5 位數的點數', () => {
  const { instruments, days } = market.instrumentRecords(DAY, 0);
  const info = instruments.find((i) => i.instrument === 'SIM:IX0001')!;
  assert.deepEqual([info.kind, info.lotSize, info.tickRule, info.priceDecimals], ['index', 1, 'tw-index', 2]);
  const day = days.find((d) => d.instrument === 'SIM:IX0001')!;
  assert.equal(day.limitUp, undefined);
  assert.equal(day.limitDown, undefined);
  assert.equal(day.dayTrade, undefined);
  assert.ok(day.referencePrice >= 1_000_000 && day.referencePrice < 10_000_000, `5 位數的點數：${day.referencePrice}`);
});

test('一天的推播：只有成交（沒有五檔、試撮、盤後定價），09:00 開盤、收在 plan 的收盤；每一筆在升降單位上、一筆跳不到 1%', () => {
  const plan = market.plan(index, DAY);
  const events = [...market.dayEvents(index, DAY)];
  assert.ok(events.length > 100);
  assert.ok(events.every((e) => e.type === 'trade'), '沒有五檔');
  const trades = events as Trade[];
  assert.ok(trades.every((t) => !t.trial && t.session === undefined), '沒有試撮與盤後定價');
  assert.equal(localParts(trades[0]!.ts, 'SIM').microsOfDay, 9 * 3600 * 1_000_000);
  assert.equal(trades.at(-1)!.price, plan.close);
  for (const t of trades) assert.ok(isOnTick(index.rule, t.price));
});

test('模擬指數一路走向收盤：連續 20 個交易日，一筆都跳不到 0.5%（升降單位很小時不會被步數的上限卡住，最後一筆才跳過去）', () => {
  let day = market.calendar.onOrAfter('2026-11-02');
  for (let n = 0; n < 20; n++, day = market.calendar.onOrAfter(addDays(day, 1))) {
    const plan = market.plan(index, day);
    const trades = [...market.dayEvents(index, day)] as Trade[];
    for (let i = 1; i < trades.length; i++) {
      const jump = Math.abs(trades[i]!.price - trades[i - 1]!.price);
      assert.ok(jump * 200 < plan.referencePrice, `${day} 第 ${i} 筆跳了 ${jump}`);
    }
  }
});

test('轉接器：指數只有成交（liveKinds），直接訂五檔回 notSupported；股票不限定', async () => {
  const clock = createClock({ kind: 'manual', day: DAY }) as ManualClock;
  const got: MarketData[] = [];
  const sim = createSimAdapter({ config: { ...DEFAULT_CONFIG, instruments: 20 }, clock, emit: (d) => got.push(d) });
  assert.deepEqual(sim.liveKinds!('SIM:IX0001'), ['trade']);
  assert.equal(sim.liveKinds!('SIM:A001'), undefined);
  const book = await sim.subscribe('SIM:IX0001', 'book');
  assert.ok(!book.ok && book.error.code === 'notSupported');
  assert.ok((await sim.subscribe('SIM:IX0001', 'trade')).ok);
  const snaps = await sim.snapshots(['SIM:IX0001']);
  assert.ok(snaps.ok && snaps.value.length === 1);
  assert.equal(snaps.value[0]!.bidPrice, undefined, '快照沒有買賣價');
});
