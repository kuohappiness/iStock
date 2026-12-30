// 一段的買賣畫在價格上：勝率的加減碼，和手機的交易明細打開的那一段共用。
import type { InstrumentId } from '@istock/sdk';
import { longDay, pct, shortDay } from '../core.ts';
import { COLOR, gain, h, s, swatch } from '../dom.ts';
import type { Env } from '../env.ts';
import { hover, note, padded, plot, tone } from '../plot.ts';
import { waiting } from './wait.ts';

/** 畫得出價格圖的一段：整段投資，或還抱著的（close 是 null，畫到最後一天）。 */
export interface Story { id: number; instrument: string; open: string; close: string | null; rate: number | null; pnl: number | null }
/** 一段的買賣畫在價格上：上面一條是整段，虛線是每一次加減碼，下面是手上的股數。遮住時不寫價格、不畫股數（AC-T-13）。 */
export function story(env: Env, e: Story): Node {
  if (!env.fresh) return h('p', { class: 'ta-empty', role: 'status' }, '伺服器換了新的一份，拿到之後才看得到這一段。');
  const chart = env.store.get('priceChart', { instrument: e.instrument as InstrumentId });
  const detail = env.store.get('episode', { id: e.id });
  if (chart.value === undefined || detail.value === undefined) return waiting(env, chart.error ?? detail.error);
  if (chart.value === null || detail.value === null) return h('p', { class: 'ta-empty' }, '這一段沒有收盤價，畫不出來。');
  const { days, price } = chart.value;
  const d = detail.value;
  const [open, close] = [days.indexOf(e.open), e.close === null ? days.length - 1 : days.indexOf(e.close)];
  if (open < 0 || close < 0) return h('p', { class: 'ta-empty' }, '這一段的日期對不上收盤價，畫不出來。');
  const [from, to] = [Math.max(0, open - 5), Math.min(days.length - 1, close + 5)];
  const prices = price.slice(from, to + 1);
  const masked = env.words.masked();
  const HEIGHT = masked ? 290 : 350;
  const [whole, until] = [e.rate === null ? '' : `　${pct(e.rate)}`, e.close === null ? '現在' : longDay(e.close)];
  const p = plot({ width: env.width, height: HEIGHT, x: [from, to], y: padded(Math.min(...prices), Math.max(...prices), 0.12), axis: masked ? null : env.words.price, top: 34, bottom: masked ? 26 : 92, left: masked ? 8 : 64, summary: `${env.name(e.instrument)}，${longDay(e.open)} 到 ${until}${e.rate === null ? '' : `，整段 ${pct(e.rate)}`}，中途加減碼 ${d.trips.length} 次` });
  const { svg, x, y } = p;
  svg.append(
    s('rect', { x: x(open), y: 4, width: Math.max(4, x(close) - x(open)), height: 5, rx: 2.5, style: `fill:${tone(e.pnl ?? 0)}` }),
    note((x(open) + x(close)) / 2, 25, `${e.close === null ? '還抱著' : '整段投資 1 段'}${whole}`, 'middle', 'ta-strong ta-halo'),
    s('path', { class: 'ta-line', style: `stroke:${COLOR.text};stroke-width:1.6`, d: `M${prices.map((v, i) => `${x(from + i).toFixed(1)} ${y(v).toFixed(1)}`).join('L')}` }));
  const at = (day: string): number => days.indexOf(day);
  for (const t of d.trips) {
    const [a, b] = [at(t.from), at(t.to)];
    if (a >= 0 && b >= 0) svg.append(s('line', { class: 'ta-trip', x1: x(a), y1: y(price[a]!), x2: x(b), y2: y(price[b]!), style: `stroke:${tone(t.pnl)}` }));
  }
  // 三角形放在那一天收盤價的上面或下面：成交價可能是分割以前的，和這張圖的價格不是同一種
  for (const [key] of Map.groupBy(d.trades, (t) => `${t.day}|${t.side}`)) {
    const [day, side] = key.split('|') as [string, 'buy' | 'sell'];
    const i = at(day);
    if (i < 0) continue;
    const [cx, cy, up] = [x(i), y(price[i]!), side === 'buy' ? 1 : -1];
    svg.append(s('path', { class: 'ta-dot', d: `M${cx} ${cy + 6 * up}l6 ${11 * up}h-12Z`, style: `fill:${side === 'buy' ? COLOR.own : COLOR.dividend};stroke:${COLOR.back}` }));
  }
  if (!masked) {
    // 每天收盤後的股數
    const held = new Map<number, number>();
    const put = (day: string, n: number) => { const i = at(day); if (i >= 0) held.set(i, (held.get(i) ?? 0) + n); };
    for (const t of d.trades) put(t.day, t.side === 'buy' ? t.quantity : -t.quantity);
    for (const c of d.changes) put(c.day, c.quantity);
    const levels: number[] = [];
    let now = 0;
    for (let i = from; i <= to; i++) { now += held.get(i) ?? 0; levels.push(now); }
    const top = Math.max(1, ...levels);
    const [base, tall] = [HEIGHT - 26, 44];
    let path = `M${x(from).toFixed(1)} ${base}`;
    levels.forEach((n, i) => { path += `V${(base - Math.max(0, n) / top * tall).toFixed(1)}H${x(Math.min(to, from + i + 1)).toFixed(1)}`; });
    svg.append(s('path', { d: `${path}V${base}Z`, class: 'ta-stairs', style: `fill:${COLOR.own}` }), s('line', { class: 'ta-axis', x1: p.left, x2: p.right, y1: base, y2: base }), note(p.left - 8, base - 16, '股數', 'end'));
  }
  for (const k of env.shape === 'phone' ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1]) { const i = Math.round(from + k * (to - from)); svg.append(note(x(i), HEIGHT - 6, shortDay(days[i]!), k === 0 ? 'start' : k === 1 ? 'end' : 'middle')); }
  hover(svg, env.tips, (cx) => {
    const i = Math.round(from + (cx - p.left) / (p.right - p.left) * (to - from));
    if (i < from || i > to) return null;
    const { words } = env;
    const here = d.trades.filter((t) => t.day === days[i]);
    const ended = d.trips.filter((t) => t.to === days[i]);
    return [h('strong', {}, longDay(days[i]!)), h('div', { class: 'ta-point-row' }, '收盤', h('b', {}, words.price(price[i]!))),
      ...here.map((t) => h('div', { class: 'ta-point-row' }, swatch(t.side === 'buy' ? COLOR.own : COLOR.dividend, 'dot'), t.side === 'buy' ? '買進' : '賣出', h('b', {}, `${words.quantity(t.quantity)} 股　${words.price(t.price)}`))),
      ...ended.map((t) => h('div', { class: 'ta-point-row' }, `${t.kind === 'added' ? '加買的賣掉' : '賣掉的買回'}（${shortDay(t.from)} 起）`, h('b', {}, gain(t.pnl, words.gain(t.pnl), masked))))];
  });
  return h('div', {}, svg, d.changes.length > 0 && h('p', { class: 'ta-unit' }, '中間分割、減資或配過股：價格換成現在的一股，提示裡的成交價是當時的。'));
}
