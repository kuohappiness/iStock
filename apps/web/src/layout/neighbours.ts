// 換檔列的上一檔、下一檔（switch-bar.ts 用）：純計算、不碰 DOM，Node 的測試載得了。
import type { InstrumentId } from '@istock/sdk';

/** 上一檔、下一檔與目前是第幾檔（頭尾接起來）；不在清單裡或不到兩檔時是 undefined。 */
export function neighbours(order: readonly InstrumentId[], current: InstrumentId | undefined): { prev: InstrumentId; next: InstrumentId; index: number; total: number } | undefined {
  const i = current === undefined ? -1 : order.indexOf(current);
  const n = order.length;
  if (i < 0 || n < 2) return undefined;
  return { prev: order[(i - 1 + n) % n]!, next: order[(i + 1) % n]!, index: i + 1, total: n };
}
