// 時間當橫軸的線圖：累計報酬率、回撤、滾動波動率、持股集中度、長期持有的價格共用。SVG，顏色都是樣式變數。
// 滑鼠移上去出現那一天的數字；圖上最重要的幾個字直接寫在線的右邊，不用移上去也看得到。
import { bands, longDay, spread, ticks, timeTicks } from './core.ts';
import { COLOR, h, s, swatch } from './dom.ts';
import { textWidth } from './shape.ts';
import type { Tips } from './tip.ts';

export interface Series {
  name: string;
  values: readonly (number | null)[];
  color: string;
  width?: number;
  /** 線和 0 之間填一層淡淡的顏色（回撤）。 */
  area?: true;
  /** 右邊寫名稱與最後的數字；不寫的只在提示裡有。 */
  label?: true;
}
export interface LineOptions {
  days: readonly string[];
  series: readonly Series[];
  width: number;
  height: number;
  /** 座標軸與提示的數字；長期持有的價格遮住時軸不寫（axis: null）。 */
  text: (n: number) => string;
  axis?: ((n: number) => string) | null;
  /** 一定要看得到 0。 */
  zero?: true;
  low?: number;
  high?: number;
  /** 一個點加一句話，例如最大回撤。 */
  notes?: readonly { at: number; value: number; text: string; color: string }[];
  /** 最重要的那一段加淡底。 */
  shade?: { from: number; to: number };
  /** 下面一排小點，例如除息。給了 crowded 的，太密時不畫、改寫這一句；選不了期間的圖不給，一律畫。 */
  dots?: { name: string; crowded?: string; at: readonly { at: number; text: string }[] };
  /** 兩條線之間填淡淡的顏色：第一條在上面是賺、在下面是賠。 */
  between?: readonly [Series['values'], Series['values']];
  /** 圖上的小圓點（每次買進）：放在價格上。 */
  points?: readonly { at: number; value: number; hollow?: boolean }[];
  /** 讀給看不到圖的人聽的一句話。 */
  summary: string;
  tips: Tips;
}

const RIGHT = 124;
const LEFT = 56;
/** 比這窄的（手機）兩邊剛好照字的長度留，寬的至少留 LEFT、RIGHT。 */
export const COMPACT = 500;

/** 滑鼠移開、手指開始捲動時收起來；手指放開的留著看，點別的地方才收（tip.ts）。 */
export function onLeave(svg: SVGSVGElement, leave: () => void): void {
  svg.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') leave(); });
  svg.addEventListener('pointercancel', leave);
}

export function lineChart(o: LineOptions): SVGSVGElement {
  const n = o.days.length;
  const known = o.series.flatMap((x) => x.values.filter((v): v is number => v !== null));
  const extra = [...(o.points ?? []).map((p) => p.value), ...(o.zero ? [0] : [])];
  let low = o.low ?? Math.min(...known, ...extra);
  let high = o.high ?? Math.max(...known, ...extra);
  if (!(high > low)) { low -= 0.01; high += 0.01; }
  const pad = (high - low) * 0.05;
  if (o.low === undefined && !(o.zero && low === 0)) low -= pad;
  if (o.high === undefined && !(o.zero && high === 0)) high += pad;
  const bottom = o.height - (o.dots ? 52 : 26);
  const top = 10;
  const levels = ticks(low, high, Math.max(3, Math.round((bottom - top) / 60)));
  const small = o.width < COMPACT;
  const endings = o.series.flatMap((line) => { const v = line.label ? line.values.findLast((n) => n !== null) : undefined; return v === undefined || v === null ? [] : [textWidth(`${line.name} ${o.text(v)}`)]; });
  const right = o.width - (o.series.some((x) => x.label) ? Math.max(small ? 0 : RIGHT, Math.ceil(Math.max(0, ...endings)) + (small ? 12 : 16)) : 8);
  const left = o.axis === null ? 8 : Math.max(small ? 0 : LEFT, Math.ceil(Math.max(...levels.map((v) => textWidth((o.axis ?? o.text)(v))))) + 8);
  const x = (i: number): number => left + (n > 1 ? i / (n - 1) : 0.5) * (right - left);
  const y = (v: number): number => top + (high - v) / (high - low) * (bottom - top);

  const path = (values: readonly (number | null)[]): string => {
    let out = '';
    values.forEach((v, i) => { if (v !== null) out += `${i === 0 || values[i - 1] === null ? 'M' : 'L'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`; });
    return out;
  };
  const svg = s('svg', { class: 'ta-chart', width: o.width, height: o.height, role: 'img', 'aria-label': o.summary });
  if (o.shade) svg.append(s('rect', { class: 'ta-shade', x: x(o.shade.from), y: top, width: Math.max(1, x(o.shade.to) - x(o.shade.from)), height: bottom - top }));
  for (const v of levels) {
    svg.append(s('line', { class: v === 0 ? 'ta-axis' : 'ta-grid', x1: left, x2: right, y1: y(v), y2: y(v) }));
    if (o.axis !== null) svg.append(s('text', { x: left - 8, y: y(v) + 4, 'text-anchor': 'end' }, (o.axis ?? o.text)(v)));
  }
  if (o.between) svg.append(...bands(o.between).map((b) => {
    const [a, c] = o.between!;
    const line = (v: Series['values'], order: number[]) => order.map((i) => `${x(i).toFixed(1)} ${y(v[i]!).toFixed(1)}`).join('L');
    const all = Array.from({ length: b.to - b.from + 1 }, (_, k) => b.from + k);
    return s('path', { class: 'ta-between', style: `fill:${b.up ? COLOR.up : COLOR.down}`, d: `M${line(a, all)}L${line(c, all.toReversed())}Z` });
  }));
  let used = -Infinity;
  for (const t of timeTicks(o.days)) {
    if (x(t.at) - used < 40 || x(t.at) + 30 > o.width) continue;
    used = x(t.at);
    svg.append(s('text', { x: x(t.at), y: o.height - 6, 'text-anchor': 'start' }, t.text));
  }
  for (const line of o.series) {
    const first = line.values.findIndex((v) => v !== null);
    if (first < 0) continue;
    const last = line.values.findLastIndex((v) => v !== null);
    if (line.area) svg.append(s('path', { class: 'ta-area', style: `fill:${line.color}`, d: `${path(line.values)}L${x(last).toFixed(1)} ${y(0).toFixed(1)}L${x(first).toFixed(1)} ${y(0).toFixed(1)}Z` }));
    svg.append(s('path', { class: 'ta-line', style: `stroke:${line.color};stroke-width:${line.width ?? 2}`, d: path(line.values) }));
  }
  // 平均不到 8px 一個：圓點會連成一條，看不出是哪幾天
  const crowd = !!o.dots?.crowded && o.dots.at.length * 8 > right - left;
  if (o.dots) {
    if (crowd) svg.append(s('text', { x: left, y: o.height - 28 }, o.dots.crowded!));
    else if (o.axis !== null) svg.append(s('text', { x: left - 8, y: o.height - 28, 'text-anchor': 'end' }, o.dots.name));
    if (!crowd) for (const d of o.dots.at) svg.append(s('circle', { cx: x(d.at), cy: o.height - 32, r: 4, style: `fill:${COLOR.dividend}` }));
  }
  for (const p of o.points ?? []) svg.append(s('circle', { class: 'ta-dot', cx: x(p.at), cy: y(p.value), r: 3.5, style: `fill:${p.hollow ? COLOR.back : COLOR.own};stroke:${p.hollow ? COLOR.own : COLOR.back}` }));
  for (const p of o.notes ?? []) {
    const end = x(p.at) > (left + right) / 2;
    svg.append(
      s('circle', { class: 'ta-dot', cx: x(p.at), cy: y(p.value), r: 5, style: `fill:${p.color};stroke:${COLOR.back}` }),
      s('text', { class: 'ta-strong ta-halo', x: x(p.at) + (end ? -10 : 10), y: Math.min(bottom - 4, y(p.value) + 5), 'text-anchor': end ? 'end' : 'start' }, p.text));
  }
  const ends = o.series.flatMap((line) => {
    const last = line.values.findLastIndex((v) => v !== null);
    return line.label && last >= 0 ? [{ line, last, v: line.values[last]! }] : [];
  });
  spread(ends.map((e) => y(e.v) + 4), 18, bottom + 4).forEach((at, i) => {
    const e = ends[i]!;
    svg.append(
      s('circle', { class: 'ta-dot', cx: x(e.last), cy: y(e.v), r: 5, style: `fill:${e.line.color};stroke:${COLOR.back}` }),
      s('text', { class: 'ta-strong', x: x(e.last) + (small ? 8 : 12), y: at }, `${e.line.name} ${o.text(e.v)}`));
  });

  // 十字線與提示
  const cross = s('g', { class: 'ta-cross', visibility: 'hidden' }, s('line', { y1: top, y2: bottom }), ...o.series.map((line) => s('circle', { class: 'ta-dot', r: 4, style: `fill:${line.color};stroke:${COLOR.back}` })));
  svg.append(cross);
  const hide = () => { cross.setAttribute('visibility', 'hidden'); };
  const leave = () => { hide(); o.tips.chart(null); };
  const over = (e: PointerEvent) => {
    const box = svg.getBoundingClientRect();
    const i = Math.round((e.clientX - box.left - left) / (right - left) * (n - 1));
    if (n < 2 || i < 0 || i >= n) { leave(); return; }
    cross.setAttribute('visibility', 'visible');
    const [rule, ...dots] = [...cross.children];
    for (const a of ['x1', 'x2']) rule!.setAttribute(a, String(x(i)));
    o.series.forEach((line, k) => {
      const v = line.values[i]!;
      dots[k]!.setAttribute('visibility', v === null ? 'hidden' : 'inherit');
      if (v !== null) { dots[k]!.setAttribute('cx', String(x(i))); dots[k]!.setAttribute('cy', String(y(v))); }
    });
    // 太密時只寫那一天的；天數比像素多、滑鼠停不到的日子，併進旁邊那一點，寫上自己的日期
    const day = (right - left) / (n - 1);
    const reach = !crowd ? 4 : day < 1 ? 0.5 + day / 2 : 0;
    const near = o.dots?.at.filter((d) => d.at === i || Math.abs(x(d.at) - x(i)) < reach) ?? [];
    o.tips.chart({ x: box.left + x(i), y: e.clientY, rows: [
      h('strong', {}, longDay(o.days[i]!)),
      ...o.series.map((line) => h('div', { class: 'ta-point-row' }, swatch(line.color), line.name, h('b', {}, line.values[i] === null ? '—' : o.text(line.values[i]!)))),
      ...near.map((d) => h('div', { class: 'ta-point-row' }, swatch(COLOR.dividend, 'dot'), crowd && d.at !== i ? `${longDay(o.days[d.at]!)} ${d.text}` : d.text)),
    ], from: svg, gone: hide });
  };
  // 手指按下去就出現，左右滑著看；上下滑照樣捲動（style.css 的 touch-action）
  svg.addEventListener('pointerdown', over);
  svg.addEventListener('pointermove', over);
  onLeave(svg, leave);
  return svg;
}
