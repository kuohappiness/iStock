// 風險：回撤、滾動波動率、持股集中度。
import { lineChart } from '../chart.ts';
import { against, besides, fallsOf, hasMarket, longDay, lowest, marketLate, pct, plain, rollingAcross, share, shown } from '../core.ts';
import { COLOR, h, swatch, table, value } from '../dom.ts';
import { sheet } from '../shape.ts';
import type { Env, Fact, Tab, View } from '../env.ts';
import { lastYear } from './profit.ts';
import { waiting } from './wait.ts';

function facts({ now, before, name, period }: Env): Fact[] {
  const { drawdown, returns: r, concentration, curve } = now.report;
  const max = shown(drawdown.max, (n) => pct(-n));
  const sortino = shown(r.sortino, plain, before ? lastYear(period, before.report.returns.sortino.value, plain) : '');
  const beta = against(r.beta, curve, plain, '大盤動 1% 時的幅度');
  const late = marketLate(curve);
  const market = hasMarket(curve) ? `大盤 ${pct(lowest(fallsOf(curve.market)))}${late ? `（到 ${late}）` : ''}` : '';
  const top = concentration.holdings[0];
  return [
    { term: '最大回撤', value: value(max, max.missing || drawdown.max.value === 0 ? '' : 'down'), note: max.note || market },
    { term: '最長回撤期間', value: h('b', { class: max.missing ? 'ta-none' : undefined }, max.missing ? '—' : `${drawdown.longest} 天`), note: '交易日，回到高點為止' },
    { term: '索提諾值', value: value(sortino), note: sortino.note },
    { term: 'Beta', value: value(beta), note: beta.note },
    { term: '最大單一持股', value: h('b', { class: top ? undefined : 'ta-none' }, top ? share(top.weight) : '—'), note: [top ? name(top.instrument) : besides(now) ? '' : '期末沒有持股', besides(now)].filter(Boolean).join('，') },
  ];
}

const drawdown: View = {
  id: 'drawdown', term: '回撤',
  how: ({ now }) => ['線在 0% 是創新高，往下是離高點掉了多少。淡底是掉最深的那一次。　', swatch(COLOR.down), '我　', ...(hasMarket(now.report.curve) ? [swatch(COLOR.market), '大盤'] : [])],
  draw(env) {
    const { curve, drawdown: d } = env.now.report;
    if (env.now.drawdown.every((v) => v === null)) return [h('p', { class: 'ta-empty' }, '這段期間沒有買進的部位，算不出回撤。')];
    const [first] = d.top;
    const at = (day: string): number => Math.max(0, curve.days.indexOf(day));
    const chart = lineChart({
      days: curve.days, width: env.width, height: env.tall(290), zero: true, text: pct, axis: (n) => pct(n, Math.abs(n * 100 % 1) > 1e-6 ? 1 : 0), tips: env.tips,
      series: [{ name: '大盤', values: fallsOf(curve.market), color: COLOR.market, width: 1.5 }, { name: '我', values: env.now.drawdown, color: COLOR.down, area: true }],
      ...(first ? { shade: { from: at(first.from), to: first.recovered ? at(first.recovered) : curve.days.length - 1 }, notes: [{ at: at(first.trough), value: -first.depth, text: `最大回撤 ${pct(-first.depth)}`, color: COLOR.down }] } : {}),
      summary: first ? `回撤：最深 ${pct(-first.depth)}，在 ${longDay(first.trough)}` : '這段期間沒有掉過',
    });
    return [h('div', {}, chart), d.top.length ? sheet(env.shape, ['前三大回撤', '高點', '低點', '回到高點', '幅度', '歷時'], d.top.map((t, i) => [
      `第 ${i + 1} 大`, longDay(t.from), longDay(t.trough), t.recovered ? longDay(t.recovered) : h('span', { class: 'ta-none' }, '還沒回來'), h('span', { class: 'down' }, pct(-t.depth)), `${t.days} 個交易日`,
    ])) : undefined];
  },
};

const rolling: View = {
  id: 'rolling', term: '滾動波動率',
  how: ({ now }) => ['每一天往回看 60 個交易日，算每天上下跳得多厲害。', swatch(COLOR.own), ...(hasMarket(now.report.curve) ? ['你的股票在', swatch(COLOR.market), '大盤上面，就是比大盤顛簸。'] : ['你的股票，越高越顛簸。'])],
  draw(env) {
    const { curve, from } = env.now.report;
    // 前一年接得上才接：這段期間第一個交易日就有部位，中間才沒有少掉空手的日子
    const old = curve.days[0] === from && curve.own[0] !== null ? env.before?.report.curve : undefined;
    const own = rollingAcross(old?.own ?? [], curve.own);
    const market = rollingAcross(old?.market ?? [], curve.market);
    const known = own.flatMap((v, i) => (v === null ? [] : [{ v, i }]));
    if (!known.length && env.beforeMissing) return [waiting(env, env.beforeMissing.error)];
    if (!known.length) return [h('p', { class: 'ta-empty' }, '還不到 60 個交易日，算不出來。')];
    const top = known.reduce((a, b) => (b.v > a.v ? b : a));
    const low = known.reduce((a, b) => (b.v < a.v ? b : a));
    const last = known.at(-1)!;
    const text = (n: number) => share(n, 1);
    const row = (title: string, i: number) => [title, longDay(curve.days[i]!), text(own[i]!), market[i] === null ? '—' : text(market[i]!)];
    return [
      h('div', {}, lineChart({
        days: curve.days, width: env.width, height: env.tall(290), text, axis: (n) => share(n, Math.abs(n * 100 % 1) > 1e-6 ? 1 : 0), tips: env.tips,
        series: [{ name: '大盤', values: market, color: COLOR.market, label: true }, { name: '我', values: own, color: COLOR.own, width: 2.5, label: true }],
        summary: `滾動波動率：現在 ${text(last.v)}，最高 ${text(top.v)}`,
      })),
      table(['', '日期', '我', '大盤'], [row('最高', top.i), row('最低', low.i), row('最後一天', last.i)]),
    ];
  },
};

const concentration: View = {
  id: 'concentration', term: '持股集中度',
  how: ({ shape }) => [`越集中，一檔出事就越痛。${shape === 'phone' ? '上' : '左'}邊看這段期間變得更集中還是更分散，${shape === 'phone' ? '下' : '右'}邊是期末每一檔各佔多少。`],
  draw(env) {
    const { concentration: c, curve, to } = env.now.report;
    if (!c.daily.some((v) => v > 0)) return [h('p', { class: 'ta-empty' }, `這段期間沒有買進的部位${besides(env.now) && `（${besides(env.now)}）`}。`)];
    const max = c.holdings[0]?.weight ?? 1;
    const wide = env.width >= 720;
    return [h('div', { class: 'ta-two ta-even' },
      h('div', {}, h('h2', {}, '這段期間的變化'), lineChart({
        days: curve.days, width: wide ? Math.floor((env.width - 40) * 0.6) : env.width, height: env.tall(290), low: 0, high: 1, text: share, tips: env.tips,
        series: [{ name: '前三大', values: c.daily3.map((v) => (v > 0 ? v : null)), color: COLOR.market, label: true }, { name: '最大一檔', values: c.daily.map((v) => (v > 0 ? v : null)), color: COLOR.own, width: 2.5, label: true }],
        summary: c.holdings.length ? `最大一檔現在佔 ${share(max)}，前三大合計 ${share(c.daily3.at(-1) ?? 0)}` : besides(env.now) ? '期末沒有列得出來的持股' : '期末沒有持股',
      })),
      h('div', {}, h('h2', {}, '期末', to && h('small', {}, [`${longDay(to)} 收盤`, besides(env.now)].filter(Boolean).join('，'))),
        c.holdings.length ? h('div', { class: 'ta-bars ta-one-side' }, ...c.holdings.map((x) => h('div', { class: 'ta-bar-row' },
          h('span', { class: 'ta-bar-name' }, env.name(x.instrument), env.now.marks[x.instrument as keyof typeof env.now.marks] === 'long' && h('small', {}, '長期')),
          h('span', { class: 'ta-track' }, h('i', { class: 'ta-bar ta-bar-own', style: `left:0;width:${(x.weight / max * 100).toFixed(2)}%` })), h('span', {}, share(x.weight))))) : h('p', { class: 'ta-empty' }, besides(env.now) ? '期末沒有列得出來的持股。' : '期末沒有持股。')))];
  },
};
export const risk: Tab = { id: 'risk', title: '風險', facts, views: [drawdown, rolling, concentration] };
