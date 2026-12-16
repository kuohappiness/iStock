// 成交那一格寫什麼（手機與電腦共用）：成交價；試撮中是試撮價（列上另外標「試撮」）；今天還沒成交（開盤前、整天沒成交）
// 先寫參考價（昨收），淡色、不算漲跌，看得出是昨天的價格。
import { formatPrice } from '@istock/sdk';
import type { Quote } from '@istock/sdk';

/** 今天還沒有成交、也不是試撮：成交那一格寫的是參考價。 */
export const isReference = (q: Quote | undefined): boolean => q?.last === undefined && q?.referencePrice !== undefined;

/** 成交那一格的字：成交價（試撮中是試撮價）；還沒成交寫參考價；都沒有是「—」。 */
export function lastText(q: Quote | undefined): string {
  const price = q?.last ?? q?.referencePrice;
  return price === undefined ? '—' : formatPrice(price, q?.priceDecimals ?? 2);
}
