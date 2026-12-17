// 開 App 先畫的那一份（加快打開 App：docs/tasks/fast-open.md）：iOS 常把主畫面 App 清出記憶體，再打開時整個重新載入。
// 以前要等商品清單、自選股、全市場快照都經網路回來才畫得出自選股；現在先畫上次存在這台裝置上的自選股、股名、最後報價（灰的，
// 和斷線時一樣），連上之後再換成伺服器的。
// - 存在這個配對的 IndexedDB（idb.ts 的 meta），和日 K 一起：撤銷、換配對、💡 14 天沒通過驗證時整個刪掉；這一份自己也帶著
//   最後一次通過驗證的時間，超過 14 天的不用（一直離線、資料庫沒被刪的時候）。不存五檔、逐筆、分 K。
// - 💡 最多存 BOOT_LIMIT 檔：先存正在看的，再存畫面上那一組、其他自選股、最近看過的。
// - 只是先畫的：先畫的報價標成「上次存的」（cached），不算即時，伺服器的資料一到就整份換掉（不比時間新舊）。
import { isValidInstrument } from '@istock/sdk';
import type { InstrumentId, InstrumentInfo, Watchlist } from '@istock/sdk';
import { expired } from './validity.ts';
import type { QuoteState } from './state.ts';


export const BOOT_VERSION = 1;
/** 💡 最多存幾檔的股名與報價。 */
export const BOOT_LIMIT = 1_000;

/** 一檔的最後報價（QuoteState 裡畫一列要的那幾欄）。 */
export type BootQuote = Pick<QuoteState, 'instrument' | 'referencePrice' | 'last' | 'close' | 'day' | 'open' | 'high' | 'low' | 'volume' | 'dataTs'> & Partial<Pick<QuoteState, 'turnover'>>;

export interface BootState {
  v: typeof BOOT_VERSION;
  /** 存的時間（裝置的時鐘，毫秒）。 */
  savedAt: number;
  /** 裡面的資料最後一次通過伺服器驗證（要鑰匙的請求成功）的時間（裝置的時鐘，毫秒）：超過 VALIDATION_DAYS 天就不用（D-004 第 6 點）。 */
  validatedAt: number;
  watchlist: Watchlist;
  infos: InstrumentInfo[];
  quotes: BootQuote[];
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
/** 每一格都要過（照索引看：`.every` 會跳過稀疏陣列的空格；PR #234 第 2 輪 7）。 */
function all(x: unknown, ok: (item: unknown) => boolean): boolean {
  if (!Array.isArray(x)) return false;
  for (let i = 0; i < x.length; i++) if (!ok(x[i])) return false;
  return true;
}
const count = (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0;
const optionalNumber = (x: unknown) => x === undefined || finite(x);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const LIVE = new Set(['auto', 'always', 'snapshot']);

const okGroup = (g: unknown) => isObject(g) && typeof g.id === 'string' && typeof g.name === 'string' && finite(g.position) && count(g.revision)
  && LIVE.has(g.live as string) && all(g.items, isValidInstrument);
const okWatchlist = (w: unknown) => isObject(w) && finite(w.format) && count(w.groupsRevision) && all(w.groups, okGroup)
  && (w.notes === undefined || (isObject(w.notes) && Object.entries(w.notes).every(([id, note]) => isValidInstrument(id) && typeof note === 'string')));
const okInfo = (i: unknown) => isObject(i) && isValidInstrument(i.instrument) && typeof i.symbol === 'string' && typeof i.name === 'string'
  && typeof i.kind === 'string' && Number.isSafeInteger(i.priceDecimals) && (i.priceDecimals as number) >= 0 && (i.priceDecimals as number) <= 8 && typeof i.tickRule === 'string';
const okQuote = (q: unknown) => isObject(q) && isValidInstrument(q.instrument)
  && ['referencePrice', 'last', 'close', 'open', 'high', 'low', 'volume', 'turnover', 'dataTs'].every((k) => optionalNumber(q[k]))
  && (q.day === undefined || (typeof q.day === 'string' && DAY.test(q.day)));

/**
 * 讀回來的那一份每一欄都看得懂、而且 VALIDATION_DAYS 天內通過過伺服器的驗證才用；版本不同、壞掉的、太舊的當成沒有
 * （PR #234 獨立查核 2、7）。
 */
export function parseBoot(value: unknown, now: number): BootState | undefined {
  if (!isObject(value) || value.v !== BOOT_VERSION || !finite(value.savedAt) || !finite(value.validatedAt)) return undefined;
  // 超過期限、或比現在還晚（時鐘被調回去或資料被改過，PR #234 第 2 輪 2）：不用
  if (expired(value.validatedAt, now)) return undefined;
  const { watchlist, infos, quotes } = value;
  if (!okWatchlist(watchlist) || !all(infos, okInfo) || !all(quotes, okQuote)) return undefined;
  return value as unknown as BootState;
}

/** 要存的那幾檔：照順序取不重複的，最多 BOOT_LIMIT 檔。 */
export function bootIds(...lists: Iterable<InstrumentId>[]): InstrumentId[] {
  const out = new Set<InstrumentId>();
  for (const list of lists) for (const id of list) { if (out.size >= BOOT_LIMIT) return [...out]; out.add(id); }
  return [...out];
}

/** 存起來的那一份：試撮價不存（下次打開時多半已經不是試撮了），存最後一筆真的成交。 */
export function bootQuote(q: QuoteState): BootQuote {
  return { instrument: q.instrument, referencePrice: q.referencePrice, last: q.trial ? q.close : q.last, close: q.close, day: q.day, open: q.open, high: q.high, low: q.low, volume: q.volume, ...(q.turnover === undefined ? {} : { turnover: q.turnover }), dataTs: q.dataTs };
}
