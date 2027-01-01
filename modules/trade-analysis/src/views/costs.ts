// 成本：損益拆解、每月費用、週轉率。跟著上面選的 全部｜交易。
import type { AnalysisReport, Figure } from '@istock/sdk';
import { pct, plain, share, shown, toneOf } from '../core.ts';
import { amount, COLOR, gain, h, s, swatch, table, term, value } from '../dom.ts';
import type { Env, Fact, Tab, View } from '../env.ts';
import { sheet } from '../shape.ts';
import { breakdown } from '../figures.ts';
import { columns, note, plot, row } from '../plot.ts';
import { lastYear } from './profit.ts';

function facts({ now, before, words, period }: Env): Fact[] {
  const { costs: c } = now.report;
  const old = before?.report.costs;
  const masked = words.masked();
  const money = (f: Figure, note: string): { value: Node; note: string } => { const v = shown(f, words.money, note); return { value: value(v, masked && !v.missing ? 'ta-masked' : ''), note: v.note }; };
  const gross = shown(c.ofGross, share, '毛利裡拿去付費用的');
  const turn = shown(c.turnoverYear, (n) => `${n.toFixed(1)} 倍`, '一年換了幾輪股票');
  const even = shown(c.breakEven, (n) => share(n, 2), '至少漲這麼多才不賠');
  return [
    { term: '手續費與稅', value: h('b', {}, amount(words.money(c.total), masked)), note: old ? lastYear(period, old.total, words.money) : '' },
    { term: '成本佔毛利', value: value(gross), note: c.ofGross.value !== null ? gross.note : c.total ? '還沒扣費用就是賠的' : '沒有付過費用' },
    { term: '平均每段成本', ...money(c.perEpisode, old ? lastYear(period, old.perEpisode.value, words.money) : '') },
    { term: '週轉率', value: value(turn), note: turn.note }, { term: '損益兩平', value: value(even), note: even.note },
  ];
}

const parts: View = {
  id: 'parts', term: '損益拆解',
  how: () => ['從賺錢的那幾檔開始，扣掉賠錢的，再扣費用，最右邊就是上面的總損益。'],
  draw(env) {
    const { words } = env;
    const masked = words.masked();
    const { report: r } = env.now;
    if (!r.contributions.length) return [h('p', { class: 'ta-empty' }, '這段期間沒有交易。')];
    const b = breakdown(r);
    const bars = [
      { name: '獲利合計', from: 0, to: b.wins, color: COLOR.up }, { name: '虧損合計', from: b.wins, to: b.wins + b.losses, color: COLOR.down },
      { name: '手續費與稅', from: b.wins + b.losses, to: b.wins + b.losses + b.costs, color: COLOR.down }, { name: '總損益', from: 0, to: b.total, color: COLOR.own },
    ];
    const ends = bars.flatMap((x) => [x.from, x.to]);
    const [low, high] = [Math.min(0, ...ends), Math.max(0, ...ends)];
    const room = (high - low || 1) * 0.1;
    const p = plot({ width: env.width, height: env.tall(300), x: [0, 4], y: [low < 0 ? low - room : 0, high + room], axis: null, left: 0, right: 0, bottom: 28, summary: masked ? '損益拆解' : `損益拆解：獲利合計 ${words.gain(b.wins)}，虧損合計 ${words.gain(b.losses)}，手續費與稅 ${words.gain(b.costs)}，總損益 ${words.gain(b.total)}` });
    const half = Math.min(40, Math.floor(env.width / 4 * 0.34));
    bars.forEach((x, i) => {
      const [c, y1, y2] = [p.x(i + 0.5), p.y(x.from), p.y(x.to)];
      const size = x.to - x.from;
      if (i < 3) p.svg.append(s('line', { class: 'ta-axis', x1: c + half, x2: p.x(i + 1.5) - half, y1: y2, y2 }));
      p.svg.append(s('rect', { x: c - half, y: Math.min(y1, y2), width: half * 2, height: Math.max(2, Math.abs(y1 - y2)), rx: 4, style: `fill:${x.color}` }),
        note(c, Math.min(y1, y2) - 8, words.gain(size), 'middle', 'ta-strong'), note(c, p.bottom + 22, x.name, 'middle'));
    });
    const { costs: k, totals: t } = r;
    const cash = (n: number) => gain(n, words.gain(n), masked);
    // 上面照一檔一檔看，這裡照是什麼錢看：兩邊都加到總損益
    const lines: (Node | string)[][] = [
      [term('價差'), cash(k.priceGain)], [term('現金股利'), cash(t.dividends)], [term('手續費'), cash(-k.fee)], [term('證交稅'), cash(-k.tax)],
      ...(k.interest + k.borrowFee ? [[term('利息、借券費與融券手續費'), cash(-k.interest - k.borrowFee)]] : []), ...(k.unsplit ? [[term('分不出是手續費還是稅的'), cash(-k.unsplit)]] : []),
      ...(t.coarse.pnl ? [['沒算進曲線的（費用已經扣掉）', cash(t.coarse.pnl)]] : []), [h('b', {}, term('總損益')), h('b', {}, cash(t.pnl))],
    ];
    return [h('div', {}, p.svg), table(['是什麼錢', '金額'], lines, 'ta-narrow')];
  },
};

type Months = AnalysisReport['report']['months'];
/** 一年以內寫幾月；跨年的寫年份與月份。 */
const monthNames = (months: Months): string[] => { const one = new Set(months.map((m) => m.month.slice(0, 4))).size === 1; return months.map((m) => (one ? `${Number(m.month.slice(5))}月` : `${m.month.slice(2, 4)}/${Number(m.month.slice(5))}`)); };
const title = (month: string): Node => h('strong', {}, `${Number(month.slice(0, 4))} 年 ${Number(month.slice(5))} 月`);

const monthly: View = {
  id: 'fees', term: '每月費用',
  how: ({ now }) => ['一根是一個月付出去的錢：', swatch(COLOR.own, 'dot'), now.report.totals.rebates ? '手續費，已經扣掉折讓；' : '手續費；', swatch(COLOR.market, 'dot'), '證交稅，只有賣出才要付，打不了折。'],
  draw(env) {
    const { words, now, before, period } = env;
    const masked = words.masked();
    const { months, costs: k, totals: t } = now.report;
    if (!k.total) return [h('p', { class: 'ta-empty' }, '這段期間沒有付過費用。')];
    const names = monthNames(months);
    const other = months.some((m) => m.costs - m.fee - m.tax >= 0.5);
    const chart = columns({
      width: env.width, height: env.tall(270), axis: masked ? null : words.money, tips: env.tips, summary: masked ? '每月費用' : `每月費用：合計 ${words.money(k.total)} 元`,
      list: months.map((m, i) => {
        const rest = Math.max(0, m.costs - m.fee - m.tax);
        return {
          name: names[i]!, text: words.money(m.costs), parts: [{ value: m.tax, color: COLOR.market }, { value: m.fee, color: COLOR.own }, { value: rest, color: COLOR.dividend }],
          rows: [title(m.month), row('手續費', words.money(m.fee), COLOR.own), row('證交稅', words.money(m.tax), COLOR.market), ...(rest >= 0.5 ? [row('其他', words.money(rest), COLOR.dividend)] : [])],
        };
      }),
    });
    const old = before?.report;
    type R = AnalysisReport['report'];
    const cash = (n: number) => amount(words.money(n), masked);
    const line = (name: Node | string, of: (r: R) => number, sign = 1, strong = false): (Node | string)[] => {
      const n = of(now.report);
      const cells = [name, sign < 0 ? amount(words.gain(-n), masked) : cash(n), ...(old ? [sign < 0 ? amount(words.gain(-of(old)), masked) : cash(of(old))] : []), k.traded > 0 ? (sign < 0 ? pct(-n / k.traded, 3) : share(n / k.traded, 3)) : '—'];
      return strong ? cells.map((c) => h('b', {}, c)) : cells;
    };
    const estimated = () => h('em', {}, term('推算'));
    const rebates = t.rebates !== 0 || (old?.totals.rebates ?? 0) !== 0;
    const rows = [
      ...(rebates ? [line(term('折讓前的手續費'), (r) => r.costs.fee + r.totals.rebates), line(h('span', {}, term('折讓'), h('em', {}, '照你填的折扣')), (r) => r.totals.rebates, -1)] : [line(term('手續費'), (r) => r.costs.fee)]),
      line(h('span', {}, term('證交稅'), estimated()), (r) => r.costs.tax),
      ...(k.interest + k.borrowFee || (old && old.costs.interest + old.costs.borrowFee) ? [line(term('利息、借券費與融券手續費'), (r) => r.costs.interest + r.costs.borrowFee)] : []),
      ...(k.unsplit || old?.costs.unsplit ? [line(term('分不出是手續費還是稅的'), (r) => r.costs.unsplit)] : []),
      line('合計', (r) => r.costs.total, 1, true),
    ];
    return [h('div', {}, chart), other ? h('p', { class: 'ta-unit' }, swatch(COLOR.dividend, 'dot'), term('其他費用', '其他'), '：利息、借券費、融券手續費，和分不出是手續費還是稅的，都已經從總損益扣掉。') : undefined,
      table(['', period === 'all' ? '全部期間' : `${period} 年`, ...(old ? [`${Number(period) - 1} 年`] : []), term('佔成交金額')], rows)];
  },
};

const turnover: View = {
  id: 'turnover', term: '週轉率',
  how: () => ['1 倍＝那個月把手上的股票整個換過一輪。換得越勤費用越多，下面看賣最多的那幾檔有沒有比較賺。'],
  draw(env) {
    const { words, now } = env;
    const masked = words.masked();
    const { months, contributions, episodes } = now.report;
    if (!months.some((m) => m.turnover.value !== null)) return [h('p', { class: 'ta-empty' }, '這段期間沒有抱過夜的股票，算不出週轉率。')];
    const names = monthNames(months);
    // 一個月通常不到 1 倍：多寫一位，不然每一根都是 0.2
    const digits = months.some((m) => (m.turnover.value ?? 0) >= 10) ? 0 : 2;
    const chart = columns({
      width: env.width, height: env.tall(240), axis: (n) => plain(n, digits), tips: env.tips, summary: `每月的週轉率，最高 ${plain(months.reduce((n, m) => Math.max(n, m.turnover.value ?? 0), 0), 1)} 倍`,
      list: months.map((m, i) => { const v = shown(m.turnover, (n) => `${n.toFixed(2)} 倍`); return { name: names[i]!, text: m.turnover.value === null ? '—' : plain(m.turnover.value, digits), parts: [{ value: m.turnover.value ?? 0, color: COLOR.own }], rows: [title(m.month), row('週轉率', v.text)] }; }),
    });
    const top = contributions.filter((c) => c.sold > 0).sort((a, b) => b.sold - a.sold).slice(0, 5);
    const count = (id: string) => episodes.list.filter((e) => e.instrument === id).length + now.spans.filter((x) => x.instrument === id && x.close !== null && !x.dust).length;
    return [h('div', {}, chart), top.length ? sheet(env.shape, [`賣出金額最多的 ${top.length} 檔`, '賣光的段數', '賣出金額', term('手續費與稅'), '損益'], top.map((c) => [
      env.name(c.instrument), `${count(c.instrument)} 段`, amount(words.money(c.sold), masked), amount(words.money(c.costs), masked), h('span', { class: masked ? 'ta-masked' : toneOf(c.pnl) }, words.gain(c.pnl)),
    ])) : h('p', { class: 'ta-empty' }, '這段期間沒有賣出過。')];
  },
};
export const costs: Tab = { id: 'costs', title: '成本', facts, views: [parts, monthly, turnover] };
