import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AlertEvent, InstrumentInfo } from '@istock/sdk';
import { cardText } from '../src/alert-card.ts';

const event = (instrument: string) => ({ instrument, condition: 'price-gte', value: 1_000_000, recvTs: 1_765_800_000_000_000 }) as unknown as AlertEvent;
const info = (symbol: string, name: string) => ({ symbol, name, priceDecimals: 4 }) as unknown as InstrumentInfo;

test('到價提示：美股寫英文名與代號，名稱還沒查到不寫兩次；台股只寫股名', () => {
  const says = (id: string, i?: InstrumentInfo) => { const t = cardText(event(id), i); return [t.name, t.code]; };
  assert.deepEqual(says('US:SPY', info('SPY', 'Sample 500 ETF')), ['Sample 500 ETF', 'SPY']);
  assert.deepEqual(says('US:SPY', info('SPY', 'SPY')), ['SPY', '']);
  assert.deepEqual(says('US:SPY'), ['SPY', '']);
  assert.deepEqual(says('SIM:A001', info('A001', '模擬一號')), ['模擬一號', '']);
});
