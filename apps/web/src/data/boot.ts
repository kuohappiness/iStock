// 開 App 先畫的那一份（加快打開 App：docs/tasks/fast-open.md）：iOS 常把主畫面 App 清出記憶體，再打開時整個重新載入。
// 以前要等商品清單、自選股、全市場快照都經網路回來才畫得出自選股；現在先畫上次存在這台裝置上的自選股、股名、最後報價（灰的，
// 和斷線時一樣），連上之後再換成伺服器的。
// - 存在這個配對的 IndexedDB（idb.ts 的 meta），和日 K 一起：撤銷、換配對、💡 14 天沒通過驗證時整個刪掉。不存五檔、逐筆、分 K。
// - 💡 最多存 BOOT_LIMIT 檔：先存正在看的，再存畫面上那一組、其他自選股、最近看過的。
// - 只是先畫的：先畫的報價標成「上次存的」（cached），不算即時，伺服器的資料一到就整份換掉（不比時間新舊）。
import type { InstrumentId, InstrumentInfo, Watchlist } from '@istock/sdk';
import type { QuoteState } from './state.ts';

export const BOOT_VERSION = 1;
/** 💡 最多存幾檔的股名與報價。 */
export const BOOT_LIMIT = 1_000;

/** 一檔的最後報價（QuoteState 裡畫一列要的那幾欄）。 */
export type BootQuote = Pick<QuoteState, 'instrument' | 'referencePrice' | 'last' | 'close' | 'day' | 'open' | 'high' | 'low' | 'volume' | 'dataTs'>;

export interface BootState {
  v: typeof BOOT_VERSION;
  /** 存的時間（裝置的時鐘，毫秒）。 */
  savedAt: number;
  watchlist: Watchlist;
  infos: InstrumentInfo[];
  quotes: BootQuote[];
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;
const num = (x: unknown) => x === undefined || (typeof x === 'number' && Number.isFinite(x));

/** 讀回來的那一份看得懂才用（版本不同、壞掉的當成沒有）。 */
export function parseBoot(value: unknown): BootState | undefined {
  if (!isObject(value) || value.v !== BOOT_VERSION || typeof value.savedAt !== 'number') return undefined;
  const { watchlist, infos, quotes } = value;
  if (!isObject(watchlist) || !Array.isArray(watchlist.groups) || !Array.isArray(infos) || !Array.isArray(quotes)) return undefined;
  for (const g of watchlist.groups) if (!isObject(g) || typeof g.id !== 'string' || typeof g.name !== 'string' || !Array.isArray(g.items)) return undefined;
  const okInfo = (i: unknown) => isObject(i) && typeof i.instrument === 'string' && typeof i.name === 'string' && typeof i.priceDecimals === 'number';
  const okQuote = (q: unknown) => isObject(q) && typeof q.instrument === 'string'
    && ['referencePrice', 'last', 'close', 'open', 'high', 'low', 'volume', 'dataTs'].every((k) => num(q[k]))
    && (q.day === undefined || typeof q.day === 'string');
  if (!infos.every(okInfo) || !quotes.every(okQuote)) return undefined;
  return value as unknown as BootState;
}

/** 要存的那幾檔：照順序取不重複的，最多 BOOT_LIMIT 檔。 */
export function bootIds(...lists: Iterable<InstrumentId>[]): InstrumentId[] {
  const out = new Set<InstrumentId>();
  for (const list of lists) for (const id of list) { if (out.size >= BOOT_LIMIT) return [...out]; out.add(id); }
  return [...out];
}

export function bootQuote(q: QuoteState): BootQuote {
  return { instrument: q.instrument, referencePrice: q.referencePrice, last: q.last, close: q.close, day: q.day, open: q.open, high: q.high, low: q.low, volume: q.volume, dataTs: q.dataTs };
}
