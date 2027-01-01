// 獲利：累計報酬率、每月損益、各檔貢獻。交易明細在 trades.ts。
import type { AnalysisReport, Rgba } from '@istock/sdk';
import { against, besides, hasMarket, inkOn, monthAsk, moneyUnit, pct, share, shown, strength, toneOf, yearRows } from '../core.ts';
import { amount, choices, COLOR, gain, h, link, swatch, table, term, value } from '../dom.ts';
import type { Env, Fact, Tab, View } from '../env.ts';
import type { Answer } from '../store.ts';
import { lineChart } from '../chart.ts';
import { waiting } from './wait.ts';
import { trades } from './trades.ts';

export function facts({ now, before, words, period }: Env): Fact[] {
  const { returns: r, months, costs } = now.report;
  const plus = (x: AnalysisReport) => x.report.months.filter((m) => m.pnl > 0).length;
  const market = now.report.concentration.holdings.reduce((n, x) => n + x.value, 0);
  const excess = against(r.excess, now.report.curve, pct);
  const vol = shown(r.volatility, (n) => share(n, 1), before ? lastYear(period, before.report.returns.volatility.value, (n) => share(n, 1)) : '');
  return [
    { term: '超額報酬', value: value(excess, toneOf(r.excess.value)), note: excess.note || '和大盤同期相比' },
    { term: '年化波動率', value: value(vol), note: vol.note },
    { term: '獲利月份', value: h('b', {}, `${plus(now)} / ${months.length}`), note: before ? `${yearBefore(period)} ${plus(before)} / ${before.report.months.length}` : '' },
    { term: '持股市值', value: h('b', {}, amount(words.money(market), words.masked())), note: [`${now.report.concentration.holdings.length} 檔`, besides(now)].filter(Boolean).join('，') },
    { term: '手續費與稅', value: h('b', {}, amount(words.money(costs.total), words.masked())), note: before ? `${yearBefore(period)} ${words.money(before.report.costs.total)}` : '' },
  ];
}
/** 拿來比的是前一年的一整年；寫年份，選的不是今年時才不會看錯。 */
const yearBefore = (period: string): string => `${Number(period) - 1} 全年`;
export const lastYear = (period: string, n: number | null, text: (n: number) => string): string => (n === null ? '' : `${yearBefore(period)} ${text(n)}`);

const cumulative: View = {
  id: 'cumulative', term: '累計報酬率',
  how: ({ now }) => [swatch(COLOR.own), ...(hasMarket(now.report.curve) ? ['你買的股票　', swatch(COLOR.market), '大盤（含股利）。兩條都從 0% 開始，你的在上面就是贏過大盤。'] : ['你買的股票，從 0% 開始；這段期間還沒有大盤的資料。']), '只算股票，不含戶頭裡的現金。'],
  draw(env) {
    const { curve, returns: r } = env.now.report;
    if (curve.own.every((v) => v === null)) return [h('p', { class: 'ta-empty' }, '這段期間沒有買進的部位，算不出報酬率。')];
    const market = against(r.market, curve, pct);
    const at = new Map(curve.days.map((d, i) => [d, i]));
    const byDay = Map.groupBy(env.now.report.dividends, (d) => d.day);
    const dots = [...byDay].flatMap(([day, list]) => { const i = at.get(day); return i === undefined ? [] : [{ at: i, text: `${[...new Set(list.map((d) => env.name(d.instrument)))].join('、')} 除息` }]; });
    // 畫面夠寬時右邊放每月損益與各檔貢獻（草稿 P14 的第 1 張）
    const wide = env.width >= 1500;
    const chart = lineChart({
      days: curve.days, width: wide ? env.width - SIDE - 60 : env.width, height: env.tall(340), zero: true, text: pct, axis: (n) => pct(n, Math.abs(n * 100 % 1) > 1e-6 ? 1 : 0), tips: env.tips,
      series: [{ name: '大盤', values: curve.market, color: COLOR.market, label: true }, { name: '我', values: curve.own, color: COLOR.own, width: 2.5, label: true }],
      ...(dots.length ? { dots: { name: '除息', crowded: '除息的日子太多，選短一點的期間才標', at: dots } } : {}),
      summary: `累計報酬率：我 ${shown(r.total, pct).text}，大盤 ${market.missing ? market.note : market.text}`,
    });
    return [wide ? h('div', { class: 'ta-wide' }, h('div', {}, chart), side(env)) : h('div', {}, chart)];
  },
};

/** 右邊那一欄多寬，和 style.css 的 .ta-wide 一樣。 */
const SIDE = 560;
function side(env: Env): Node {
  const months = env.now.report.months.slice(-12);
  const rate = mode(env) === 'rate';
  const of = (m: (typeof months)[number]) => (rate ? m.rate.value : m.pnl);
  const max = Math.max(...months.map((m) => Math.abs(of(m) ?? 0)));
  const unit = moneyUnit(env.words, max);
  const { contributions: list } = env.now.report;
  const some = pickEnds(list, 5, 4);
  return h('div', {},
    h('h2', {}, term('每月損益'), h('small', {}, `${rate ? '單位：%' : `單位：${unit.name}`}${env.now.report.months.length > 12 ? '，最近 12 個月' : ''}`)),
    h('div', { class: 'ta-mini-months' }, ...months.map((m) => h('div', { class: 'ta-month', style: heat(env, of(m) ?? 0, max) }, h('i', {}, `${Number(m.month.slice(5))}月`), of(m) === null ? '—' : rate ? pct(of(m)!).replace('%', '') : unit.text(of(m)!)))),
    h('h2', {}, term('各檔貢獻'), h('small', {}, some.length < list.length ? '前 5 名與最後 4 名' : `${list.length} 檔`)), bars(env, some));
}

/** 一格的底色與字：幅度越大越濃，字挑看得清楚的那一個。 */
export function heat({ tones }: Pick<Env, 'tones'>, n: number, max: number): string {
  if (!(max > 0) || Math.abs(n) < max * 0.008) return '';
  const tone: Rgba = n > 0 ? tones.up : tones.down;
  const percent = strength(Math.abs(n) / max);
  const ink = inkOn(tone, tones.back, percent, tones.inks).index === 0 ? 'var(--text-strong)' : 'var(--bg)';
  return `background:color-mix(in srgb, var(--${n > 0 ? 'up' : 'down'}) ${percent}%, var(--panel));color:${ink}`;
}

const mode = (env: Env): 'money' | 'rate' => (env.words.masked() ? 'rate' : env.picked.monthly);
/** 手機一次放幾年。 */
const YEARS = 4;
const monthly: View = {
  id: 'monthly', term: '每月損益',
  how: () => ['一格是一個月，顏色越深幅度越大。點一格，下面就寫那個月是哪幾檔造成的。'],
  right: (env) => choices('單位', [{ id: 'money', title: '金額', disabled: env.words.masked() }, { id: 'rate', title: '報酬率' }], mode(env), (id) => { env.picked.monthly = id; env.render(); }),
  draw(env) {
    const whole = env.store.get('report', { selection: env.picked.selection });
    if (!whole.value) return [waiting(env, whole.error)];
    const rows = yearRows(whole.value.report.months);
    if (!rows.length) return [h('p', { class: 'ta-empty' }, '還沒有任何一個月有部位。')];
    const rate = mode(env) === 'rate';
    const sizes = rows.flatMap((r) => r.months.flatMap((m) => (m ? [Math.abs((rate ? m.rate : m.pnl) ?? 0)] : [])));
    // 一兩個特別大的月份不要讓其他的都看不出深淺
    const max = [...sizes].sort((a, b) => a - b)[Math.floor(sizes.length * 0.95)] || Math.max(...sizes);
    // 單位看真正最大的那一個月，字才放得下
    const unit = moneyUnit(env.words, Math.max(...sizes));
    const months = rows.flatMap((r) => r.months.flatMap((m) => (m ? [m.month] : []))).sort();
    const latest = months.findLast((m) => env.period === 'all' || m.startsWith(env.period)) ?? months.at(-1)!;
    const month = env.picked.month !== undefined && months.includes(env.picked.month) ? env.picked.month : latest;
    const text = (n: number | null) => (n === null ? '—' : rate ? pct(n).replace('%', '') : unit.text(n));
    const cellOf = (year: string, m: (typeof rows)[number]['months'][number], i: number): HTMLElement => {
      if (!m) return h('span', { class: 'ta-month-none' });
      const n = rate ? m.rate : m.pnl;
      const b = h('button', { type: 'button', class: 'ta-month', style: heat(env, n ?? 0, max), 'data-key': `month-${m.month}`, 'aria-pressed': String(m.month === month), 'aria-label': `${year} 年 ${i + 1} 月 ${text(n)}${n === null ? '' : rate ? '%' : env.words.masked() ? '' : ` ${unit.name}`}` }, text(n));
      b.addEventListener('click', () => { env.picked.month = m.month; env.render(); });
      return b;
    };
    const wholeYear = (r: (typeof rows)[number]) => h('b', { class: `ta-year-total ${toneOf(rate ? r.rate : r.pnl)}` }, rate ? (r.rate === null ? '—' : pct(r.rate)) : unit.text(r.pnl));
    const below = [h('p', { class: 'ta-unit' }, rate ? '單位：%' : `單位：${unit.name}`), oneMonth(env, month, whole)];
    if (env.shape === 'phone') {
      // 手機：月份直排、年份橫排，一次四年
      const back = Math.min(env.picked.yearsBack, Math.floor((rows.length - 1) / YEARS));
      const some = rows.slice(back * YEARS, (back + 1) * YEARS).reverse();
      const turn = (key: string, name: string, to: number) => link(key, name, () => { env.picked.yearsBack = to; env.render(); });
      return [
        h('div', { class: 'ta-months ta-months-tall', style: `--years:${some.length}` }, h('i', {}), ...some.map((r) => h('i', {}, r.year)),
          ...Array.from({ length: 12 }, (_, m) => [h('i', { class: 'ta-year' }, `${m + 1}月`), ...some.map((r) => cellOf(r.year, r.months[m]!, m))]).flat(), h('i', { class: 'ta-year' }, '全年'), ...some.map(wholeYear)),
        rows.length > YEARS ? h('div', { class: 'ta-turn' }, (back + 1) * YEARS < rows.length && turn('years-back', '‹ 更早的年份', back + 1), back > 0 && turn('years-next', '比較近的年份 ›', back - 1)) : undefined,
        ...below,
      ];
    }
    const grid = h('div', { class: 'ta-months' }, h('i', {}), ...Array.from({ length: 12 }, (_, m) => h('i', {}, `${m + 1}月`)), h('i', { class: 'ta-year-head' }, '全年'),
      ...rows.flatMap((r) => [
        h('i', { class: 'ta-year' }, r.year),
        ...r.months.map((m, i) => cellOf(r.year, m, i)),
        wholeYear(r),
      ]));
    return [grid, ...below];
  },
};

/** 點了的那一個月：三個組成、和大盤比、哪幾檔造成的。 */
function oneMonth(env: Env, month: string, whole: Answer<'report'>): Node {
  const title = `${Number(month.slice(0, 4))} 年 ${Number(month.slice(5))} 月`;
  // 格子還是舊的那一份時先不問：下面的數字要和格子是同一份
  const got: Answer<'report'> = whole.fresh ? env.store.get('report', monthAsk(month, env.picked.selection)) : { fresh: false, ...(whole.error ? { error: whole.error } : {}) };
  if (!got.value) return h('div', { class: 'ta-two' }, h('div', {}, h('h2', {}, title), waiting(env, got.error)));
  const { totals: t, returns: r, contributions } = got.value.report;
  const late = r.market.value === null && r.market.why === 'noIndex' && against(r.market, got.value.report.curve, pct).note;
  const masked = env.words.masked();
  const cash = (n: number) => gain(n, env.words.gain(n), masked);
  const list = contributions.filter((c) => Math.abs(c.pnl) >= 0.5);
  const some = pickEnds(list, 5, 5);
  return h('div', { class: 'ta-two' },
    h('div', {},
      h('h2', {}, title, ' ', cash(t.pnl)),
      table(['', '金額'], [[term('已實現'), cash(t.realized)], [term('未實現變動'), cash(t.unrealized)], [term('現金股利'), cash(t.dividends)], ...(t.refunds ? [[term('退還股款'), cash(t.refunds)]] : []), ...(t.coarse.pnl ? [['沒算進曲線的', cash(t.coarse.pnl)]] : [])]),
      // 「只有交易」「只有長期持有」只是一部分的股票，和 App 對不起來：不寫
      env.picked.selection === 'all' && h('p', { class: 'ta-unit' }, term('券商的已實現'), ' ', cash(t.brokerRealized), '，和券商 App 對帳用'),
      table(['', '報酬率'], [['我', figure(r.total)], ['大盤', h('span', {}, figure(r.market), late && h('small', {}, late))]])),
    h('div', {}, h('h2', {}, '是哪幾檔造成的', h('small', {}, some.length < list.length ? '賺最多的 5 檔與賠最多的 5 檔' : `${list.length} 檔`)), bars(env, some)));
}
const figure = (f: AnalysisReport['report']['returns']['total']): Node => { const x = shown(f, pct); return h('span', { class: x.missing ? 'ta-none' : toneOf(f.value) }, x.text); };

/** 從大排到小的清單，只留前幾名與最後幾名。 */
export const pickEnds = <T>(list: readonly T[], first: number, last: number): T[] => (list.length <= first + last ? [...list] : [...list.slice(0, first), ...list.slice(-last)]);

/** 一檔一列：左右兩邊的長條，中線是 0。遮住時長條還在（看得出比例），數字是圓點。 */
export function bars(env: Env, list: readonly { instrument: string; pnl: number }[]): Node {
  const max = Math.max(...list.map((c) => Math.abs(c.pnl)), 0);
  const [down, up] = [Math.max(0, ...list.map((c) => -c.pnl)), Math.max(0, ...list.map((c) => c.pnl))];
  // 只有賺（或只有賠）時中線靠邊，不留一半空白
  const zero = max === 0 ? 0 : down / (down + up) * 100;
  if (!list.length) return h('p', { class: 'ta-empty' }, '沒有。');
  return h('div', { class: 'ta-bars', style: `--zero:${zero}%` }, ...list.map((c) => {
    const size = max === 0 ? 0 : Math.abs(c.pnl) / (down + up) * 100;
    return h('div', { class: 'ta-bar-row' },
      h('span', { class: 'ta-bar-name' }, env.name(c.instrument), env.now.marks[c.instrument as keyof typeof env.now.marks] === 'long' && h('small', {}, '長期')),
      h('span', { class: 'ta-track' }, h('i', { class: `ta-bar ta-bar-${toneOf(c.pnl)}`, style: `left:${(c.pnl >= 0 ? zero : zero - size).toFixed(2)}%;width:${size.toFixed(2)}%` })),
      gain(c.pnl, env.words.gain(c.pnl), env.words.masked()));
  }));
}

const contributions: View = {
  id: 'contributions', term: '各檔貢獻',
  how: () => ['每一檔這段期間一共賺或賠多少，含股利、扣掉費用。中線往右是賺，往左是賠；全部加起來就是上面的總損益。'],
  draw(env) {
    const list = env.now.report.contributions;
    const all = env.picked.allContributions;
    const some = all ? list : pickEnds(list, 10, 10);
    return [bars(env, some), list.length > 20 ? link('all-contributions', all ? '只看前 10 名與最後 10 名' : `看全部 ${list.length} 檔`, () => { env.picked.allContributions = !all; env.render(); }) : undefined];
  },
};

export const profit: Tab = { id: 'profit', title: '獲利', facts, views: [cumulative, monthly, contributions, trades] };
