import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AlertEvent, InstrumentInfo } from '@istock/sdk';
import { cardText } from '../src/alert-card.ts';

const event = (instrument: string) => ({ instrument, condition: 'price-gte', value: 1_000_000, recvTs: 1_765_800_000_000_000 }) as unknown as AlertEvent;
const info = (symbol: string, name: string) => ({ symbol, name, priceDecimals: 4 }) as unknown as InstrumentInfo;

test('到價提示：美股寫代號（英文名太長，放不下條件）；台股寫股名', () => {
  const says = (id: string, i?: InstrumentInfo) => cardText(event(id), i).name;
  assert.deepEqual([says('US:SPY', info('SPY', 'Sample 500 ETF')), says('US:SPY')], ['SPY', 'SPY']);
  assert.deepEqual([says('SIM:A001', info('A001', '模擬一號')), says('SIM:A001')], ['模擬一號', 'A001']);
});
