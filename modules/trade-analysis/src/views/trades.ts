// 獲利 › 交易明細：一列一段（從第一次買到全部賣光）；點一列打開，看每一筆買賣、費用與股利，可以把估算的股利改成實收。
import type { EpisodeDetail } from '@istock/sdk';
import { filterTrades, longDay, pct, REASONS, shortDay, sortTrades, toneOf, tradeRows } from '../core.ts';
import type { TradeRow, TradeSort } from '../core.ts';
import { amount, choices, COLOR, focusKey, gain, h, link, swatch, table, term } from '../dom.ts';
import type { Env, Picked, View } from '../env.ts';
import type { TermName } from '../terms.ts';
import { busy, save, savingLine, settle } from './save.ts';
import { sheet, textScale } from '../shape.ts';
import { story } from './story.ts';
import { waiting } from './wait.ts';

const PAGE = 50;
const HEADS: readonly { id: TradeSort; text: string; term?: TermName }[] = [
  { id: 'name', text: '股票' }, { id: 'open', text: '進場' }, { id: 'close', text: '出場' }, { id: 'days', text: '持有' },
  { id: 'invested', text: '最多投入', term: '最多投入' }, { id: 'costs', text: '手續費與稅', term: '手續費與稅' }, { id: 'pnl', text: '損益' }, { id: 'rate', text: '報酬率', term: '報酬率' },
];

export const trades: View = {
  id: 'trades', term: '交易明細',
  how: ({ period, shape }) => [`一列是一段投資，從第一次買到全部賣光。點一列打開，看每一筆買賣、費用與股利${shape === 'phone' ? '' : '；點欄名換排序'}。`, period === 'all' ? '' : '跨年的一段算在賣光的那一年、寫整段的損益，所以加起來和上面的總損益不一樣。'],
  right: ({ picked, render }) => choices('哪些', [{ id: 'all', title: '全部' }, { id: 'win', title: '獲利' }, { id: 'loss', title: '虧損' }, { id: 'open', title: '持有中' }], picked.trades.filter, (id) => { picked.trades = { ...picked.trades, filter: id, count: PAGE }; render(); }),
  draw(env) {
    const pick = env.picked.trades;
    const rows = sortTrades(filterTrades(tradeRows(env.now), pick.filter), pick.sort as TradeSort, pick.ascending, env.name);
    if (!rows.length) return [h('p', { class: 'ta-empty' }, pick.filter === 'all' ? '這段期間沒有交易。' : '沒有符合的。')];
    const more = rows.length > pick.count ? link('more', `再看 ${Math.min(PAGE, rows.length - pick.count)} 段（共 ${rows.length} 段）`, () => { env.picked.trades = { ...pick, count: pick.count + PAGE }; env.render(); }) : undefined;
    if (env.shape === 'phone') {
      const select = h('select', { class: 'ta-period', 'aria-label': '排序', 'data-key': 'sort' }, ...HEADS.flatMap((c) => [false, true].map((up) => h('option', { value: `${c.id}|${up}`, selected: pick.sort === c.id && pick.ascending === up }, orderName(c, up)))));
      select.addEventListener('change', () => { const [sort, up] = select.value.split('|') as [TradeSort, string]; env.picked.trades = { ...pick, sort, ascending: up === 'true' }; env.render(); });
      return [h('div', { class: 'ta-order' }, h('span', {}, `${rows.length} 段`), select), h('div', { class: 'ta-deals' }, ...rows.slice(0, pick.count).map((r) => deal(env, r))), more];
    }
    const max = Math.max(...rows.map((r) => Math.abs(r.rate ?? 0)));
    const skip = tooMany(env);
    const head = h('tr', {}, ...HEADS.filter((c) => !skip.has(c.id)).map((c) => {
      const on = pick.sort === c.id;
      const b = link(`sort-${c.id}`, `${c.text}${on ? pick.ascending ? ' ↑' : ' ↓' : ''}`, () => { env.picked.trades = { ...pick, sort: c.id, ascending: on ? !pick.ascending : c.id === 'name' }; env.render(); }, { 'data-term': c.term });
      return h('th', { scope: 'col', 'aria-sort': on ? pick.ascending ? 'ascending' : 'descending' : undefined }, b);
    }));
    const body = h('tbody', {}, ...rows.slice(0, pick.count).flatMap((r) => (r.key === pick.open ? [line(env, r, max, skip), h('tr', { class: 'ta-detail' }, h('td', { colspan: HEADS.length - skip.size }, detail(env, r)))] : [line(env, r, max, skip)])));
    return [
      h('table', { class: 'ta-table ta-trades' }, h('thead', {}, head), body),
      more,
    ];
  },
};

const orderName = (c: (typeof HEADS)[number], up: boolean): string => (c.id === 'name' ? up ? '照股名' : '照股名（反過來）' : c.id === 'open' || c.id === 'close' ? `${c.text}${up ? '舊的在前' : '新的在前'}` : c.id === 'days' ? up ? '抱最短的在前' : '抱最久的在前' : `${c.text}${up ? '小的在前' : '大的在前'}`);
/** 換打開哪一段；再點同一段是收起來。 */
export function openTrade(env: Pick<Env, 'picked' | 'render'>, key: string | undefined): void {
  const { picked } = env;
  picked.trades = { ...picked.trades, open: key };
  picked.receiving = undefined;
  settle(picked);
  env.render();
}
const unknown = (r: TradeRow): HTMLElement => h('span', { class: 'ta-none' }, r.reason ? REASONS[r.reason] : '—');
const lasted = (r: TradeRow): string => (r.days === null ? '' : r.days === 0 ? '當天' : `${r.days} 天`);
const when = (r: TradeRow): string => `${r.open === null ? '' : longDay(r.open)}～${r.close === null ? '持有中' : r.open?.slice(0, 4) === r.close.slice(0, 4) ? shortDay(r.close) : longDay(r.close)}`;

/** 手機的一段：兩行，點了開整頁。 */
function deal(env: Env, r: TradeRow): Node {
  const { words } = env;
  const b = h('button', { type: 'button', class: 'ta-deal', 'data-key': `trade-${r.key}` },
    h('span', { class: 'ta-deal-name' }, env.name(r.instrument), ...r.tags.map((t) => h('small', {}, t))),
    r.pnl === null ? h('span', { class: 'ta-none' }, '還不知道') : gain(r.pnl, words.gain(r.pnl), words.masked()),
    h('small', {}, `${when(r)}　${lasted(r)}`), r.rate === null ? h('small', {}, unknown(r)) : h('span', { class: `ta-deal-rate ${toneOf(r.rate)}` }, pct(r.rate)));
  b.addEventListener('click', () => env.openTrade(r.key));
  return b;
}
/** 手機打開的那一段：整頁，上面是損益與報酬率，接著價格與買賣點、每一筆買賣、股利。 */
export function tradePage(env: Env, r: TradeRow, back: Node): Node[] {
  const { words } = env;
  const masked = words.masked();
  const { open } = r;
  const cell = (name: Node | string, v: Node | string) => h('div', {}, h('span', {}, name), h('b', {}, v));
  return [
    h('div', { class: 'ta-top' }, back, h('strong', { class: 'ta-top-name' }, env.name(r.instrument)), h('small', {}, ...r.tags.map((t) => `${t}　`), when(r))),
    h('section', { class: 'ta-hero' }, h('div', { class: 'ta-total' }, h('span', {}, '這一段的損益'), h('strong', {}, r.pnl === null ? h('span', { class: 'ta-none' }, '還不知道') : gain(r.pnl, words.gain(r.pnl), masked))),
      h('div', { class: 'ta-facts' }, cell(term('報酬率'), r.rate === null ? unknown(r) : h('span', { class: toneOf(r.rate) }, pct(r.rate))), cell('持有', lasted(r) || '—'),
        ...(r.invested === null ? [] : [cell(term('最多投入'), amount(words.money(r.invested), masked))]), ...(r.costs === null ? [] : [cell(term('手續費與稅'), amount(words.money(r.costs), masked))]))),
    // 先賣後買的沒有價格圖，和加減碼那張一樣
    ...(open === null || r.tags.includes('先賣後買') ? [] : [h('div', { class: 'ta-key' }, h('span', {}, swatch(COLOR.own, 'dot'), '買進'), h('span', {}, swatch(COLOR.dividend, 'dot'), '賣出')), story(env, { ...r, open })]),
    detail(env, r),
  ];
}

/** 視窗窄、字級調大時放不下八欄：先拿掉算得出來的「持有」，再拿掉打開看得到的「手續費與稅」。 */
function tooMany(env: Env): ReadonlySet<TradeSort> {
  // 寬的排法多一條報酬率的長條
  const room = env.width / textScale() - (env.shape === 'wide' ? 60 : 0);
  return new Set(room < 570 ? ['days', 'costs'] : room < 680 ? ['days'] : []);
}
function line(env: Env, r: TradeRow, max: number, skip: ReadonlySet<TradeSort>): Node {
  const { words, picked } = env;
  const masked = words.masked();
  const open = picked.trades.open === r.key;
  const toggle = () => env.openTrade(open ? undefined : r.key);
  const none = h('span', { class: 'ta-none' }, '—');
  const row = h('tr', { class: open ? 'ta-trade ta-open' : 'ta-trade' },
    h('td', {}, link(`trade-${r.key}`, env.name(r.instrument), () => {}, { 'aria-expanded': String(open) }), ...r.tags.map((t) => h('small', {}, t))),
    h('td', {}, r.open === null ? none.cloneNode(true) : longDay(r.open)),
    h('td', {}, r.close === null ? h('span', { class: 'ta-none' }, '持有中') : longDay(r.close)),
    !skip.has('days') && h('td', {}, r.days === null ? none.cloneNode(true) : r.days === 0 ? '當天' : `${r.days} 天`),
    h('td', {}, r.invested === null ? none.cloneNode(true) : amount(words.money(r.invested), masked)),
    !skip.has('costs') && h('td', {}, r.costs === null ? none.cloneNode(true) : amount(words.money(r.costs), masked)),
    h('td', {}, r.pnl === null ? h('span', { class: 'ta-none' }, '還不知道') : gain(r.pnl, words.gain(r.pnl), masked)),
    h('td', { class: 'ta-rate' }, ...(r.rate === null ? [h('span', { class: 'ta-none' }, r.reason ? REASONS[r.reason] : '—')] : [rateBar(r.rate, max), h('span', { class: toneOf(r.rate) }, pct(r.rate))])));
  row.addEventListener('click', (e) => { if (!(e.target instanceof Element && e.target.closest('[data-term]'))) toggle(); });
  return row;
}
const rateBar = (rate: number, max: number): Node => {
  const size = max > 0 ? Math.abs(rate) / max * 50 : 0;
  return h('span', { class: 'ta-track ta-mini', 'aria-hidden': 'true' }, h('i', { class: `ta-bar ta-bar-${toneOf(rate)}`, style: `left:${(rate >= 0 ? 50 : 50 - size).toFixed(2)}%;width:${size.toFixed(2)}%` }));
};

function detail(env: Env, r: TradeRow): Node {
  // 列表還是舊的那一份：id 在新的一份裡是別一段，不能問
  if (!env.fresh) return h('p', { class: 'ta-empty', role: 'status' }, '伺服器換了新的一份，拿到之後才看得到這一段的明細。');
  const got = env.store.get('episode', { id: r.id });
  if (got.value === undefined) return waiting(env, got.error);
  if (got.value === null) return h('p', { class: 'ta-empty' }, '找不到這一段。');
  const d: EpisodeDetail = got.value;
  const { words } = env;
  const phone = env.shape === 'phone';
  const masked = words.masked();
  const other = d.trades.some((t) => t.other !== 0);
  const cell = (text: string) => amount(text, masked);
  const tax = h('span', {}, '稅', h('em', {}, term('推算')));
  const rest = term('其他費用', '其他');
  const each = d.trades.map((t) => ({
    what: `${phone ? longDay(t.day).slice(2) : longDay(t.day)}　${t.side === 'buy' ? '買進' : '賣出'}`, quantity: cell(words.quantity(t.quantity)), price: cell(words.price(t.price)), fee: cell(words.money(t.fee)),
    tax: t.tax ? cell(words.money(t.tax)) : '', rest: t.other ? cell(words.money(t.other)) : '',
  }));
  // 手機放不下六欄：有「其他」的，一筆寫成一塊，價格在右上角
  const lots = phone && other
    ? sheet(env.shape, ['買賣', '股數', '手續費', tax, rest, '價格'], each.map((t) => [t.what, t.quantity, t.fee, t.tax || '—', t.rest || '—', h('span', {}, h('small', {}, '價格　'), t.price)]), '', true)
    : table(['買賣', '股數', '價格', '手續費', tax, ...(other ? [rest] : [])], each.map((t) => [t.what, t.quantity, t.price, t.fee, t.tax, ...(other ? [t.rest] : [])]), 'ta-tight');
  return h('div', { class: 'ta-two' },
    h('div', {},
      lots,
      d.changes.length ? table(['股數自己變的', '股數', '退還的錢'], d.changes.map((c) => [longDay(c.day), cell(words.quantity(c.quantity)), c.refund ? cell(words.money(c.refund)) : '']), '') : undefined,
      d.changes.length > 0 && h('p', { class: 'ta-unit' }, '分割、減資或配過股：上面照當時的股數與價格寫。')),
    h('div', {},
      d.dividends.length ? table(['現金股利', ''], d.dividends.map((x) => [`${longDay(x.day)} 除息${x.payDay ? `　${shortDay(x.payDay)} 發放` : ''}`, dividend(env, r, x)])) : h('p', { class: 'ta-empty' }, '這一段沒有領到股利。'),
      r.mfe !== null && r.mae !== null ? table(['這一段', ''], [[term('最多賺到（MFE）'), h('span', { class: toneOf(r.mfe) }, pct(r.mfe))], [term('最多賠到（MAE）'), h('span', { class: toneOf(r.mae) }, pct(r.mae))]]) : undefined));
}

/** 一筆股利：估算或實收；沒有遮住時可以改。 */
function dividend(env: Env, r: TradeRow, x: EpisodeDetail['dividends'][number]): Node {
  const { words, picked, render } = env;
  const key = `received|${r.account}|${r.instrument}|${x.day}`;
  const masked = words.masked();
  const text = h('span', {}, amount(words.money(x.amount), masked), h('em', {}, term(x.received ? '實收' : '估算')));
  if (masked) return text;
  const where = { account: r.account, instrument: r.instrument, day: x.day };
  if (picked.receiving?.key === key) {
    const stop = () => { picked.receiving = undefined; settle(picked); render(); };
    const wait = busy(picked);
    // 填到一半的字跟著 picked 走：整頁重畫（伺服器換了新的一份、按了存）也不會不見
    const input = h('input', { type: 'text', inputmode: 'decimal', class: 'ta-input', 'aria-label': `${longDay(x.day)} 除息的實收金額`, 'data-key': `input-${key}`, readonly: wait });
    input.value = picked.receiving.text;
    input.addEventListener('input', () => { if (picked.receiving) picked.receiving.text = input.value; });
    const submit = () => {
      if (busy(picked)) return;
      const n = amountOf(input.value);
      if (n === undefined) { picked.saving = { key, text: '請填 0 以上的數字', failed: true }; render(); return; }
      void save(env, key, { op: 'received', received: { ...where, amount: n } }).then((ok) => { if (ok && picked.receiving?.key === key) stop(); });
    };
    input.addEventListener('keydown', (e) => { if (e.isComposing) return; if (e.key === 'Enter') submit(); else if (e.key === 'Escape' && !wait) stop(); });
    return h('span', { class: 'ta-edit' }, input, ' 元　', link(`ok-${key}`, '存', submit, { disabled: wait }), link(`no-${key}`, '取消', stop, { disabled: wait }), savingLine(picked, key));
  }
  return h('span', { class: 'ta-edit' }, text,
    link(`edit-${key}`, x.received ? '改' : '改成實收金額', () => { picked.receiving = { key, text: String(Math.round(x.amount)) }; settle(picked); render(); focusKey(document, `input-${key}`); }, { disabled: busy(picked) }),
    x.received && link(`drop-${key}`, '回到估算', () => { void save(env, key, { op: 'removeReceived', received: where }); }, { disabled: busy(picked) }), savingLine(picked, key));
}
/** 填的金額：准許千分位逗號與全形數字；看不懂、負的是 undefined。 */
export function amountOf(text: string): number | undefined {
  const plain = text.normalize('NFKC').replaceAll(',', '').trim();
  return /^\d{1,12}(\.\d{1,2})?$/.test(plain) ? Number(plain) : undefined;
}
export const DEFAULT_TRADES: Picked['trades'] = { filter: 'all', sort: 'close', ascending: false, count: PAGE, open: undefined };
