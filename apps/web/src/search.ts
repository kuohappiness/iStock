// 代號搜尋（docs/tasks/first-release-batch1.md 3a）：不碰 DOM、不碰網路的部分，Node 的測試直接跑（apps/web/tests/search.test.ts）。
// - 搜的是裝置上已經有的商品清單（/api/instruments），不另外問伺服器。
// - 比對順序：代號完全相同 > 代號開頭相同 > 名稱開頭相同 > 名稱包含；代號也比標準代號冒號後面那段（指數畫面上是 TAIEX、打 IX0001 也找得到）；市場的代碼（打 TAIFEX 找得到台指期）要打滿 3 個字、排最後；同一級照股票、ETF、其他排，再照代號（短的在前）。
// - 全形英數轉半形、大小寫不分（NFKC 再轉大寫）。
// - 最近選過的 10 檔存在裝置上（localStorage；撤銷配對時跟著 istock. 開頭的一起清掉）。
import type { InstrumentId, InstrumentInfo } from '@istock/sdk';

/** 💡 最多列幾筆。 */
export const SEARCH_LIMIT = 20;
/** 💡 最近選過的留幾檔。 */
export const RECENT_LIMIT = 10;
export const RECENT_KEY = 'istock.search.recent'; // leak-ok: localStorage 的鍵名，不是金鑰

/** 全形英數與空白轉半形、轉大寫、去掉前後空白。 */
export const normalize = (text: string): string => text.normalize('NFKC').toUpperCase().trim();

/** 打市場代碼找的只有期貨市場：TWSE、TPEX 底下有兩千多檔，列出來沒有用。 */
const BY_VENUE: ReadonlySet<string> = new Set(['TAIFEX']);

interface Entry { info: InstrumentInfo; symbol: string; code: string; name: string; venue: string; kind: number }

export interface SearchIndex { readonly entries: readonly Entry[] }

const kindRank = (kind: string): number => (kind === 'stock' ? 0 : kind === 'etf' ? 1 : 2);

/** 商品清單換了才重建（3,000 檔一次約幾毫秒）；每打一個字只掃一遍。 */
export function buildIndex(list: readonly InstrumentInfo[]): SearchIndex {
  return {
    entries: list.map((info) => {
      const at = info.instrument.indexOf(':');
      const venue = info.instrument.slice(0, at);
      return { info, symbol: normalize(info.symbol), code: normalize(info.instrument.slice(at + 1)), name: normalize(info.name), venue: BY_VENUE.has(venue) ? venue : '', kind: kindRank(info.kind) };
    }),
  };
}

/** 打的字比對商品清單，最多 limit 筆。沒打字（或只有空白）回空的。 */
export function search(index: SearchIndex, query: string, limit = SEARCH_LIMIT): InstrumentInfo[] {
  const q = normalize(query);
  if (!q) return [];
  const hits: { entry: Entry; tier: number }[] = [];
  for (const entry of index.entries) {
    const tier = entry.symbol === q || entry.code === q ? 0 : entry.symbol.startsWith(q) || entry.code.startsWith(q) ? 1 : entry.name.startsWith(q) ? 2 : entry.name.includes(q) ? 3 : q.length >= 3 && entry.venue.startsWith(q) ? 4 : -1;
    if (tier >= 0) hits.push({ entry, tier });
  }
  hits.sort((a, b) => a.tier - b.tier || a.entry.kind - b.entry.kind || a.entry.symbol.length - b.entry.symbol.length
    || (a.entry.symbol < b.entry.symbol ? -1 : a.entry.symbol > b.entry.symbol ? 1 : 0));
  return hits.slice(0, limit).map((h) => h.entry.info);
}

/** localStorage 的那兩個方法（測試換成記憶體的）。 */
export interface KeyValueStorage { getItem(key: string): string | null; setItem(key: string, value: string): void }

/** 最近選過的（新的在前）。讀不到、存不了（隱私模式）時只記在這次打開的記憶體裡。 */
export class RecentPicks {
  #list: InstrumentId[];
  readonly #storage: KeyValueStorage | undefined;

  constructor(storage: KeyValueStorage | undefined) {
    this.#storage = storage;
    let stored: unknown = [];
    try { stored = JSON.parse(storage?.getItem(RECENT_KEY) ?? '[]'); } catch { /* 當成空的 */ }
    this.#list = Array.isArray(stored) ? stored.filter((x): x is string => typeof x === 'string').slice(0, RECENT_LIMIT) : [];
  }

  list(): readonly InstrumentId[] { return this.#list; }

  add(id: InstrumentId): void {
    this.#list = [id, ...this.#list.filter((x) => x !== id)].slice(0, RECENT_LIMIT);
    try { this.#storage?.setItem(RECENT_KEY, JSON.stringify(this.#list)); } catch { /* 存不了也照常 */ }
  }
}
