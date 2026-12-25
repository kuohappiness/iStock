// 自選股每一列的兩張小圖（docs/plans/ui-design.md〈手機版（談定的樣子）〉自選股頁）：
// - 最左邊今天這一根 K 棒（開、高、低、收）。
//   手機：每一列都用同一把尺，中間一條昨收的虛線，上下到漲停、跌停（±10%）：在線上面就是漲、線下面就是跌，長短就是今天的幅度
//   （使用者 2026-12-14；小漲小跌的很短，1% 約 2 px），超過 ±10% 的（沒有漲跌幅限制的）貼在邊上。
//   電腦：旁邊不畫參考價，和走勢簡圖共用同一個上下的比例（參考價、今天的高低、走勢的高低都放得下）。
// - 走勢簡圖：今天的分時走勢畫滿那一格，參考價一條淡淡的點線，以上紅、以下綠；現價是最右端的圓點，跳價時外加一圈光環。
//   手機的走勢簡圖在最右邊、和 K 棒不相鄰，用自己的上下範圍（參考價與走勢的高低）。
// 畫法照量測的結論（專案檔案夾 spark-measure/report.md）：SVG；這一分鐘以前的點不動，只改最後一點；每列最多一秒畫一次，數字照樣每筆更新。
// 開 App 之前的分時從 DeviceData.intraday() 拿（只拿今天），之後的接 quote()：自選股的列沒有即時的 1 分 K 推過來。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。純計算（比例、點的位置）另外匯出給測試。
import { dayAxis, localParts, parseInstrumentId } from '@istock/sdk';
import type { Bar, InstrumentId, Quote } from '@istock/sdk';

const NS = 'http://www.w3.org/2000/svg';
/** 一列的高度（不含底下 1 像素的分隔線，加起來 52）與上下留的空（像素），K 棒與走勢簡圖一樣。 */
export const ROW_H = 51;
export const PAD = 9;
/** K 棒那一格的寬度。 */
export const CANDLE_W = 24;
/** 走勢簡圖右邊留給光環的空。 */
const END_GAP = 8;
/** 💡 每列的走勢簡圖最多多久畫一次（毫秒）。 */
export const SPARK_INTERVAL_MS = 1000;
/** 收盤後多久以內的報價還畫（分鐘；台股 13:33 前的延後收盤）。 */
const AFTER_CLOSE = 30;

/** 上下的比例：價格 → y（像素）。上下一樣（例如還沒有成交）時放在中間。 */
export interface Scale { lo: number; hi: number }

export function scaleOf(values: readonly (number | undefined)[]): Scale | undefined {
  let lo = Infinity, hi = -Infinity;
  for (const v of values) if (v !== undefined) { if (v < lo) lo = v; if (v > hi) hi = v; }
  if (lo === Infinity) return undefined;
  return { lo, hi };
}

/** 手機的 K 棒上下留的空（漲停、跌停離那一格的邊多遠）。 */
const FIXED_PAD = 3;

/** 手機的 K 棒：昨收在正中間、上下到 ±pct%（每一列同一把尺）。沒有昨收時回 undefined。 */
export const candleScale = (ref: number | undefined, pct: number): Scale | undefined =>
  ref === undefined ? undefined : { lo: (ref * (100 - pct)) / 100, hi: (ref * (100 + pct)) / 100 };

/** 超出那一格的（沒有漲跌幅限制、超過 ±10% 的）貼在上下邊。 */
export const clampY = (y: number, h = ROW_H): number => Math.min(h, Math.max(0, y));

export const yOf = (s: Scale, price: number, h = ROW_H, pad = PAD): number =>
  s.hi === s.lo ? h / 2 : Math.round((pad + ((s.hi - price) / (s.hi - s.lo)) * (h - 2 * pad)) * 10) / 10;

/** 走勢的點：分鐘（從開盤算）→ 收盤價；照分鐘排好、畫滿 width（第一分鐘在 0，最後一分鐘在 width）。 */
export function sparkXY(points: ReadonlyMap<number, number>, scale: Scale, width: number, h = ROW_H, pad = PAD): { x: number; y: number }[] {
  const minutes = [...points.keys()].sort((a, b) => a - b);
  const first = minutes[0] ?? 0;
  const span = Math.max(1, (minutes.at(-1) ?? 0) - first);
  return minutes.map((m) => ({ x: Math.round(((m - first) / span) * width * 10) / 10, y: yOf(scale, points.get(m)!, h, pad) }));
}

const el = <K extends keyof SVGElementTagNameMap>(tag: K, cls?: string): SVGElementTagNameMap[K] => {
  const e = document.createElementNS(NS, tag);
  if (cls) e.setAttribute('class', cls);
  return e;
};
const set = (e: Element, attrs: Record<string, string | number>) => { for (const [k, v] of Object.entries(attrs)) { const s = String(v); if (e.getAttribute(k) !== s) e.setAttribute(k, s); } };

let uid = 0;

export interface RowMini {
  /** 今天的 K 棒（放在股名那一格的最左邊）。 */
  readonly candle: SVGSVGElement;
  /** 走勢簡圖（放在走勢那一格）。 */
  readonly spark: SVGSVGElement;
  /** 報價變了（數字每筆都更新，圖最多一秒畫一次）。 */
  update(q: Quote | undefined): void;
  /** 走勢那一格的寬度變了。 */
  resize(width: number): void;
  /** 跳價：最右端的圓點外加一圈光環（jumping 為 false 時拿掉）。 */
  halo(jumping: boolean): void;
  /** 列捲進畫面附近了：還沒拿過今天的分時就去拿。 */
  load(): void;
  /** 連上之後：拿過的分時中間可能缺一段，下一次 load() 重拿。 */
  stale(): void;
  /** 換日就開盤的市場（期貨 15:00）換日：前一個交易日的先清掉，下次看得到時再拿。 */
  clear(): void;
  dispose(): void;
}

/**
 * 兩張小圖的大小（手機與電腦的列高不同）：列高、上下留的空，K 棒那一格的寬、影線與實體的位置，
 * 昨收那一條虛線從哪裡畫到哪裡（null 是不畫），fixed 是 K 棒用同一把 ±fixed% 的尺（沒有是和走勢簡圖共用比例）。
 */
export interface MiniSize {
  h: number;
  pad: number;
  candleW: number;
  wickX: number;
  bodyX: number;
  bodyW: number;
  tick: readonly [number, number] | null;
  fixed?: number;
}
/** 手機（草稿 P09）：51 高、K 棒那一格 24 寬，橫過整格一條昨收虛線，上下到 ±10%。 */
export const PHONE_MINI: MiniSize = { h: ROW_H, pad: PAD, candleW: CANDLE_W, wickX: 11, bodyX: 8, bodyW: 6, tick: [3, 19], fixed: 10 };

export function createRowMini(id: InstrumentId, intraday: (id: InstrumentId) => Promise<Bar[]>, size: MiniSize = PHONE_MINI): RowMini {
  const n = ++uid;
  const H = size.h;
  const y = (s: Scale, price: number) => yOf(s, price, H, size.pad);
  // ---- K 棒 ----
  const candle = el('svg', 'wl-candle');
  set(candle, { width: size.candleW, height: H, viewBox: `0 0 ${size.candleW} ${H}`, 'aria-hidden': 'true' });
  const refTick = el('line', 'wl-ref-tick');
  const wick = el('line', 'wl-wick');
  const body = el('rect', 'wl-body');
  candle.append(refTick, wick, body);

  // ---- 走勢簡圖：同一條線畫兩次，用參考價切開，上面那條只露出參考價以上（紅）、下面那條只露出以下（綠） ----
  const spark = el('svg', 'wl-spark');
  set(spark, { height: H, 'aria-hidden': 'true' });
  const defs = el('defs');
  const clipUp = el('clipPath');
  const clipDown = el('clipPath');
  set(clipUp, { id: `wl-sp-${n}-u` });
  set(clipDown, { id: `wl-sp-${n}-d` });
  const rectUp = el('rect');
  const rectDown = el('rect');
  clipUp.append(rectUp);
  clipDown.append(rectDown);
  defs.append(clipUp, clipDown);
  const refLine = el('line', 'wl-sp-ref');
  const lineUp = el('polyline', 'wl-sp-line wl-sp-up');
  const lineDown = el('polyline', 'wl-sp-line wl-sp-down');
  set(lineUp, { 'clip-path': `url(#wl-sp-${n}-u)` });
  set(lineDown, { 'clip-path': `url(#wl-sp-${n}-d)` });
  const dot = el('circle', 'wl-sp-dot');
  const ring = el('circle', 'wl-sp-halo');
  set(dot, { r: 2.2 });
  set(ring, { r: 6 });
  spark.append(defs, refLine, lineUp, lineDown, ring, dot);

  let width = 0;
  /** 分鐘 → 收盤價：開 App 之前的從 intraday() 來，之後的從報價接上。 */
  const points = new Map<number, number>();
  /** 盤中第幾分鐘照市場的時段（期貨夜盤接日盤）；不在盤中的是 undefined。 */
  const minuteOf = (ts: number): number | undefined => {
    const axis = dayAxis(id);
    const m = axis.minuteOf(ts);
    return m >= 0 && m <= axis.total + AFTER_CLOSE ? m : undefined;
  };
  let day: string | undefined;
  let loaded: 'no' | 'loading' | 'yes' = 'no';
  let disposed = false;
  /** 清掉幾次了：清掉之前送出去的那一份回來時不用。 */
  let turn = 0;
  /** 清掉那時手上那一筆報價的時間：同一筆再送來（清單到了、定時重畫）不收回去。 */
  let clearedAt = -Infinity;
  let latest: Quote | undefined;
  let lastDraw = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** 上一次畫的比例與點：這一分鐘以前的沒變就只改最後一點。 */
  let drawn: { scale: Scale; first: number; last: number; width: number; head: string } | undefined;

  const record = (q: Quote) => {
    // 試撮不是成交：不畫進走勢（收盤前的試撮價會留在 13:25～13:29 那幾分鐘）
    if (q.ts === undefined || q.last === undefined || q.trial || q.ts <= clearedAt) return;
    // 照交易日，不看日期：期貨的夜盤過了午夜還是同一天的走勢
    const d = q.tradingDay ?? localParts(q.ts, parseInstrumentId(id).venue).day;
    // 換日：昨天的走勢不留
    if (d !== day) { points.clear(); day = d; drawn = undefined; if (loaded === 'yes') loaded = 'no'; }
    const m = minuteOf(q.ts);
    if (m !== undefined) points.set(m, q.last);
  };

  const draw = () => {
    timer = undefined;
    lastDraw = performance.now();
    const q = latest;
    const ref = q?.referencePrice;
    const closes = [...points.values()];
    // 手機：K 棒用固定的 ±10%，走勢簡圖用自己的範圍；電腦：兩張共用
    // 開 App 先畫的那一份（cached）：開高低可能是前一天的，不畫 K 棒、不算進比例（PR #234 獨立查核 1）
    const bars = q?.cached ? undefined : q;
    const scale = size.fixed ? scaleOf([ref, ...closes]) : scaleOf([ref, bars?.high, bars?.low, ...closes]);
    const bar = (size.fixed ? candleScale(ref, size.fixed) : scale) ?? scale;
    const by = (price: number) => (size.fixed ? clampY(yOf(bar!, price, H, FIXED_PAD), H) : y(bar!, price));
    // 收盤前試撮時 last 是試撮價（可能超出今天的高低）：K 棒的收夾在高低之間
    // 有盤外時段的市場：K 棒只算正規盤，盤後收在正規盤的收盤
    const lastBar = bars?.outside ? bars.outside.regularLast : bars?.last;
    const close = lastBar !== undefined && bars?.trial && bars.high !== undefined && bars.low !== undefined ? Math.min(bars.high, Math.max(bars.low, lastBar)) : lastBar;
    const c = close !== undefined && bars?.open !== undefined ? (close > bars.open ? 'up' : close < bars.open ? 'down' : 'flat') : undefined;
    candle.dataset.dir = c ?? '';
    if (!scale || !bar || !q) { candle.dataset.empty = '1'; spark.dataset.empty = '1'; return; }
    delete candle.dataset.empty;
    // ---- K 棒 ----
    const tick = size.tick;
    if (ref !== undefined && tick) set(refTick, { x1: tick[0], x2: tick[1], y1: by(ref), y2: by(ref) }); else refTick.removeAttribute('x1');
    refTick.toggleAttribute('hidden', ref === undefined || !tick);
    const hasBar = !q.cached && q.open !== undefined && q.high !== undefined && q.low !== undefined && close !== undefined;
    wick.toggleAttribute('hidden', !hasBar);
    body.toggleAttribute('hidden', !hasBar);
    if (hasBar) {
      set(wick, { x1: size.wickX, x2: size.wickX, y1: by(q.high!), y2: by(q.low!) });
      const top = by(Math.max(q.open!, close!));
      const bottom = by(Math.min(q.open!, close!));
      set(body, { x: size.bodyX, width: size.bodyW, y: top, height: Math.max(1, Math.round((bottom - top) * 10) / 10) });
    }
    // ---- 走勢簡圖 ----
    if (!width || !points.size) { spark.dataset.empty = '1'; return; }
    delete spark.dataset.empty;
    const w = width - END_GAP;
    const minutes = [...points.keys()].sort((a, b) => a - b);
    const first = minutes[0]!;
    const last = minutes.at(-1)!;
    const tail = (p: { x: number; y: number }) => `${p.x},${p.y}`;
    let text: string;
    // 比例、頭尾的分鐘、寬度都沒變：這一分鐘以前的點不動，只換最後一點
    if (drawn && drawn.scale.lo === scale.lo && drawn.scale.hi === scale.hi && drawn.first === first && drawn.last === last && drawn.width === w) {
      text = drawn.head + tail({ x: w, y: y(scale, points.get(last)!) });
    } else {
      const xy = sparkXY(points, scale, w, H, size.pad);
      const head = xy.slice(0, -1).map((p) => `${tail(p)} `).join('');
      drawn = { scale, first, last, width: w, head };
      text = head + tail(xy.at(-1)!);
      const r = ref !== undefined ? y(scale, ref) : H;
      set(rectUp, { x: 0, y: 0, width, height: r });
      set(rectDown, { x: 0, y: r, width, height: Math.max(0, H - r) });
      refLine.toggleAttribute('hidden', ref === undefined);
      if (ref !== undefined) set(refLine, { x1: 0, x2: width, y1: r, y2: r });
    }
    lineUp.setAttribute('points', text);
    lineDown.setAttribute('points', text);
    const end = { x: w, y: y(scale, points.get(last)!) };
    set(dot, { cx: end.x, cy: end.y });
    set(ring, { cx: end.x, cy: end.y });
    const above = ref === undefined || points.get(last)! >= ref;
    spark.dataset.end = ref === undefined || points.get(last)! === ref ? 'flat' : above ? 'up' : 'down';
  };

  const schedule = () => {
    if (timer !== undefined || disposed) return;
    const wait = lastDraw + SPARK_INTERVAL_MS - performance.now();
    if (wait <= 0) draw(); else timer = setTimeout(draw, wait);
  };

  return {
    candle,
    spark,
    update(q) {
      latest = q;
      // 先畫的那一份的成交價不是今天這一分鐘的：不接進走勢
      if (q && !q.cached) record(q);
      schedule();
    },
    resize(w) {
      if (w === width) return;
      width = w;
      set(spark, { width: w, viewBox: `0 0 ${w} ${H}` });
      drawn = undefined;
      if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
      draw();
    },
    halo(jumping) { ring.classList.toggle('on', jumping); },
    load() {
      if (loaded !== 'no' || disposed) return;
      loaded = 'loading';
      const asked = day;
      const mine = turn;
      intraday(id).then((bars) => {
        if (disposed || mine !== turn) return;
        // 拿的時候換日了：這一份是昨天的，不用
        const today = bars.at(-1)?.tradingDay;
        if (today !== undefined && day !== undefined && today !== day) { loaded = 'no'; return; }
        if (asked !== day && asked !== undefined) { loaded = 'no'; return; }
        day ??= today;
        // 拿到的放前面，報價接上的（比它新）蓋在上面
        const live = new Map(points);
        points.clear();
        for (const b of bars) { const m = minuteOf(b.start); if (m !== undefined) points.set(m, b.close); }
        for (const [m, v] of live) points.set(m, v);
        loaded = 'yes';
        drawn = undefined;
        schedule();
      }, () => { if (!disposed && mine === turn) loaded = 'no'; });
    },
    stale() { if (loaded === 'yes') loaded = 'no'; },
    clear() {
      turn++;
      clearedAt = latest?.ts ?? clearedAt;
      points.clear();
      day = undefined;
      drawn = undefined;
      loaded = 'no';
      schedule();
    },
    dispose() { disposed = true; clearTimeout(timer); },
  };
}
