// 清單留在伺服器的市場（說明書的 listing 是 search；美股，docs/tasks/us-stocks.md 第 1 段第 6 點）：伺服器與裝置共用的那一小塊。
import { serverListed, tickRule } from './market.ts';
import type { InstrumentInfo } from './protocol.ts';
import type { InstrumentId } from './types.ts';

/** GET /api/search：💡 打的字、一個代號最長幾個字；💡 一次最多問幾個代號（貼一串時裝置分批問）。 */
export const SEARCH_TEXT_MAX = 40;
export const SEARCH_CODES_MAX = 100;

/**
 * 清單留在伺服器的市場（說明書的 listing 是 search）還沒查過商品資料的那一檔，先用的一份：名稱就是代號，種類當成股票
 * （這種市場各種類的規則要一樣）。別的市場是 undefined。只看代碼，不知道有沒有這一檔。
 */
export function provisionalInfo(instrument: InstrumentId): InstrumentInfo | undefined {
  const at = instrument.indexOf(':');
  const kind = serverListed(instrument.slice(0, at))?.rules.kinds.stock;
  if (!kind) return undefined;
  const symbol = instrument.slice(at + 1);
  return { instrument, symbol, name: symbol, kind: 'stock', priceDecimals: tickRule(kind.tickRule).decimals, tickRule: kind.tickRule };
}
