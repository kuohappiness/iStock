// 切到「長期持有」整頁換掉：XIRR 和同期投入大盤比、價格與平均成本、每一檔、標記。數字從第一次買進算起，不看上面選的期間（總損益那一塊照期間）。
import type { AnalysisReport, InstrumentId } from '@istock/sdk';
import { against, besides, dividendWord, longDay, longTotal, pct, shown, toneOf, unlisted } from '../core.ts';
import { amount, COLOR, gain, h, link, swatch, table, term, value } from '../dom.ts';
import { lineChart } from '../chart.ts';
import type { Env, Fact } from '../env.ts';
import { sheet } from '../shape.ts';
import { busy, save, savingLine } from './save.ts';
import { waiting } from './wait.ts';

type Rows = AnalysisReport['report']['longTerm'];
const sum = (rows: Rows, of: (r: Rows[number]) => number): number => rows.reduce((n, r) => n + of(r), 0);
export const heldOf = (a: AnalysisReport): Rows => a.report.longTerm.filter((r) => r.quantity > 0);

/** 右上三個。whole 是全部期間、只看長期持有的那一份。 */
export function longMetrics(env: Env, whole: AnalysisReport | undefined): Fact[] {
  const none = () => h('b', { class: 'ta-none' }, '…');
  const x = whole && shown(whole.report.returns.xirr, pct);
  const m = whole && against(whole.report.returns.marketXirr, whole.report.curve, pct);
  const float = whole && sum(heldOf(whole), (r) => r.value - r.cost);
  return [
    { term: 'XIRR', value: x ? value(x, toneOf(whole!.report.returns.xirr.value)) : none(), note: x?.note },
    { term: '同期投入大盤', value: m ? value(m) : none(), note: m?.note },
    { term: '未實現損益', value: float === undefined ? none() : !heldOf(whole!).length && besides(whole!) ? h('b', { class: 'ta-none' }, '—') : h('b', {}, gain(float, env.words.gain(float), env.words.masked())), note: whole && besides(whole) },
  ];
}
function facts(env: Env, whole: AnalysisReport): Fact[] {
  const rows = heldOf(whole);
  const masked = env.words.masked();
  const [cost, market, dividends] = [sum(rows, (r) => r.cost), sum(rows, (r) => r.value), sum(rows, (r) => r.dividends)];
  const known = rows.filter((r) => r.yieldOnCost.value !== null);
  const paid = sum(known, (r) => r.yieldOnCost.value! * r.cost);
  const money = (n: number) => h('b', {}, amount(env.words.money(n), masked));
  const none = () => h('b', { class: 'ta-none' }, '—');
  const total = longTotal(rows);
  const all = shown(total, pct);
  return [
    { term: '投入成本', value: money(cost), note: [`${rows.length} 檔`, besides(whole)].filter(Boolean).join('，') },
    { term: '持股市值', value: money(market), note: cost > 0 ? `比成本 ${pct(market / cost - 1)}` : '' },
    { term: '累計現金股利', value: money(dividends), note: dividendWord(whole) === '實收' ? '實收' : '估算，稅費前' },
    { term: '含息總報酬', value: value(all, toneOf(total.value)), note: all.note },
    { term: '成本殖利率', value: known.length && cost > 0 ? h('b', {}, pct(paid / sum(known, (r) => r.cost)).replace('+', '')) : none(), note: known.length < rows.length ? `${rows.length - known.length} 檔的股利拿不到` : '照現在的股數算' },
  ];
}

export function drawLong(env: Env, whole: AnalysisReport, factsRow: (facts: Fact[]) => Node, how: (parts: (Node | string)[]) => Node): (Node | undefined)[] {
  const rows = heldOf(whole);
  const others = gone(env, whole, rows);
  if (!rows.length) return [h('p', { class: 'ta-empty' }, others ? '標成長期持有的，現在都沒有列得出來的持股。' : '還沒有標成長期持有的股票。標了之後，這裡看它們的成本、股利和同期投入大盤比；勝率與習慣就不會算到它們。'), others, marks(env)];
  const id = env.picked.long !== undefined && rows.some((r) => r.instrument === env.picked.long) ? env.picked.long : rows[0]!.instrument as InstrumentId;
  const masked = env.words.masked();
  const cell = (text: string) => amount(text, masked);
  const bare = unlisted(whole);
  return [
    factsRow(facts(env, whole)),
    h('h2', {}, env.name(id)),
    how([swatch(COLOR.own, 'dot'), '每次買進　', swatch(COLOR.own), '平均成本　', swatch(COLOR.text), '收盤價，在平均成本上面就是賺　', swatch(COLOR.dividend, 'dot'), '除息。以前的價格與成本都換成現在的一股。']),
    priceOf(env, whole, id),
    sheet(env.shape, ['持股', '股數', '市值', term('未實現損益'), term('累計現金股利', '累計股利'), term('含息總報酬'), term('平均成本'), '下次除息', ''], rows.map((r) => {
      const rate = shown(r.rate, pct);
      return [
        link(`long-${r.instrument}`, env.name(r.instrument), () => { env.picked.long = r.instrument as InstrumentId; env.render(); }, { 'aria-pressed': String(r.instrument === id) }),
        h('span', {}, cell(env.words.quantity(r.quantity)), bare.has(r.instrument) && h('em', {}, '另有明細對不上的')), cell(env.words.money(r.value)), gain(r.value - r.cost, env.words.gain(r.value - r.cost), masked), cell(env.words.money(r.dividends)),
        h('span', { class: rate.missing ? 'ta-none' : toneOf(r.rate.value) }, rate.text), r.averageCost.value === null ? '—' : cell(env.words.price(r.averageCost.value)),
        r.next ? h('span', {}, longDay(r.next.day), r.next.cash === null ? h('em', {}, '金額未公告') : h('em', {}, `每股 ${r.next.cash.toFixed(2)} `, term('預計'))) : h('span', { class: 'ta-none' }, '尚未公告'),
        unmark(env, r.instrument),
      ];
    }), 'ta-long', true),
    others,
    marks(env),
  ];
}

function priceOf(env: Env, whole: AnalysisReport, instrument: InstrumentId): Node {
  const got = env.store.get('priceChart', { instrument });
  if (got.value === undefined) return waiting(env, got.error);
  if (got.value === null) return h('p', { class: 'ta-empty' }, '這一檔沒有收盤價，畫不出來。');
  const c = got.value;
  const masked = env.words.masked();
  const at = new Map(c.days.map((d, i) => [d, i]));
  const days = [...new Set(whole.report.dividends.filter((d) => d.instrument === instrument).map((d) => d.day))];
  const price = (n: number) => env.words.price(n);
  // 遮住時：價格的刻度、均價與成交價都不寫（AC-T-13），線的形狀照樣看得到
  return h('div', {}, lineChart({
    days: c.days, width: env.width, height: env.tall(300), text: price, axis: masked ? null : price, tips: env.tips,
    series: [{ name: '收盤', values: c.price, color: COLOR.text, width: 1.6, label: true }, { name: '均價', values: c.averageCost, color: COLOR.own, width: 2.5, label: true }],
    between: [c.price, c.averageCost],
    points: c.trades.flatMap((t) => { const i = at.get(t.day); return i === undefined ? [] : [{ at: i, value: t.price, hollow: t.side === 'sell' }]; }),
    ...(days.length ? { dots: { name: '除息', at: days.flatMap((d) => { const i = at.get(d); return i === undefined ? [] : [{ at: i, text: '除息' }]; }) } } : {}),
    summary: masked ? `${env.name(instrument)} 的價格與平均成本` : `${env.name(instrument)}：收盤 ${price(c.price.at(-1)!)}`,
  }));
}

const unmark = (env: Env, id: string): Node => h('span', { class: 'ta-edit' }, link(`trade-mark-${id}`, '改算交易', () => { void mark(env, id, 'trade'); }, { disabled: busy(env.picked) }), savingLine(env.picked, `mark|${id}`));
/** 標過、但上面的表列不出來的（賣光了、排不出每天的部位）：還是不算進勝率，所以要看得到、改得回來。 */
function gone(env: Env, whole: AnalysisReport, rows: Rows): Node | undefined {
  const known = new Set(whole.report.longTerm.map((r) => r.instrument));
  const bare = unlisted(whole);
  const list = Object.entries(whole.marks).filter(([id, m]) => m === 'long' && !rows.some((r) => r.instrument === id)).map(([id]) => id);
  if (!list.length) return undefined;
  return h('section', { class: 'ta-marks' }, h('h2', {}, '也標成長期持有'), h('ul', {}, ...list.map((id) => h('li', {}, h('span', {}, env.name(id)), h('small', {}, bare.has(id) ? '還抱著，買進的明細還對不上' : known.has(id) ? '已經賣光' : '還排不出每天的部位'), unmark(env, id)))));
}

/** 建議標成長期持有的，與現在抱著、還算交易的。按了才算，以前的勝率會跟著變，先寫明。 */
function marks(env: Env): Node | undefined {
  const all = env.store.get('report', { selection: 'all' });
  if (!all.value) return all.error ? waiting(env, all.error) : undefined;
  const isLong = (id: string) => all.value!.marks[id as InstrumentId] === 'long';
  const suggested = all.value.checks.suggestLong.filter((id) => !isLong(id));
  const others = all.value.report.concentration.holdings.map((x) => x.instrument).filter((id) => !isLong(id) && !suggested.includes(id));
  if (!suggested.length && !others.length) return undefined;
  const row = (id: string, why: string) => h('li', {}, h('span', {}, env.name(id)), h('small', {}, why), h('span', { class: 'ta-edit' }, link(`long-mark-${id}`, '標成長期持有', () => { void mark(env, id, 'long'); }, { disabled: busy(env.picked) }), savingLine(env.picked, `mark|${id}`)));
  return h('section', { class: 'ta-marks' }, h('h2', {}, '還算「交易」的持股'),
    h('p', { class: 'ta-unit' }, '標成長期持有之後，這一檔全部的歷史都移過來，以前的勝率、習慣與成本也會跟著變；隨時可以改回來。'),
    h('ul', {}, ...suggested.map((id) => row(id, '抱超過一年、沒賣過，建議標')), ...others.map((id) => row(id, ''))));
}
const mark = (env: Env, instrument: string, to: 'long' | 'trade') => save(env, `mark|${instrument}`, { op: 'mark', instrument: instrument as InstrumentId, mark: to });
