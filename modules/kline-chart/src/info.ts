// 電腦版 K 線左上角的十字線資訊列（docs/tasks/desktop-layout.md 第 4 段第 3 點，草稿 P07）：
// 游標那一根的開高低收、和前一根收盤比的漲跌與幅度、量（張）。日期（date）不寫在畫面上（草稿 P10：看時間軸的標籤），給測試讀。
// 純計算，Node 也載得了。
import { chartTime, formatLots, formatPrice, formatYi, minutesOf } from '@istock/sdk';
import type { Bar, ChartInterval, InstrumentId } from '@istock/sdk';

const WEEKDAY = '日一二三四五六';
const pad = (n: number) => String(n).padStart(2, '0');

/** 那一根寫成日期：日、週 K 是 2026/12/10 四，月 K 是 2026/12，分 K 是 12/10 四 10:32（分 K 照畫面用的時區，日期照交易日）。 */
export function barDate(start: Bar['start'], id: InstrumentId, interval: ChartInterval): string {
  return chartDate(chartTime(start, id, interval), interval);
}

/** 圖上的時間（chartTime：「當地時間當成 UTC」的秒數，用 getUTC* 讀出來就是當地的年月日時分）寫成日期，寫法同 barDate。 */
export function chartDate(seconds: number, interval: ChartInterval): string {
  const t = new Date(seconds * 1000);
  const y = t.getUTCFullYear(), mo = pad(t.getUTCMonth() + 1), d = pad(t.getUTCDate()), w = WEEKDAY[t.getUTCDay()]!;
  if (interval === '1mo') return `${y}/${mo}`;
  if (minutesOf(interval) !== undefined) return `${mo}/${d} ${w} ${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`;
  return `${y}/${mo}/${d} ${w}`;
}

/**
 * 時間軸的刻度（電腦版，草稿 P07）：年寫 2026、月寫 3月、日寫 16；時分照圖表預設（回 null）。
 * kind 是 Lightweight Charts 的 TickMarkType（0 年、1 月、2 日、3 以後是時分）。
 */
export function tickLabel(seconds: number, kind: number): string | null {
  const t = new Date(seconds * 1000);
  if (kind === 0) return String(t.getUTCFullYear());
  if (kind === 1) return `${t.getUTCMonth() + 1}月`;
  if (kind === 2) return String(t.getUTCDate());
  return null;
}

/** 成交量那一格畫的高度：大盤指數畫成交金額（億，大盤指數第 3 段；那一根沒有成交金額畫 0），其他畫量。 */
export const volumeValue = (bar: Bar, amount: boolean): number => (amount ? (bar.turnover ?? 0) / 1e8 : bar.volume);

export interface BarInfo {
  date: string;
  /** 開、高、低、收（照這個順序）。 */
  prices: { label: string; value: string }[];
  /** 和前一根收盤比；第一根沒有前一根是 undefined。 */
  change?: { dir: 'up' | 'down' | 'flat'; diff: string; pct: string };
  /** 量（張，期貨是口，美股是股）；指數是成交金額（億，不帶單位）。 */
  volume: string;
}

/** at 那一根的資訊列（prev 是前一根，沒有就不寫漲跌）。價格是整數（照 decimals 位小數）；還原 K 乘上因子會有小數，先四捨五入到最小單位，漲跌也用四捨五入後的收盤算，和畫面上兩個收盤的差對得上。 */
export function infoText(bar: Bar, prev: Pick<Bar, 'close'> | undefined, decimals: number, interval: ChartInterval, id: InstrumentId, amount = false, kind = ''): BarInfo {
  const p = (v: number) => formatPrice(Math.round(v), decimals);
  const info: BarInfo = {
    date: barDate(bar.start, id, interval),
    prices: [{ label: '開', value: p(bar.open) }, { label: '高', value: p(bar.high) }, { label: '低', value: p(bar.low) }, { label: '收', value: p(bar.close) }],
    volume: amount ? formatYi(bar.turnover, false) : formatLots(bar.volume, { kind, instrument: id }),
  };
  const prevClose = prev ? Math.round(prev.close) : 0;
  if (prevClose > 0) {
    const diff = Math.round(bar.close) - prevClose;
    const pct = (diff / prevClose) * 100;
    info.change = { dir: diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat', diff: p(Math.abs(diff)), pct: `${pct > 0 ? '+' : ''}${pct.toFixed(2)}%` };
  }
  return info;
}
