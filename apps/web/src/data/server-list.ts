// 清單留在伺服器的市場（說明書的 listing 是 search；美股，docs/tasks/us-stocks.md 第 3 段）：打字、貼代號時問伺服器的 GET /api/search。
// 只問伺服器現在有跑的（hello、tradingDay 的 others 說的）；沒有就完全不問，台股、台指期照舊只在裝置上找。
// 查到過的代號記在這裡（只有代號，不是商品資料）：加進自選股、貼一串代號時認得它；名稱等有人要那一檔之後伺服器推來。
import { installedMarkets } from '@istock/sdk';
import type { InstrumentId, InstrumentInfo, Market, ServerList } from '@istock/sdk';
import { normalize } from '../search.ts';
import * as api from './api.ts';

/** 伺服器一次最多收幾個代號（apps/server/src/core/catalog.ts 的 CATALOG_CODES_MAX）、一個最長幾個字（CATALOG_QUERY_MAX）。 */
const CODES_PER_REQUEST = 100;
const QUERY_MAX = 40;

export class ServerListed implements ServerList {
  #markets: readonly Market[] = [];
  /** 查到過的：代號與完整的代碼 → 商品代碼。 */
  readonly #found = new Map<string, InstrumentId>();
  readonly #known: (code: string) => boolean;

  /** known：裝置自己認得的代號，不用問。 */
  constructor(known: (code: string) => boolean) { this.#known = known; }

  /** 伺服器現在跑哪幾個市場（市場規則的 id）。 */
  running(ids: readonly string[]): void {
    this.#markets = installedMarkets().filter((m) => m.rules.listing === 'search' && ids.includes(m.rules.id));
  }

  /** 這一檔是不是伺服器現在有跑的那種市場的。 */
  runs(id: InstrumentId): boolean { return this.#markets.some((m) => m.rules.venues.includes(id.slice(0, id.indexOf(':')))); }

  markets(): readonly string[] { return this.#markets.map((m) => m.rules.title); }

  /** 查到過的代號（或完整的代碼）是哪一檔。 */
  found(text: string): InstrumentId | undefined { return this.#found.get(normalize(text)); }

  async search(query: string): Promise<InstrumentInfo[]> {
    const q = normalize(query);
    if (!this.#markets.length || !q || q.length > QUERY_MAX) return [];
    return this.#keep(await api.searchInstruments({ q }));
  }

  async lookup(codes: readonly string[]): Promise<void> {
    if (!this.#markets.length) return;
    const ask = [...new Set(codes.filter((code) => !this.#known(code)).flatMap((code) => this.#bare(code)))];
    const batches: Promise<InstrumentInfo[]>[] = [];
    for (let i = 0; i < ask.length; i += CODES_PER_REQUEST) batches.push(api.searchInstruments({ codes: ask.slice(i, i + CODES_PER_REQUEST) }));
    for (const list of await Promise.all(batches)) this.#keep(list);
  }

  /** 拿去問的代號：完整的代碼去掉市場；別的市場的、太長的不問。 */
  #bare(text: string): string[] {
    let code = normalize(text);
    const at = code.indexOf(':');
    if (at >= 0) {
      if (!this.#markets.some((m) => m.rules.venues.includes(code.slice(0, at)))) return [];
      code = code.slice(at + 1);
    }
    return code && code.length <= QUERY_MAX ? [code] : [];
  }

  #keep(list: InstrumentInfo[]): InstrumentInfo[] {
    for (const { instrument, symbol } of list) for (const key of [instrument, symbol]) this.#found.set(normalize(key), instrument);
    return list;
  }
}
