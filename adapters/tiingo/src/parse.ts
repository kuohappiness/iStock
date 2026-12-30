// Tiingo 的日 K 換成我們的日 K 與價格調整（docs/tasks/us-stocks.md 第 4 段、docs/plans/core-formats.md 2.10）。
// 回應是一列一天的陣列，欄位出自官方文件〈End-of-Day〉的 2.1.2（雲端用 Python 套件 tiingo 0.16.1 附的真實格式範例對過）：
// - date：交易日，寫成那一天 UTC 的零點（"2015-01-02T00:00:00.000Z"），只取日期。
// - open、high、low、close、volume：那天正規盤的，沒還原過。只存這幾個（核心格式：還原一律自己照事件算）。
// - divCash：那天除息的配息（除息日那一列才不是 0）；splitFactor：那天的分割倍數，沒有是 1（1 拆 2 是 2、10 併 1 是 0.1）。
// - adj 開頭的：Tiingo 還原過的。不存，只拿 adjClose 對我們自己還原的算不算得對。
import { addDays, cumulativeFactors, isTradingDayText, localToMicros, parsePrice } from '@istock/sdk';
import type { Bar, CorporateAction, InstrumentId } from '@istock/sdk';
import { TiingoError } from './client.ts';

export const TIINGO_SOURCE = 'tiingo';
/** 兩個收盤價差多少算不一樣（規格第 4 段：0.1%）。 */
export const CLOSE_TOLERANCE = 0.001;
/** 美股的價格存 4 位小數（市場規則的 us-stock）。 */
const DECIMALS = 4;

export const differs = (a: number, b: number): boolean => !(Math.abs(a / b - 1) <= CLOSE_TOLERANCE);

export interface ParsedPrices {
  /** 照日期排、不重複。 */
  bars: Bar[];
  actions: CorporateAction[];
  /** 看不懂或不合理的列：價格、量、配息、分割有一個看不懂，那天的日 K 就不存；只有事件不合理的（配息比前收多）存日 K、不用事件。 */
  bad: number;
  /** 我們照事件還原的收盤和 Tiingo 的 adjClose 比過幾天、差超過 0.1% 的幾天。 */
  adjusted: { days: number; off: number };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const positive = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

/** 那一天美東的零點。查時差很慢（一萬多列會讓伺服器停 0.2 秒以上）：整個月同一個時差的只查一次，換日光節約時間的那個月才一天一天查。 */
function dayStarts(): (day: string) => number {
  const months = new Map<string, number | undefined>();
  const utc = (day: string) => Date.parse(`${day}T00:00:00Z`) * 1000;
  const offset = (day: string) => localToMicros('US', day) - utc(day);
  return (day) => {
    const month = day.slice(0, 7);
    if (!months.has(month)) {
      const first = offset(`${month}-01`);
      months.set(month, first === offset(addDays(`${month}-01`, 31)) ? first : undefined);
    }
    return utc(day) + (months.get(month) ?? offset(day));
  };
}

export function parsePrices(instrument: InstrumentId, body: unknown): ParsedPrices {
  if (!Array.isArray(body)) throw new TiingoError('format');
  const rows = new Map<string, Record<string, unknown>>();
  for (const row of body as unknown[]) {
    const day = isRecord(row) && typeof row.date === 'string' ? row.date.slice(0, 10) : '';
    // 日期看不懂不是一列壞掉，是格式變了：整份不收
    if (!isTradingDayText(day)) throw new TiingoError('format');
    rows.set(day, row as Record<string, unknown>);
  }
  const bars: Bar[] = [];
  const actions: CorporateAction[] = [];
  const adjClose: (number | undefined)[] = [];
  let bad = 0;
  const startOf = dayStarts();
  for (const [day, row] of [...rows].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const price = (name: string) => { const v = positive(row[name]); return v === undefined ? undefined : positive(parsePrice(v, DECIMALS).value); };
    const [open, high, low, close] = [price('open'), price('high'), price('low'), price('close')];
    const volume = typeof row.volume === 'number' && row.volume >= 0 && Number.isFinite(row.volume) ? Math.round(row.volume) : undefined;
    const cash = typeof row.divCash === 'number' && row.divCash >= 0 ? row.divCash : undefined;
    const split = positive(row.splitFactor);
    // 不知道那天有沒有配息、分割：當成沒有的話，漲跌與還原價會錯
    if (cash === undefined || split === undefined) { bad++; continue; }
    const start = startOf(day);
    // 時差只在週日凌晨換，交易日的 16:00 就是零點後 16 小時
    const ts = start + 16 * 3_600_000_000;
    const prevClose = bars.at(-1)?.close;
    // 第一列沒有前收，還原不到它以前：不用事件
    if (prevClose !== undefined && (cash > 0 || split !== 1)) {
      const referencePrice = Math.round((prevClose - cash * 10 ** DECIMALS) / split);
      if (referencePrice > 0) actions.push({ type: 'corporateAction', v: 0, instrument, source: TIINGO_SOURCE, ts, tradingDay: day, prevClose, referencePrice, kind: split === 1 ? 'dividend' : 'split' });
      else bad++;
    }
    if (open === undefined || high === undefined || low === undefined || close === undefined || volume === undefined || high < Math.max(open, close) || low > Math.min(open, close)) { bad++; continue; }
    bars.push({ type: 'bar', v: 0, instrument, source: TIINGO_SOURCE, interval: '1d', start, ts, tradingDay: day, open, high, low, close, volume, final: true });
    adjClose.push(positive(row.adjClose));
  }
  // 一列都看不懂：欄位改了，不是這幾天壞掉
  if (rows.size && !bars.length) throw new TiingoError('format');
  const factors = cumulativeFactors(bars, actions);
  const adjusted = { days: 0, off: 0 };
  bars.forEach((bar, i) => {
    const theirs = adjClose[i];
    if (theirs === undefined) return;
    adjusted.days++;
    if (differs(bar.close * factors[i]!, theirs * 10 ** DECIMALS)) adjusted.off++;
  });
  return { bars, actions, bad, adjusted };
}
