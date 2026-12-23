// 今日走勢圖的幾何（純計算，Node 的測試載得了）：分鐘 → x、價格 → y、均價、開高低標在哪裡、每分鐘的量柱。
// 圖的樣子照 docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁的「今日走勢圖」。
// 橫軸是那個市場的一整天（SDK 的 dayAxis）：台股 270 分鐘；期貨夜盤接日盤共 1140 分鐘。

/** 圖的高度（像素）：右上角的總量、價格區、量柱區、時間軸（照草稿 P04）。 */
export const TOTAL_Y = 11;
export const PRICE_TOP = 22;
export const PRICE_H = 106;
export const VOL_TOP = 136;
export const VOL_H = 26;
export const AXIS_Y = 176;
export const SVG_H = 182;
/** 左右留的空：左邊給開盤那一點的圓圈，右邊收盤以後留一點。 */
export const LEFT = 12;
export const RIGHT = 12;

/** 圖裡各區的位置（像素）：價格區、量柱區、時間軸的字、左右留的空。 */
export interface Dims { priceTop: number; priceH: number; volTop: number; volH: number; axisY: number; left: number; right: number }
/** 原本固定 182 高的排法（草稿 P04）：geometry 沒給 dims 時用（測試用）。 */
export const DESK_DIMS: Dims = { priceTop: PRICE_TOP, priceH: PRICE_H, volTop: VOL_TOP, volH: VOL_H, axisY: AXIS_Y, left: LEFT, right: RIGHT };
/** 左邊價格軸（漲停、昨收、跌停）的寬。 */
export const AXIS_W = 58;
/**
 * 畫滿那一格的高度（手機草稿 P09，電腦版照用）：左邊一排價格軸，漲停那一格離上面的分頁列留 26 px（使用者 2026-12-15）。
 * 從底部往上排：最底下是時間軸，上面量柱約 1/7，價格區拿剩下的（上層矮時，例如 Safari 有工具列，時間軸也不會壓到量柱；審查 4）。
 */
export function fillDims(height: number, axisW = AXIS_W): Dims {
  const h = Math.max(120, height);
  const priceTop = 26;
  const axisY = h - 4;
  const volH = Math.max(12, Math.round(h * 0.14));
  const volTop = axisY - 15 - volH;
  const priceH = Math.max(30, volTop - 8 - priceTop);
  return { priceTop, priceH, volTop, volH, axisY, left: axisW, right: 8 };
}

/**
 * 價格軸的寬：放得下最長的那一個價格（5 位數加兩位小數的加權指數也不切掉；大盤指數第 2 段）。💡 一個數字約 8 px、左右共留 14 px。
 */
export const axisWidth = (labels: readonly string[]): number => Math.max(AXIS_W, 14 + 8 * Math.max(0, ...labels.map((l) => l.length)));

/**
 * 指數與期貨的上下範圍（指數沒有漲跌停；D-011。期貨的漲跌停不顯示）：以昨收（期貨是參考價）為中心、上下一樣，放得下今天的高低與現價，至少 ±0.5%，外加一成的空。
 * 股票、ETF 照舊用漲停到跌停。
 */
export function indexRange(ref: number, prices: readonly number[]): { hi: number; lo: number } {
  let dev = Math.ceil(ref * 0.005);
  for (const p of prices) dev = Math.max(dev, Math.abs(p - ref));
  dev = Math.ceil(dev * 1.1);
  return { hi: ref + dev, lo: ref - dev };
}

/** 一分鐘：盤中軸上第幾分鐘（開盤是 0）與那一分鐘的價量。 */
export interface Minute { m: number; open: number; high: number; low: number; close: number; volume: number }

const r1 = (v: number) => Math.round(v * 10) / 10;

export interface Geometry {
  /** 分鐘 → x。 */
  x(m: number): number;
  /** 價格 → y。 */
  y(price: number): number;
  /** 走勢線的點（"x,y x,y …"）。 */
  line: string;
  /** 線和昨收之間的面積（多邊形的點）。 */
  area: string;
  /** 昨收的 y（上下分色的分界）。 */
  refY: number;
  /** 均價線的點與最後的均價。 */
  avgLine: string;
  avg: number | undefined;
  /** 開盤、最高、最低那一點（最高、最低是當天第一次到的那一分鐘）。 */
  open: { m: number; price: number };
  high: { m: number; price: number };
  low: { m: number; price: number };
  last: { m: number; price: number };
  /** 量柱：x、寬、高、漲（和前一根比）或跌或平。平常一分鐘一根；一個像素擠進兩三分鐘以上的（期貨）幾分鐘併成一根。 */
  bars: { x: number; w: number; h: number; dir: 'up' | 'down' | 'flat' }[];
}

/**
 * 算出圖上每樣東西的位置。minutes 要照分鐘排好、不重複；ref 是昨收（參考價）；width 是整張圖的寬；total 是一整天幾分鐘。
 * 💡 均價用每分鐘的收盤價乘量加總、除以總量（成交金額不一定有）。
 * coords 是接在 K 線旁邊時共用的座標（SDK 的 TodayView）：分鐘、價格照它換算，range 就不看了。
 */
export function geometry(minutes: readonly Minute[], ref: number | undefined, width: number, options: { total: number; range?: { hi: number; lo: number }; dims?: Dims; coords?: { x(m: number): number; y(price: number): number } }): Geometry | undefined {
  const first = minutes[0];
  const lastMin = minutes.at(-1);
  if (!first || !lastMin) return undefined;
  const d = options.dims ?? DESK_DIMS;
  const plotW = Math.max(1, width - d.left - d.right);
  const { coords, total } = options;
  const x = (m: number) => r1(coords ? coords.x(m) : d.left + (Math.min(Math.max(m, 0), total) / total) * plotW);
  let pv = 0, vol = 0;
  const avgs: number[] = [];
  let hi = first, lo = first;
  for (const k of minutes) {
    pv += k.close * k.volume;
    vol += k.volume;
    avgs.push(vol > 0 ? pv / vol : k.close);
    if (k.high > hi.high) hi = k;
    if (k.low < lo.low) lo = k;
  }
  // 手機：固定在漲停到跌停（超出的往外撐）；電腦：貼合最高、最低、昨收與均價
  const range = options.range;
  let top = range ? Math.max(range.hi, hi.high) : Math.max(hi.high, ref ?? hi.high, ...avgs);
  let bottom = range ? Math.min(range.lo, lo.low) : Math.min(lo.low, ref ?? lo.low, ...avgs);
  if (top === bottom) { top += Math.max(1, top * 0.01); bottom -= Math.max(1, bottom * 0.01); }
  const y = (p: number) => r1(coords ? coords.y(p) : d.priceTop + ((top - p) / (top - bottom)) * d.priceH);
  const pts = minutes.map((k) => `${x(k.m)},${y(k.close)}`);
  const refY = ref === undefined ? d.priceTop + d.priceH : y(ref);
  const area = `${pts.join(' ')} ${x(lastMin.m)},${refY} ${x(first.m)},${refY}`;
  const columns = volumeColumns(minutes, minutesPerColumn(total, coords ? coords.x(total) - coords.x(0) : plotW));
  const maxVol = Math.max(1, ...columns.map((k) => k.volume));
  const w = 1;
  const bars = columns.map((k, i) => {
    const prev = i > 0 ? columns[i - 1]!.close : k.open;
    return { x: x(k.m), w, h: r1(Math.max(k.volume > 0 ? 1 : 0, (k.volume / maxVol) * d.volH)), dir: k.close > prev ? 'up' as const : k.close < prev ? 'down' as const : 'flat' as const };
  });
  return {
    x, y, line: pts.join(' '), area, refY,
    avgLine: minutes.map((k, i) => `${x(k.m)},${y(avgs[i]!)}`).join(' '),
    avg: vol > 0 ? avgs.at(-1) : undefined,
    open: { m: first.m, price: first.open },
    high: { m: hi.m, price: hi.high },
    low: { m: lo.m, price: lo.low },
    last: { m: lastMin.m, price: lastMin.close },
    bars,
  };
}

/** 幾分鐘的量併成一根柱子：一個像素不到 2.5 分鐘的照舊一分鐘一根（台股都是），再擠就併到每根至少一個像素。 */
export const minutesPerColumn = (total: number, plotW: number): number => (total / plotW < 2.5 ? 1 : Math.ceil(total / plotW));

function volumeColumns(minutes: readonly Minute[], size: number): readonly Pick<Minute, 'm' | 'open' | 'close' | 'volume'>[] {
  if (size === 1) return minutes;
  const out: Pick<Minute, 'm' | 'open' | 'close' | 'volume'>[] = [];
  for (const k of minutes) {
    const m = Math.floor(k.m / size) * size;
    const last = out.at(-1);
    if (last?.m === m) { last.close = k.close; last.volume += k.volume; }
    else out.push({ m, open: k.open, close: k.close, volume: k.volume });
  }
  return out;
}

/** 一分鐘的價量併進一筆成交（報價比 1 分 K 的推播早到時，最後一分鐘先用報價的價格）。 */
export function mergePrice(minutes: Minute[], m: number, price: number): void {
  const last = minutes.at(-1);
  if (last && last.m === m) { last.close = price; if (price > last.high) last.high = price; if (price < last.low) last.low = price; return; }
  if (last && m < last.m) return;
  minutes.push({ m, open: price, high: price, low: price, close: price, volume: 0 });
}
