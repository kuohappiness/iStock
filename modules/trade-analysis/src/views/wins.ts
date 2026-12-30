// 勝率：報酬散佈圖、加減碼、停損試算。固定只算「交易」。
import type { AnalysisQueries, Figure, InstrumentId } from '@istock/sdk';
import { askOf, longDay, pct, plain, share, shortDay, shown, toneOf } from '../core.ts';
import type { Shown } from '../core.ts';
import { COLOR, gain, h, s, swatch, table, term, value } from '../dom.ts';
import type { Env, Fact, Tab, View } from '../env.ts';
import { dayLimit, rateBins } from '../figures.ts';
import { crowded, episodeRows, none, onlyTrades } from './rows.ts';
import { dot, DRAWN, hover, nearest, note, padded, plot, tone } from '../plot.ts';
import { lastYear } from './profit.ts';
import { waiting } from './wait.ts';

type Stats = Env['now']['report']['episodes']['stats'];
/** 金額：遮住時是圓點、不上色；沒有答案的照樣寫為什麼。 */
const cash = (env: Env, x: Shown, n: number | null): HTMLElement => value(x, x.missing ? '' : env.words.masked() ? 'ta-masked' : toneOf(n));

function facts(env: Env): Fact[] {
  const { now, before, words, period } = env;
  const { stats: e, list } = now.report.episodes;
  const old = before?.report.episodes.stats;
  const year = (f: Figure | undefined, text: (n: number) => string) => (f ? lastYear(period, f.value, text) : '');
  const win = shown(e.averageWin, words.gain, year(old?.averageWin, words.gain), 'episodes');
  const minus = (n: number) => words.gain(-n);
  const loss = shown(e.averageLoss, minus, year(old?.averageLoss, minus), 'episodes');
  const expect = shown(e.expectancy, words.gain, '平均每段', 'episodes');
  const worst = shown(e.largestLossRate, (n) => pct(-n), '', 'episodes');
  const best = list.reduce((n, x) => Math.max(n, x.rate), 0);
  return [
    { term: '交易段數', value: h('b', {}, `${e.count} 段`), note: old ? lastYear(period, old.count, (n) => `${n} 段`) : '' },
    { term: '平均獲利', value: cash(env, win, e.averageWin.value), note: win.note },
    { term: '平均虧損', value: cash(env, loss, e.averageLoss.value === null ? null : -e.averageLoss.value), note: loss.note },
    { term: '期望值', value: cash(env, expect, e.expectancy.value), note: expect.note },
    { term: '最大單段虧損', value: value(worst, worst.missing ? '' : 'down'), note: best > 0 ? `最大獲利 ${pct(best)}` : worst.note },
  ];
}

const HISTOGRAM = 190;
const scatter: View = {
  id: 'scatter', term: '報酬散佈圖',
  how: (env) => ['一個圓是一段投資，越大投入越多。往右抱得越久，往上賺得越多。右邊是每一層有幾段。', onlyTrades(env)],
  draw(env) {
    const { list } = env.now.report.episodes;
    if (!list.length) return [none(env)];
    const rates = list.map((e) => e.rate);
    const bins = rateBins(rates);
    const { limit, over } = dayLimit(list.map((e) => e.calendarDays));
    const p = plot({
      width: env.width, height: 340, x: [0, limit], y: padded(Math.min(0, ...bins.map((b) => b.from)), Math.max(0, ...bins.map((b) => b.to)), 0.03), axis: (n) => pct(n, Math.abs(n * 100 % 1) > 1e-6 ? 1 : 0), right: HISTOGRAM + 30,
      summary: `報酬散佈圖：${list.length} 段，最好 ${pct(rates.reduce((a, b) => Math.max(a, b)))}，最差 ${pct(rates.reduce((a, b) => Math.min(a, b)))}`,
    });
    const every = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].find((n) => limit / n <= 7) ?? 2000;
    for (let d = 0; d <= limit - every / 2; d += every) p.svg.append(note(p.x(d), 334, d ? `${d} 天` : '當天', d ? 'middle' : 'start'));
    p.svg.append(note(p.x(limit), 334, over ? `${limit} 天以上` : `${limit} 天`, 'end'));
    const most = list.reduce((n, e) => Math.max(n, e.invested), 0);
    const points = [...list].sort((a, b) => (a.close < b.close ? 1 : -1)).slice(0, DRAWN).map((e) => ({ e, x: p.x(Math.min(limit, e.calendarDays)), y: p.y(e.rate), r: Math.max(2.5, 12 * Math.sqrt(e.invested / most)) }));
    // 大的先畫，小的才不會被蓋住
    p.svg.append(s('g', { class: 'ta-dots' }, ...[...points].sort((a, b) => b.r - a.r).map((c) => dot(c.x, c.y, c.r, tone(c.e.pnl)))));
    const start = p.right + 26;
    const tall = Math.max(...bins.map((b) => b.count));
    for (const b of bins) {
      const [high, low] = [p.y(b.to), p.y(b.from)];
      const width = Math.max(2, b.count / tall * (HISTOGRAM - 44));
      p.svg.append(s('rect', { x: start, y: high + 1, width, height: Math.max(1, low - high - 2), rx: 3, style: `fill:${b.from >= 0 ? COLOR.up : COLOR.down}` }), note(start + width + 6, (high + low) / 2 + 4, String(b.count)));
    }
    p.svg.append(note(start, 334, '段數'));
    hover(p.svg, env.tips, (x, y) => {
      const near = x < p.right + 14 ? nearest(points, x, y) : undefined;
      if (near) return episodeRows(env, near.e);
      const bin = x >= start ? bins.find((b) => y >= p.y(b.to) && y < p.y(b.from)) : undefined;
      return bin ? [h('strong', {}, `${pct(bin.from)}～${pct(bin.to)}`), `${bin.count} 段`] : null;
    });
    return [h('div', {}, p.svg), crowded(list.length, DRAWN, '個圓')];
  },
};

// ---- 加減碼 ----

const trips: View = {
  id: 'trips', term: '加減碼',
  how: (env) => ['從第一次買到全部賣光，算 1 段。中間加買的那幾股又賣掉，或賣掉一部分又買回，另外算 1 次。看中間多做的有沒有幫助。', onlyTrades(env)],
  draw(env) {
    const { stats, trips: t, list } = env.now.report.episodes;
    if (!list.length) return [none(env)];
    const line = (name: Node, count: string, x: Pick<Stats, 'winRate' | 'payoff' | 'profitFactor' | 'expectancy'>, unit: 'episodes' | 'trips'): Node[] => {
      const cell = (f: Figure, text: (n: number) => string) => { const v = shown(f, text); return h('span', { class: v.missing ? 'ta-none' : undefined, title: v.missing && f.value === null && f.why === 'few' ? (unit === 'trips' ? '滿 10 次才算' : '滿 10 段才算') : undefined }, v.text); };
      const e = x.expectancy.value;
      return [name, h('span', {}, count), cell(x.winRate, share), cell(x.payoff, plain), cell(x.profitFactor, plain), e === null ? cell(x.expectancy, plain) : gain(e, env.words.gain(e), env.words.masked())];
    };
    const both = table(['', '樣本', term('勝率'), term('盈虧比'), term('獲利因子'), term('期望值')], [
      line(h('span', {}, term('整段投資'), h('small', {}, '主要看這個')), `${stats.count} 段`, stats, 'episodes'), line(h('span', {}, term('中途加減碼'), h('small', {}, '分析用')), `${t.count} 次`, t, 'trips'),
    ]);
    // 先賣後買的沒有價格圖；做過最多次的排最前面，一樣多的看最近的
    const some = list.filter((e) => e.trips > 0 && e.direction === 'long').sort((a, b) => b.trips - a.trips || (a.close < b.close ? 1 : -1)).slice(0, 100);
    if (!some.length) return [both, h('p', { class: 'ta-empty' }, '沒有中途加減碼過的，每一段都是買了就等賣光。')];
    const keyOf = (e: (typeof some)[number]) => `${e.account}|${e.instrument}|${e.open}`;
    const picked = some.find((e) => keyOf(e) === env.picked.episode) ?? some[0]!;
    const select = h('select', { class: 'ta-period ta-pick', 'aria-label': '看哪一段', 'data-key': 'episode' }, ...some.map((e) => h('option', { value: keyOf(e), selected: e === picked }, `${env.name(e.instrument)}　${longDay(e.open)}～${longDay(e.close)}　加減碼 ${e.trips} 次`)));
    select.addEventListener('change', () => { env.picked.episode = select.value; env.render(); });
    return [both, h('div', { class: 'ta-one' }, h('div', { class: 'ta-key' }, select, h('span', {}, swatch(COLOR.own, 'dot'), '買進'), h('span', {}, swatch(COLOR.dividend, 'dot'), '賣出'), h('span', {}, swatch(COLOR.up, 'dash'), '這一次賺'), h('span', {}, swatch(COLOR.down, 'dash'), '這一次賠')), story(env, picked))];
  },
};

/** 一段的買賣畫在價格上：上面一條是整段，虛線是每一次加減碼，下面是手上的股數。遮住時不寫價格、不畫股數（AC-T-13）。 */
function story(env: Env, e: Env['now']['report']['episodes']['list'][number]): Node {
  if (!env.fresh) return h('p', { class: 'ta-empty', role: 'status' }, '伺服器換了新的一份，拿到之後才看得到這一段。');
  const chart = env.store.get('priceChart', { instrument: e.instrument as InstrumentId });
  const detail = env.store.get('episode', { id: e.id });
  if (chart.value === undefined || detail.value === undefined) return waiting(env, chart.error ?? detail.error);
  if (chart.value === null || detail.value === null) return h('p', { class: 'ta-empty' }, '這一段沒有收盤價，畫不出來。');
  const { days, price } = chart.value;
  const d = detail.value;
  const [open, close] = [days.indexOf(e.open), days.indexOf(e.close)];
  if (open < 0 || close < 0) return h('p', { class: 'ta-empty' }, '這一段的日期對不上收盤價，畫不出來。');
  const [from, to] = [Math.max(0, open - 5), Math.min(days.length - 1, close + 5)];
  const prices = price.slice(from, to + 1);
  const masked = env.words.masked();
  const HEIGHT = masked ? 290 : 350;
  const p = plot({ width: env.width, height: HEIGHT, x: [from, to], y: padded(Math.min(...prices), Math.max(...prices), 0.12), axis: masked ? null : env.words.price, top: 34, bottom: masked ? 26 : 92, left: masked ? 8 : 64, summary: `${env.name(e.instrument)}，${longDay(e.open)} 到 ${longDay(e.close)}，整段 ${pct(e.rate)}，中途加減碼 ${d.trips.length} 次` });
  const { svg, x, y } = p;
  svg.append(
    s('rect', { x: x(open), y: 4, width: Math.max(4, x(close) - x(open)), height: 5, rx: 2.5, style: `fill:${tone(e.pnl)}` }),
    note((x(open) + x(close)) / 2, 25, `整段投資 1 段　${pct(e.rate)}`, 'middle', 'ta-strong ta-halo'),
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
  for (const k of [0, 0.25, 0.5, 0.75, 1]) { const i = Math.round(from + k * (to - from)); svg.append(note(x(i), HEIGHT - 6, shortDay(days[i]!), k === 0 ? 'start' : k === 1 ? 'end' : 'middle')); }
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

// ---- 停損試算 ----

/** 3%～20%，每 1% 算一次。 */
const LIMITS = Array.from({ length: 18 }, (_, i) => i + 3);
export const DEFAULT_STOP = 8;
type Stop = AnalysisQueries['stopLoss']['value'];

const stop: View = {
  id: 'stop', term: '停損試算',
  how: (env) => [`拉那條直線，看「賠到這裡就賣」${env.period === 'all' ? '' : '這段期間'}會變怎樣。`, swatch(COLOR.own), '在虛線上面，才是比實際的做法好。', onlyTrades(env)],
  draw(env) {
    if (!env.now.report.episodes.list.length) return [none(env)];
    const { from, to } = askOf(env.period, 'trade');
    const range = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
    // 現在停的那一格先問，其他的接著一個一個來
    const order = [env.picked.stop, ...LIMITS.filter((n) => n !== env.picked.stop)];
    const got = new Map(order.map((n) => [n, env.store.get('stopLoss', { ...range, limit: n / 100 })]));
    const error = [...got.values()].find((g) => g.value === undefined && g.error)?.error;
    if (error) return [waiting(env, error)];
    const done = LIMITS.flatMap((n) => { const v = got.get(n)!.value; return v ? [{ n, v }] : []; });
    if (done.length < LIMITS.length) return [h('p', { class: 'ta-empty', role: 'status' }, `正在拿資料…試算 ${done.length} / ${LIMITS.length}`)];
    return [tryStop(env, done)];
  },
};

function tryStop(env: Env, list: readonly { n: number; v: Stop }[]): Node {
  const { words } = env;
  const masked = words.masked();
  const before = list[0]!.v.before;
  const totals = [before.pnl, ...list.map((x) => x.v.after.pnl)];
  const p = plot({ width: env.width, height: 300, x: [LIMITS[0]!, LIMITS.at(-1)!], y: padded(Math.min(0, ...totals), Math.max(0, ...totals), 0.1), axis: masked ? null : words.gain, left: masked ? 24 : 92, right: 110, bottom: 48, top: 24, summary: '停損試算：不同的停損幅度下的合計損益' });
  const { svg, x, y } = p;
  svg.append(s('line', { class: 'ta-real', x1: p.left, x2: p.right, y1: y(before.pnl), y2: y(before.pnl) }), note(p.right + 10, y(before.pnl) + 4, '實際的做法', 'start', 'ta-strong'),
    s('path', { class: 'ta-line', style: `stroke:${COLOR.own};stroke-width:2.5`, d: `M${list.map((c) => `${x(c.n).toFixed(1)} ${y(c.v.after.pnl).toFixed(1)}`).join('L')}` }), ...list.map((c) => dot(x(c.n), y(c.v.after.pnl), 3.5, COLOR.own)));
  for (const n of [3, 5, 8, 10, 12, 15, 20]) svg.append(note(x(n), 294, `-${n}%`, 'middle'));
  const rule = s('line', { class: 'ta-rule', y1: 20, y2: p.bottom + 10 });
  const mark = s('circle', { class: 'ta-dot', r: 7, style: `fill:${COLOR.own};stroke:${COLOR.back}` });
  const title = note(0, 14, '', 'middle', 'ta-strong ta-halo');
  svg.append(rule, mark, title);
  // 拉桿疊在橫軸上；拉的時候只改這一塊，不整頁重畫，不然拉到一半會斷掉
  const slider = h('input', { type: 'range', class: 'ta-slider', min: LIMITS[0], max: LIMITS.at(-1), step: 1, 'aria-label': '賠超過幾 % 就賣', 'data-key': 'stop', style: `left:${p.left - 8}px;width:${p.right - p.left + 16}px` });
  const under = h('div', {});
  const show = (n: number) => {
    const { v } = list.find((c) => c.n === n)!;
    for (const a of ['x1', 'x2']) rule.setAttribute(a, String(x(n)));
    mark.setAttribute('cx', String(x(n)));
    mark.setAttribute('cy', String(y(v.after.pnl)));
    title.setAttribute('x', String(Math.min(p.right - 50, Math.max(p.left + 50, x(n)))));
    title.textContent = `賠超過 ${n}% 就賣`;
    slider.setAttribute('aria-valuetext', `賠超過 ${n}% 就賣`);
    const cells = (name: string, o: Stop['before']): Node[] => {
      const { stats: t } = o;
      const text = (f: Figure, of: (n: number) => string, cls = '') => { const z = shown(f, of); return h('span', { class: z.missing ? 'ta-none' : cls }, z.text); };
      const e = t.expectancy.value;
      return [h('span', {}, name), text(t.winRate, share), text(t.payoff, plain), e === null ? text(t.expectancy, plain) : gain(e, words.gain(e), masked), text(t.largestLossRate, (w) => pct(-w), 'down'), gain(o.pnl, words.gain(o.pnl), masked)];
    };
    const same = v.stopped - v.better - v.worse;
    under.replaceChildren(
      table(['', term('勝率'), term('盈虧比'), term('期望值'), term('最大單段虧損'), '合計損益'], [cells('實際的做法', v.before), cells(`賠超過 ${n}% 就賣`, v.after)]),
      h('p', { class: 'ta-say' }, v.stopped === 0 ? `沒有一段賠超過 ${n}%，結果一樣。` : `賠超過 ${n}% 就賣，會提早賣掉 ${v.stopped} 段：${v.better} 段少賠，${v.worse} 段反而更差${v.recovered ? `（其中 ${v.recovered} 段後來是賺的）` : ''}${same ? `，${same} 段沒差` : ''}。`),
      h('p', { class: 'ta-unit' }, '這是假設，不是建議。用收盤價判斷、用那天的收盤價賣；沒有算進拿回來的錢再去買別的。'));
  };
  slider.value = String(env.picked.stop);
  slider.addEventListener('input', () => { env.picked.stop = Number(slider.value); show(env.picked.stop); });
  show(env.picked.stop);
  return h('div', {}, h('div', { class: 'ta-try' }, svg, slider), under);
}

export const wins: Tab = { id: 'wins', title: '勝率', facts, views: [scatter, trips, stop] };
