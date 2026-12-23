// 頂端指數的純計算（不碰 DOM，Node 的測試直接載入）：要寫的字、今天的小走勢的點。
import { change, dayAxis, formatPct, formatPrice, localParts, parseInstrumentId } from '@istock/sdk';
import type { Bar, InstrumentId, Quote } from '@istock/sdk';

export interface TopText {
  /** 指數（沒有成交是「—」）。 */
  last: string;
  /** 漲跌點數：只寫數字，方向看 dir（畫面用三角形標，不寫 +／−）。 */
  diff: string;
  /** 漲跌幅，例如 +0.53%。 */
  pct: string;
  dir: 'up' | 'down' | 'flat' | '';
  /** 讀螢幕念的一句，例如「加權 23456.78，上漲 123.45 點，+0.53%」。 */
  label: string;
}

export function topText(name: string, q: Quote | undefined): TopText {
  const d = q?.priceDecimals ?? 2;
  const last = q?.last === undefined ? '—' : formatPrice(q.last, d);
  const c = change(q?.last, q?.referencePrice);
  const diff = c ? formatPrice(Math.abs(c.diff), d) : '';
  const pct = c ? formatPct(c.pct) : '';
  const word = c?.direction === 'up' ? '上漲' : c?.direction === 'down' ? '下跌' : '平盤';
  return { last, diff, pct, dir: c?.direction ?? '', label: c ? `${name} ${last}，${word} ${diff} 點，${pct}` : `${name} ${last}` };
}

/**
 * 小走勢的折線（SVG path 的 d）：橫軸固定畫一整天（total 分鐘，照市場的時段；開盤在 0、收盤在 width），線跟著時間往右長，上下用參考價與走勢的高低畫滿、上下各留 pad。
 * 沒有點是空字串；只有一點畫一個短橫線（看得到現在在哪）。
 */
export function sparkPath(points: ReadonlyMap<number, number>, total: number, reference: number | undefined, width: number, height: number, pad = 1.5): string {
  const minutes = [...points.keys()].filter((m) => m >= 0 && m < total).sort((a, b) => a - b);
  if (!minutes.length) return '';
  let lo = Infinity, hi = -Infinity;
  for (const v of [...minutes.map((m) => points.get(m)!), ...(reference === undefined ? [] : [reference])]) { if (v < lo) lo = v; if (v > hi) hi = v; }
  const round = (v: number) => Math.round(v * 10) / 10;
  const y = (v: number) => (hi === lo ? height / 2 : round(pad + ((hi - v) / (hi - lo)) * (height - 2 * pad)));
  const x = (m: number) => round((m / (total - 1)) * width);
  const parts = minutes.map((m, i) => `${i ? 'L' : 'M'}${x(m)} ${y(points.get(m)!)}`);
  if (minutes.length === 1) parts.push(`L${round(x(minutes[0]!) + 2)} ${y(points.get(minutes[0]!)!)}`);
  return parts.join(' ');
}

/** 參考價那一條虛線的 y（和 sparkPath 同一把尺）；沒有參考價或沒有點是 undefined。 */
export function referenceY(points: ReadonlyMap<number, number>, reference: number | undefined, height: number, pad = 1.5): number | undefined {
  if (reference === undefined || !points.size) return undefined;
  let lo = reference, hi = reference;
  for (const v of points.values()) { if (v < lo) lo = v; if (v > hi) hi = v; }
  return hi === lo ? height / 2 : Math.round((pad + ((hi - reference) / (hi - lo)) * (height - 2 * pad)) * 10) / 10;
}

/**
 * 今天的小走勢的點（分鐘 → 指數）：報價一筆一筆接上、1 分 K 補開 App 之前的。
 * - 開 App 先畫的那一份（cached）不接：存的時候可能是昨天，時間會被當成今天的某一分鐘（獨立查核 S1，同自選股的走勢簡圖）。
 * - 報價換了一天就清掉重來，回傳 'day'（要重拿今天的 1 分 K）。
 * - 1 分 K 只收手上那一天的；最新一筆報價所在的那一分鐘不蓋（報價比拿 K 那一刻新）。
 */
export class DayPoints {
  readonly points = new Map<number, number>();
  #day: string | undefined;
  #quoteMinute: number | undefined;

  /** 'none'：沒變；'point'：多了或改了一點；'day'：換日清掉了（要重拿 1 分 K）。 */
  quote(q: Quote | undefined, instrument: InstrumentId): 'none' | 'point' | 'day' {
    if (!q || q.cached || q.last === undefined || q.ts === undefined) return 'none';
    const day = q.tradingDay ?? localParts(q.ts, parseInstrumentId(instrument).venue).day;
    let result: 'none' | 'point' | 'day' = 'none';
    if (day !== this.#day) {
      if (this.#day !== undefined) result = 'day';
      this.points.clear();
      this.#day = day;
      this.#quoteMinute = undefined;
    }
    const axis = dayAxis(instrument);
    const m = axis.minuteOf(q.ts);
    if (m < 0 || m >= axis.total) return result;
    this.#quoteMinute = m;
    if (this.points.get(m) === q.last) return result;
    this.points.set(m, q.last);
    return result === 'day' ? 'day' : 'point';
  }

  /** 今天的 1 分 K（還沒有報價時用 K 的那一天當今天）。 */
  bars(bars: readonly Bar[], instrument: InstrumentId): void {
    const axis = dayAxis(instrument);
    for (const b of bars) {
      if (b.interval !== '1m') continue;
      this.#day ??= b.tradingDay;
      if (b.tradingDay !== this.#day) continue;
      const m = axis.minuteOf(b.start);
      if (m < 0 || m >= axis.total || m === this.#quoteMinute) continue;
      this.points.set(m, b.close);
    }
  }

  /** 行情斷過（onStale）：點清掉、等重拿；哪一天不變。 */
  clear(): void {
    this.points.clear();
    this.#quoteMinute = undefined;
  }
}
