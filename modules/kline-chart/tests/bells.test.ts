// 觸發過的提醒落在哪一根 K 棒（src/bells.ts）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AlertEvent } from '@istock/sdk';
import { bellBars } from '../src/bells.ts';

const M = 60_000_000; // 一分鐘（微秒）
const bars = [0, 5, 10, 15].map((m) => ({ start: 1_000 * M + m * M })); // 5 分 K，四根
const ev = (over: Partial<AlertEvent>): AlertEvent => ({ id: 1, alertId: 'a', instrument: 'TW:A001', kind: 'trigger', tradingDay: '2026-12-12', recvTs: 0, late: 'no', via: 'trade', ...over } as AlertEvent);

test('觸發那一筆成交的時間落在哪一根：開始那一刻算那一根、根與根之間算前一根、最後一根之後算最後一根', () => {
  const at = (m: number) => ev({ tradeTs: 1_000 * M + m * M });
  assert.deepEqual(bellBars([at(0)], 'TW:A001', bars), [0]);
  assert.deepEqual(bellBars([at(7)], 'TW:A001', bars), [1]);
  assert.deepEqual(bellBars([at(10)], 'TW:A001', bars), [2]);
  assert.deepEqual(bellBars([at(40)], 'TW:A001', bars), [3]);
});

test('一根最多一個、由小到大；別檔、不是觸發的、比第一根早的不算；沒有成交時間的用伺服器收到的時間', () => {
  const events = [
    ev({ tradeTs: 1_000 * M + 16 * M }),
    ev({ tradeTs: 1_000 * M + 17 * M }),
    ev({ tradeTs: 1_000 * M + 1 * M, instrument: 'TW:A002' }),
    ev({ tradeTs: 1_000 * M + 6 * M, kind: 'unsure' }),
    ev({ tradeTs: 999 * M }),
    ev({ recvTs: 1_000 * M + 2 * M }),
  ];
  assert.deepEqual(bellBars(events, 'TW:A001', bars), [0, 3]);
  assert.deepEqual(bellBars(events, 'TW:A001', []), []);
});
