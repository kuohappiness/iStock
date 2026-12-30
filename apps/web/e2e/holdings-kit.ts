// 庫存的端對端測試與量測共用：自編的庫存（apps/server/tests/support/holdings-server.ts 收）。全部是虛構的。
import { fileURLToPath } from 'node:url';
import type { ClosedPosition, HoldingsState, Position } from '@istock/sdk';
import { at, DAY } from './harness.ts';

export const HOLDINGS_SERVER = fileURLToPath(new URL('../../server/tests/support/holdings-server.ts', import.meta.url));

/** 一列：A001 這種代號、股數、均價（元）、券商那次的現價（元）。 */
export function position(code: string, quantity: number, avg: number, last: number, over: Partial<Position> = {}): Position {
  const side = over.side ?? 'long';
  return {
    accountRef: 'fake-S1', instrument: `SIM:${code}`, symbol: code, name: `虛構${code}`, kind: 'cash', side, currency: 'TWD', multiplier: 1, priceDecimals: 6,
    quantity, avgPrice: Math.round(avg * 1e6), lastPrice: Math.round(last * 1e6), unrealizedPnl: Math.round((last - avg) * quantity * (side === 'short' ? -1 : 1)),
    day: DAY, prevQuantity: quantity, dayBlocked: false, blocked: null, ...over,
  };
}
/** 今天賣光的一列：昨天收盤後有多少。 */
export const sold = (code: string, prevQuantity: number, over: Partial<ClosedPosition> = {}): ClosedPosition => ({ accountRef: 'fake-S1', instrument: `SIM:${code}`, kind: 'cash', side: 'long', day: DAY, prevQuantity, dayBlocked: false, ...over });
export function holdings(positions: Position[], over: Partial<HoldingsState> = {}): HoldingsState {
  return {
    accounts: [{ accountRef: 'fake-S1', at: at('20:00', '2026-11-30'), emptyAt: null, unreadableAt: null }],
    positions, notCovered: [], collecting: true, refresh: { state: 'idle', last: null, blocked: null }, ...over,
  };
}
