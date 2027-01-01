// 習慣：進出場效率、持股時間軸、持有天數分布、賣出後走勢、向下攤平。除了持股時間軸，固定只算「交易」。
import type { EpisodeRow, Figure, InstrumentId, Rgba } from '@istock/sdk';
import { longDay, pct, plain, REASONS, share, shown, timeTicks, toneOf } from '../core.ts';
import { COLOR, gain, h, shownTone, link, s, swatch, table, term, value } from '../dom.ts';
import type { Env, Fact, Tab, View } from '../env.ts';
import { roomFor, sheet, textWidth } from '../shape.ts';
import { HOLDS, holds, lanes, meanLine, piles, quantile, swarm, swings } from '../figures.ts';
import { bold, dot, hover, LINES, nearest, note, padded, plot, row, thin, tone } from '../plot.ts';
import type { Plot } from '../plot.ts';
import { heat, lastYear } from './profit.ts';
import { collect, crowded, episodeRows, none, onlyTrades } from './rows.ts';
import { waiting } from './wait.ts';

function facts({ now, before, period }: Env): Fact[] {
  const { holdingDays: h1, list } = now.report.episodes;
  const old = before?.report.episodes.holdingDays;
  const days = (n: number) => `${n.toFixed(0)} 天`;
  const long = (f: Figure, last: Figure | undefined) => shown(f, days, last ? lastYear(period, last.value, days) : '', 'episodes');
  const [win, loss] = [long(h1.wins, old?.wins), long(h1.losses, old?.losses)];
  const x = swings(list);
  const few = '抱過夜的滿 10 段才算';
  const rate = (f: Figure, note: string, sign = 1) => { const v = shown(f, (n) => pct(n * sign), note, 'episodes'); return { value: value(v, f.value === null ? '' : toneOf(f.value * sign)), note: f.value === null && f.why === 'few' ? few : v.note }; };
  return [
    { term: '獲利持有天數', value: value(win), note: win.note }, { term: '虧損持有天數', value: value(loss), note: loss.note },
    { term: 'MFE 中位數', ...rate(x.mfe, '途中最多賺到') }, { term: 'MAE 中位數', ...rate(x.mae, '途中最多賠到') },
    { term: '獲利回吐', ...rate(x.giveback, `賺過 5% 又變賠 ${x.turned} 段`, -1) },
  ];
}
/** 比率的軸：整數的不寫小數。 */
const rateAxis = (n: number): string => pct(n, Math.abs(n * 100 % 1) > 1e-6 ? 1 : 0);
/** 上下界：極端的幾條細線不要把其他的壓扁，超出的貼在邊上；平均線一定整條放得下。 */
export function limits(lines: readonly (readonly number[])[], means: readonly { line: readonly number[] }[]): [number, number] {
  const thick = means.flatMap((m) => m.line);
  const highs = lines.map((l) => l.reduce((a, b) => Math.max(a, b), 0));
  const lows = lines.map((l) => l.reduce((a, b) => Math.min(a, b), 0));
  return padded(thick.reduce((a, b) => Math.min(a, b), Math.min(-0.01, quantile(lows, 0.02))), thick.reduce((a, b) => Math.max(a, b), Math.max(0.01, quantile(highs, 0.98))), 0.04);
}
type Mean = { line: readonly number[]; name: string; color: string };
/** 手機：線尾放不下名字，寫在圖的上面。 */
const legend = (env: Env, list: readonly Mean[]): Node | undefined => (env.shape !== 'phone' ? undefined : h('div', { class: 'ta-key' }, ...list.flatMap((m) => (m.line.length ? [h('span', {}, swatch(m.color, m.name === '大盤' ? 'dash' : 'line'), end(m))] : []))));
const end = (m: Mean): string => `${m.name} ${pct(m.line.at(-1)!)}`;
const ends = (list: readonly Mean[]): string[] => list.filter((m) => m.line.length).map(end);
/** 手機：最右邊的刻度置中，右邊留它的一半。 */
const half = (text: string): number => Math.max(16, Math.ceil(textWidth(text) / 2));
/** 兩條（或三條）粗線的名字寫在線尾，疊在一起時往下推開。 */
function names(p: Plot, list: readonly Mean[], text: boolean): void {
  let used = -Infinity;
  for (const x of list.filter((l) => l.line.length).map((l) => ({ ...l, cx: p.x(l.line.length - 1), cy: p.y(l.line.at(-1)!) })).sort((a, b) => a.cy - b.cy)) {
    used = Math.max(x.cy + 4, used + 18);
    p.svg.append(dot(x.cx, x.cy, 5, x.color));
    if (text) p.svg.append(note(x.cx + 11, used, end(x), 'start', 'ta-strong ta-halo'));
  }
}
const recent = (list: readonly EpisodeRow[]): EpisodeRow[] => [...list].sort((a, b) => (a.close < b.close ? 1 : -1));

const efficiency: View = {
  id: 'efficiency', term: '進出場效率',
  how: (env) => ['每條線是一段投資，都從進場那天走到賣光，0% 是不賺不賠。粗線是平均，看得出賺的抱多久、賠的拖多久。當天買賣的不畫。', onlyTrades(env)],
  draw(env) {
    const list = recent(env.now.report.episodes.list).filter((e) => e.tradingDays > 0);
    if (!list.length) return [none(env)];
    const got = collect(env, 'paths', list);
    if (!got.value) return [waiting(env, got.error)];
    const of = (some: readonly EpisodeRow[]) => some.flatMap((e) => { const l = got.value![e.id]; return l?.length ? [l] : []; });
    const all = of(list);
    if (!all.length) return [none(env)];
    const last = Math.max(10, Math.min(120, Math.ceil(quantile(all.map((l) => l.length), 0.95) / 10) * 10));
    const cut = (lines: readonly number[][]) => lines.map((l) => l.slice(0, last + 1));
    const [win, loss] = [cut(of(list.filter((e) => e.pnl > 0))), cut(of(list.filter((e) => e.pnl < 0)))];
    const means = [{ line: meanLine(win), name: '獲利平均', color: COLOR.up }, { line: meanLine(loss), name: '虧損平均', color: COLOR.down }];
    const p = plot({ width: env.width, height: env.tall(340), x: [0, last], y: limits(cut(all), means), axis: rateAxis, right: env.shape === 'phone' ? half(`${last} 天`) : roomFor(130, ends(means), 16), summary: `進出場效率：${all.length} 段從進場起每天的賺賠` });
    const some = cut(of(list.slice(0, LINES).filter((e) => e.pnl > 0)));
    const other = cut(of(list.slice(0, LINES).filter((e) => e.pnl < 0)));
    const faint = Math.max(0.12, 0.4 - list.length / 1000);
    p.svg.append(thin(some, p, COLOR.up, faint), thin(other, p, COLOR.down, faint));
    for (const m of means) if (m.line.length) p.svg.append(...bold(m.line, p, m.color));
    names(p, means, env.shape !== 'phone');
    for (let d = 0; d <= last; d += (last <= 50 ? 5 : last <= 80 ? 10 : 20) * (env.shape === 'phone' ? 2 : 1)) p.svg.append(note(p.x(d), p.bottom + 20, d ? `${d} 天` : '進場', p.x(d) + 20 > env.width ? 'end' : 'middle'));
    hover(p.svg, env.tips, (x) => {
      const d = Math.round((x - p.left) / (p.right - p.left) * last);
      if (d < 0 || d > last) return null;
      return [h('strong', {}, d ? `進場後第 ${d} 個交易日` : '進場那天的收盤'), ...means.map((m) => row(m.name, m.line[d] === undefined ? '剩不到 5 段' : pct(m.line[d]), m.color)), `還抱著的 ${all.filter((l) => l.length > d).length} 段`];
    });
    return [legend(env, means), h('div', {}, p.svg), h('p', { class: 'ta-unit' }, '橫軸是交易日。平均只畫到還剩 5 段為止。'), crowded(list.length, LINES, '條線')];
  },
};

// ---- 持股時間軸 ----

interface Span { id: number; instrument: string; from: string; to: string; open: boolean; rate: number | null; pnl: number | null; why: string; long: boolean; dayTrade: boolean }
const ROWS = 40;
const LANE = 24;
const timeline: View = {
  id: 'timeline', term: '持股時間軸',
  how: () => ['一條是一段，從買進到賣光。', swatch(COLOR.up), '賺　', swatch(COLOR.down), '賠，顏色越深幅度越大；虛線框是還沒賣。長期持有的放最上面。'],
  draw(env) {
    const { report: r, spans, marks } = env.now;
    const { days } = r.curve;
    const [first, last] = [days[0], r.to];
    if (first === undefined || last === null) return [none(env)];
    const isLong = (id: string) => marks[id as InstrumentId] === 'long';
    const list: Span[] = [
      ...r.episodes.list.map((e): Span => ({ id: e.id, instrument: e.instrument, from: e.open, to: e.close, open: false, rate: e.rate, pnl: e.pnl, why: '', long: isLong(e.instrument), dayTrade: e.dayTrade })),
      ...spans.flatMap((e): Span[] => (e.open === null || e.dust ? [] : [{ id: e.id, instrument: e.instrument, from: e.open, to: e.close ?? last, open: e.close === null, rate: e.rate, pnl: e.pnl, why: e.reason ? REASONS[e.reason] : '', long: isLong(e.instrument), dayTrade: e.dayTrade }])),
    ].filter((x) => x.to >= first && x.from <= last);
    if (!list.length) return [none(env)];
    const time = (day: string): number => Date.parse(`${day}T00:00:00Z`) / 86_400_000;
    const [t0, t1] = [time(first), time(last) + 1];
    const phone = env.shape === 'phone';
    const [left, right] = [phone ? 78 : 104, env.width - 4];
    const x = (t: number): number => left + (Math.min(t1, Math.max(t0, t)) - t0) / (t1 - t0) * (right - left);
    // 長期持有的在最上面，其他的照最近一次買進
    const groups = [...Map.groupBy(list, (e) => e.instrument)].map(([id, some]) => ({ id, some, long: some[0]!.long, late: some.reduce((n, e) => (e.from > n ? e.from : n), '') }))
      .sort((a, b) => Number(b.long) - Number(a.long) || (a.late < b.late ? 1 : a.late > b.late ? -1 : a.id < b.id ? -1 : 1));
    const seen = env.picked.allRows ? groups : groups.slice(0, ROWS);
    const max = Math.max(0.02, quantile(list.map((e) => Math.abs(e.rate ?? 0)), 0.95));
    // 月份寫在最上面；檔數多的，最下面再寫一次
    let top = 24;
    const drawn: (Span & { a: number; b: number; y: number })[] = [];
    const rows = seen.map((g, i) => {
      if (i > 0 && !g.long && seen[i - 1]!.long) top += 9;
      const placed = lanes(g.some.map((e) => ({ from: time(e.from), to: time(e.to) })));
      const y = top;
      g.some.forEach((e, k) => { const a = x(time(e.from)); drawn.push({ ...e, a, b: Math.max(a + 4, x(time(e.to) + 1) - 2), y: y + placed[k]! * LANE }); });
      top += (Math.max(...placed) + 1) * LANE;
      return { ...g, y };
    });
    const long = seen.length > 12;
    const height = top + (long ? 30 : 8);
    const svg = s('svg', { class: 'ta-chart', width: env.width, height, role: 'img', 'aria-label': `持股時間軸：${groups.length} 檔、${list.length} 段` });
    let used = -Infinity;
    for (const t of timeTicks(days)) {
      const at = x(time(days[t.at]!));
      if (at - used < 40 || at + 34 > env.width) continue;
      used = at;
      svg.append(s('line', { class: 'ta-grid', x1: at, x2: at, y1: 6, y2: top + 6 }), note(at + 3, 14, t.text));
      if (long) svg.append(note(at + 3, height - 6, t.text));
    }
    rows.forEach((g, i) => {
      if (i > 0 && !g.long && rows[i - 1]!.long) svg.append(s('line', { class: 'ta-axis', x1: 0, x2: env.width, y1: g.y - 4, y2: g.y - 4 }));
      const name = env.name(g.id);
      svg.append(note(0, g.y + 16, name.length > (phone ? 5 : 7) ? `${name.slice(0, phone ? 4 : 6)}…` : name, 'start', 'ta-strong'));
    });
    for (const e of drawn) {
      const [style, ink] = e.rate === null ? ['fill:var(--control-bg)', 'var(--muted)'] : cell(env, e.rate, max);
      svg.append(s('rect', { class: e.open && !e.long ? 'ta-span ta-still' : 'ta-span', x: e.a.toFixed(1), y: e.y + 4, width: (e.b - e.a).toFixed(1), height: 16, rx: 4, style }));
      const text = `${e.open && e.long ? '持有中　' : ''}${e.rate === null ? '—' : pct(e.rate)}`;
      if (e.b - e.a > (text.length > 8 ? 110 : 50)) svg.append(s('text', { class: 'ta-in', x: ((e.a + e.b) / 2).toFixed(1), y: e.y + 16, 'text-anchor': 'middle', style: `fill:${ink}` }, text));
    }
    hover(svg, env.tips, (px, py) => {
      const e = drawn.findLast((d) => px >= d.a - 2 && px <= d.b + 2 && py >= d.y && py < d.y + LANE);
      if (!e) return null;
      return [h('strong', {}, env.name(e.instrument), e.dayTrade ? '　當沖' : ''), `${longDay(e.from)}～${e.open ? '還抱著' : longDay(e.to)}`, ...(e.why ? [e.why] : []),
        ...(e.rate === null ? [] : [row('報酬率', pct(e.rate))]), ...(e.pnl === null ? [] : [h('div', { class: 'ta-point-row' }, '損益', h('b', {}, gain(e.pnl, env.words.gain(e.pnl), env.words.masked())))])];
    });
    return [h('div', {}, svg), groups.length > ROWS ? link('all-rows', env.picked.allRows ? `只看前 ${ROWS} 檔` : `看全部 ${groups.length} 檔`, () => { env.picked.allRows = !env.picked.allRows; env.render(); }) : undefined];
  },
};
/** 一條的底色與字的顏色，和每月損益的格子同一套深淺；幅度小到不上色的給灰底。 */
function cell(env: { tones: { up: Rgba; down: Rgba; back: Rgba; inks: readonly [Rgba, Rgba] } }, rate: number, max: number): [string, string] {
  const [background, color] = heat(env, rate, max).split(';');
  return background ? [background.replace('background:', 'fill:'), color!.replace('color:', '')] : ['fill:var(--control-bg)', 'var(--text)'];
}

// ---- 持有天數分布 ----

const spread: View = {
  id: 'holds', term: '持有天數分布',
  how: (env) => ['照抱幾天分成六組。中線往上是賺的段數，往下是賠的，看得出你抱多久的時候最會賺。', onlyTrades(env)],
  draw(env) {
    const { list } = env.now.report.episodes;
    if (!list.length) return [none(env)];
    const groups = holds(list);
    const most = Math.max(1, ...groups.flatMap((g) => [g.wins, g.losses]));
    // 手機：一組只有五十幾 px，勝率與合計寫成下面的表
    const phone = env.shape === 'phone';
    const [left, middle, tall] = phone ? [0, 112, 84] : [84, 140, 110];
    const wide = phone ? 32 : 52;
    const step = (env.width - left) / groups.length;
    const svg = s('svg', { class: 'ta-chart', width: env.width, height: phone ? 252 : 334, role: 'img', 'aria-label': `持有天數分布：${groups.map((g) => `${g.title} 賺 ${g.wins} 段、賠 ${g.losses} 段`).join('；')}` }, s('line', { class: 'ta-axis', x1: left, x2: env.width, y1: middle, y2: middle }));
    groups.forEach((g, i) => {
      const x = left + (i + 0.5) * step;
      const [up, down] = [g.wins / most * tall, g.losses / most * tall];
      const text = (y: number, t: string, cls = 'ta-strong') => note(x, y, t, 'middle', cls);
      if (up) svg.append(s('rect', { x: x - wide / 2, y: middle - 2 - up, width: wide, height: up, rx: 4, style: `fill:${COLOR.up}` }));
      if (down) svg.append(s('rect', { x: x - wide / 2, y: middle + 2, width: wide, height: down, rx: 4, style: `fill:${COLOR.down}` }));
      const pnl = text(328, env.words.gain(g.pnl), env.words.masked() ? '' : `ta-${toneOf(g.pnl)}`);
      svg.append(text(middle - up - 9, String(g.wins)), text(middle + down + 19, String(g.losses)));
      if (phone) svg.append(text(244, HOLDS[i]![3], ''));
      else svg.append(text(288, g.title), g.winRate === null ? text(308, g.count ? '樣本不夠' : '—', '') : text(308, share(g.winRate)), pnl);
    });
    if (!phone) for (const [y, t] of [[90, '賺的段數'], [200, '賠的段數'], [288, '持有'], [308, '勝率'], [328, '合計損益']] as const) svg.append(note(0, y, t));
    const rows = phone && table(['持有', '段數', '勝率', '合計損益'], groups.map((g) => [g.title, `${g.count} 段`, g.winRate === null ? h('span', { class: 'ta-none' }, g.count ? '樣本不夠' : '—') : share(g.winRate), gain(g.pnl, env.words.gain(g.pnl), env.words.masked())]));
    return [h('div', {}, svg), rows || undefined, h('p', { class: 'ta-unit' }, '不到 10 段的不寫勝率。抱幾天算日曆天，含假日。')];
  },
};

// ---- 賣出後走勢 ----

const DAYS_AFTER = 60;
const after: View = {
  id: 'after', term: '賣出後走勢',
  how: (env) => ['每條線是一段賣光之後 60 個交易日的漲跌，含股利。粗線是平均', env.now.report.episodes.afterSales.every((a) => a.excess.value === null && a.excess.why === 'noIndex') ? '（還沒有大盤的資料，先不比）' : '，虛線是大盤', '；往上走就是賣太早，往下走就是賣得對。', onlyTrades(env)],
  draw(env) {
    const list = recent(env.now.report.episodes.list).filter((e) => e.direction === 'long');
    if (!list.length) return [none(env)];
    const got = collect(env, 'afterPaths', list);
    if (!got.value) return [waiting(env, got.error)];
    // 平均只看滿 60 天的，不然越後面越少段，線會自己跳
    const full = list.flatMap((e) => { const p = got.value![e.id]; return p && p.own.length > DAYS_AFTER ? [{ e, ...p }] : []; });
    const { afterSales } = env.now.report.episodes;
    const cellOf = (f: Figure, text: (n: number) => string, colored = true) => { const v = shown(f, text); return h('span', { class: v.missing ? 'ta-none' : colored ? shownTone(f.value!, v.text) : undefined }, v.text); };
    const phone = env.shape === 'phone';
    const below = table(['賣光之後', '平均漲跌', term('和大盤差'), term('後來更高的'), phone ? '段數' : '看得到的段數'], afterSales.map((a) => [phone ? `${a.days} 天` : `${a.days} 個交易日`, cellOf(a.average, pct), cellOf(a.excess, pct), cellOf(a.higher, share, false), `${a.count} 段`]), 'ta-tight');
    const small = h('p', { class: 'ta-unit' }, '還沒滿那麼多天的不算，所以越下面段數越少；圖只畫滿 60 天的。');
    if (full.length < 5) return [h('p', { class: 'ta-empty' }, `賣光之後滿 60 個交易日的只有 ${full.length} 段，滿 5 段才畫圖。`), below, small];
    const of = (win: boolean) => full.filter((f) => (win ? f.e.pnl > 0 : f.e.pnl < 0));
    const means = [
      { line: meanLine(full.filter((f) => f.market.length > DAYS_AFTER).map((f) => f.market)), name: '大盤', color: COLOR.market },
      { line: meanLine(of(true).map((f) => f.own)), name: '賺錢賣的', color: COLOR.up }, { line: meanLine(of(false).map((f) => f.own)), name: '賠錢賣的', color: COLOR.down },
    ];
    const p = plot({ width: env.width, height: env.tall(300), x: [0, DAYS_AFTER], y: limits(full.map((f) => f.own), means), axis: rateAxis, right: phone ? half(`${DAYS_AFTER} 天`) : roomFor(150, ends(means), 16), summary: `賣出後走勢：${full.length} 段賣光之後 60 個交易日的漲跌` });
    // full 照賣光的日子由近到遠排
    const drawn = full.slice(0, LINES);
    const faint = Math.max(0.1, 0.3 - full.length / 1500);
    for (const win of [true, false]) p.svg.append(thin(drawn.filter((f) => (win ? f.e.pnl > 0 : f.e.pnl < 0)).map((f) => f.own), p, win ? COLOR.up : COLOR.down, faint));
    for (const m of means) if (m.line.length) p.svg.append(...bold(m.line, p, m.color, m.name === '大盤'));
    names(p, means, env.shape !== 'phone');
    for (const d of phone ? [0, 20, 40, 60] : [0, 5, 10, 20, 40, 60]) p.svg.append(note(p.x(d), p.bottom + 20, d ? `${d} 天` : '賣光', 'middle'));
    hover(p.svg, env.tips, (x) => {
      const d = Math.round((x - p.left) / (p.right - p.left) * DAYS_AFTER);
      return d < 0 || d > DAYS_AFTER ? null : [h('strong', {}, d ? `賣光後第 ${d} 個交易日` : '賣光那天'), ...means.flatMap((m) => (m.line.length ? [row(m.name, pct(m.line[d]!), m.color)] : []))];
    });
    return [legend(env, means), h('div', {}, p.svg), below, small, crowded(full.length, LINES, '條線')];
  },
};

// ---- 向下攤平 ----

/** 一格多寬、上下各留多少。 */
const [CELL, ROOM] = [12, 46];
/** 橫軸：兩排共用。最高的那一疊擠到每個圓露出不到 4px 時，圓點看不出多少，兩排都改成一格一根（many）。 */
function rates(env: Env) {
  const { list } = env.now.report.episodes;
  const max = Math.max(0.05, quantile(list.map((e) => Math.abs(e.rate)), 0.98) * 1.05);
  const of = (from: number, to: number) => list.reduce(([a, b], e) => [Math.min(a, e.rate), Math.max(b, e.rate)] as const, [from, to] as const);
  const [least, most] = of(Infinity, -Infinity);
  const [low, high] = [Math.max(-max, Math.min(-0.02, ...padded(least, 0))), Math.min(max, Math.max(0.02, ...padded(0, most)))];
  // 手機：名稱、段數與平均寫在每一排的上面，左邊不留
  const [left, right] = [env.shape === 'phone' ? 16 : 116, env.width - 16];
  const x = (r: number): number => left + (Math.min(high, Math.max(low, r)) - low) / (high - low) * (right - left);
  const rows = [true, false].map((yes) => { const some = list.filter((e) => e.averagedDown === yes); return piles(some.map((e) => x(e.rate)), x(0), CELL).map((p) => ({ cell: p.cell, list: p.at.map((i) => some[i]!) })); });
  const many = rows.some((row) => row.some((p) => (p.list.length - 1) * 4 > 2 * ROOM));
  return { low, high, left, right, x, rows, many, rate: (px: number) => low + (px - left) / (right - left) * (high - low) };
}
const averaging: View = {
  id: 'averaging', term: '向下攤平',
  how: (env) => [`向下攤平＝價格比你的平均成本低時又加買。${env.now.report.episodes.list.length && rates(env).many ? '一根越高，那個報酬率的段數越多（兩排各照自己最高的那一根畫）' : '一個圓是一段'}，越右邊賺越多，直線是平均。`, onlyTrades(env)],
  draw(env) {
    const { list, averagedDown: both } = env.now.report.episodes;
    if (!list.length) return [none(env)];
    const { low, high, right, x, rows, many, rate } = rates(env);
    const phone = env.shape === 'phone';
    const svg = s('svg', { class: 'ta-chart', width: env.width, height: 286, role: 'img', 'aria-label': `向下攤平：有 ${both.yes.count} 段，沒有 ${both.no.count} 段` });
    const step = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5].find((n) => (high - low) / n <= (phone ? 5 : 10)) ?? 10;
    for (let k = Math.ceil(low / step); k * step <= high + 1e-9; k++) svg.append(s('line', { class: k === 0 ? 'ta-axis' : 'ta-grid', x1: x(k * step), x2: x(k * step), y1: 6, y2: 260 }), note(x(k * step), 280, rateAxis(k * step), 'middle'));
    const points: { x: number; y: number; e: EpisodeRow }[] = [];
    const bars: { x: number; y: number; height: number; list: EpisodeRow[] }[] = [];
    for (const [yes, y, title] of [[true, 70, '有向下攤平'], [false, 198, '沒有']] as const) {
      const stats = yes ? both.yes : both.no;
      const mean = stats.expectancyRate.value;
      if (phone) svg.append(s('g', { class: 'ta-over' }, note(0, y - 57, `${title}　${stats.count} 段${mean === null ? '' : `　平均 ${pct(mean)}`}`, 'start', 'ta-strong ta-halo')));
      else svg.append(note(0, y - 4, title, 'start', 'ta-strong'), note(0, y + 14, `${stats.count} 段`));
      const some = rows[yes ? 0 : 1]!;
      if (many) {
        const top = Math.max(0, ...some.map((p) => p.list.length));
        for (const p of some) bars.push({ x: x(0) + (p.cell + 0.5) * CELL, y, height: Math.max(2, p.list.length / top * 2 * ROOM), list: p.list });
      } else {
        const each = list.filter((e) => e.averagedDown === yes).sort((a, b) => a.rate - b.rate);
        swarm(each.map((e) => x(e.rate)), x(0), CELL, ROOM).forEach((at, i) => points.push({ x: at.x, y: y + at.y, e: each[i]! }));
      }
      if (mean !== null) svg.append(s('g', { class: 'ta-over' }, s('line', { class: 'ta-rule', x1: x(mean), x2: x(mean), y1: y - 52, y2: y + 52 }), !phone && note(Math.min(x(mean), right - 40), y - 57, `平均 ${pct(mean)}`, 'middle', 'ta-strong ta-halo')));
    }
    svg.append(s('g', { class: 'ta-dots' }, ...points.map((c) => dot(c.x, c.y, 5.5, tone(c.e.pnl))), ...bars.map((b) => s('rect', { x: (b.x - CELL / 2 + 1).toFixed(1), y: (b.y - b.height / 2).toFixed(1), width: CELL - 2, height: b.height.toFixed(1), rx: 1, style: `fill:${tone(b.x - x(0))}` }))), ...svg.querySelectorAll('.ta-over'));
    // 兩端的那一根，超出範圍的也算在裡面
    const range = (b: (typeof bars)[number]): string => { const [from, to] = [rate(b.x - CELL / 2), rate(b.x + CELL / 2)]; return from <= low ? `${pct(to)} 以下` : b.x + CELL / 2 > right + 1e-6 ? `${pct(from)} 以上` : `${pct(from)}～${pct(to)}`; };
    hover(svg, env.tips, (px, py) => {
      const near = nearest(points, px, py, 14);
      if (near) return episodeRows(env, near.e);
      const bar = bars.find((b) => Math.abs(px - b.x) <= CELL / 2 && Math.abs(py - b.y) <= ROOM + 6);
      return bar ? [h('strong', {}, range(bar)), row('段數', `${bar.list.length} 段`), row('合計損益', env.words.gain(bar.list.reduce((n, e) => n + e.pnl, 0)))] : null;
    });
    const line = (name: string, o: typeof both.yes, yes: boolean): Node[] => {
      const cellOf = (f: Figure, text: (n: number) => string) => { const v = shown(f, text); return h('span', { class: v.missing ? 'ta-none' : undefined }, v.text); };
      const cash = (n: number) => gain(n, env.words.gain(n), env.words.masked());
      return [h('span', {}, name), h('span', {}, `${o.count} 段`), cellOf(o.winRate, share), cellOf(o.payoff, plain), o.expectancy.value === null ? cellOf(o.expectancy, plain) : cash(o.expectancy.value), cash(list.reduce((n, e) => (e.averagedDown === yes ? n + e.pnl : n), 0))];
    };
    return [h('div', {}, svg), sheet(env.shape, ['', '段數', term('勝率'), term('盈虧比'), term('期望值'), '合計損益'], [line('有向下攤平', both.yes, true), line('沒有', both.no, false)])];
  },
};
export const habits: Tab = { id: 'habits', title: '習慣', facts, views: [efficiency, timeline, spread, after, averaging] };
