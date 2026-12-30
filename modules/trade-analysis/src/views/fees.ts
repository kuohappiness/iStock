// 手續費折扣（3.8）：每個帳戶填幾折、最低手續費、從哪天起；改過折扣的，以前的照以前的算。存在伺服器，整份換掉。
import type { AnalysisReport, AnalysisState, FeePlan } from '@istock/sdk';
import { longDay } from '../core.ts';
import { choices, focusKey, h, link, term } from '../dom.ts';
import type { Env, Picked } from '../env.ts';
import { discountOf, discountText } from '../figures.ts';
import { amountOf } from './trades.ts';
import { busy, save, savingLine, settle } from './save.ts';

type Basis = FeePlan['basis'];
const BASIS: readonly { id: Basis; title: string }[] = [{ id: 'auto', title: '自動判斷' }, { id: 'list', title: '還沒打折' }, { id: 'net', title: '已經打過折' }];
/** 正在填的那一份：from 是原本的開始日（新加的是 undefined），填到一半的字留在這裡，整頁重畫也不會不見。 */
export interface FeeForm { account: string; old: string | undefined; discount: string; minFee: string; from: string; basis: Basis }

type Ctx = Pick<Env, 'picked' | 'command' | 'render' | 'shape'> & { state: AnalysisState; /** 自動判斷的結果；報表還沒拿到時沒有。 */ plans: AnalysisReport['checks']['plans'] | undefined };

const leave = ({ picked, render }: Ctx): void => { picked.fees = undefined; settle(picked); render(); focusKey(document, 'fees'); };

export function drawFees(c: Ctx): Node[] {
  const { state, picked, render } = c;
  const seen = new Map<string, number>();
  const many = (broker: string) => state.accounts.filter((a) => a.broker === broker).length > 1;
  return [
    h('div', { class: 'ta-back' }, link('fees-back', '← 回到交易分析', () => leave(c))),
    h('section', { class: 'ta-fees' },
      h('h2', {}, term('手續費折扣')),
      h('p', { class: 'ta-unit' }, '每家券商填一份，這一頁就照折扣算，折讓一律算在成交當天。沒填的照券商的數字。庫存面板不受影響。'),
      ...state.accounts.map((a) => {
        const n = (seen.get(a.broker) ?? 0) + 1;
        seen.set(a.broker, n);
        return account(c, a.accountRef, many(a.broker) ? `${a.broker}（第 ${n} 個帳戶）` : a.broker);
      }),
      ...(state.accounts.length ? [] : [h('p', { class: 'ta-empty' }, '還沒有算進任何一個帳戶。')])),
  ];
}

const sorted = (plans: readonly FeePlan[], account: string): FeePlan[] => plans.filter((p) => p.account === account).sort((a, b) => (a.from < b.from ? 1 : -1));

function account(c: Ctx, id: string, name: string): Node {
  const { state, picked, render } = c;
  const plans = sorted(state.feePlans, id);
  const form = picked.fees?.form?.account === id ? picked.fees.form : undefined;
  const key = `fees|${id}`;
  // 填到一半時別的先按不動，才不會被換掉
  const wait = busy(picked) || picked.fees?.form !== undefined;
  const edit = (p: FeePlan | undefined) => {
    settle(picked);
    picked.fees = { form: p ? { account: id, old: p.from, discount: String(Number((p.discount * 10).toPrecision(6))), minFee: String(p.minFee), from: p.from, basis: p.basis }
      // 第一份從最早的一筆算起，之後加的從資料的最後一天起，使用者再改
      : { account: id, old: undefined, discount: '', minFee: '20', from: (plans.length ? state.through : state.since) ?? '', basis: 'auto' } };
    render();
    focusKey(document, `discount-${id}`);
  };
  const store = (next: readonly Omit<FeePlan, 'account'>[]) => save(c, key, { op: 'feePlans', account: id, plans: next.map(({ discount, minFee, from, basis }) => ({ discount, minFee, from, basis })) });
  const result = (p: FeePlan): Node | undefined => {
    if (p.basis !== 'auto') return h('small', {}, p.basis === 'list' ? '券商給的還沒打折，會扣掉折讓' : '券商給的已經打過折，不再扣');
    if (!c.plans) return undefined;
    // 剛改過、還沒重算完：手上的是照以前的折扣判斷的
    const found = c.plans.find((x) => x.account === id && x.from === p.from && x.discount === p.discount && x.minFee === p.minFee && x.basis === p.basis)?.resolved;
    if (!found) return h('small', {}, '自動判斷：重算好才知道');
    return found === 'unknown' ? h('small', { class: 'ta-warn' }, '看不出券商給的打過折了沒，先不套；請按修改，自己選一種') : h('small', {}, `自動判斷：${found === 'list' ? '還沒打折，會扣掉折讓' : '已經打過折，不再扣'}`);
  };
  return h('div', { class: 'ta-account' }, h('h3', {}, name),
    plans.length ? h('ul', {}, ...plans.map((p, i) => h('li', { 'data-plan': p.from }, h('span', {}, `${longDay(p.from)} 起`, i > 0 && h('small', {}, '以前的')), h('span', {}, `${discountText(p.discount)}，最低 ${p.minFee} 元`), h('span', {}, result(p)),
      h('span', { class: 'ta-edit' }, link(`edit-${id}-${p.from}`, '修改', () => edit(p), { disabled: wait }), link(`drop-${id}-${p.from}`, '拿掉', () => { picked.fees = {}; void store(plans.filter((x) => x !== p)).then((ok) => { if (ok) focusKey(document, `add-${id}`); }); }, { disabled: wait })))))
      : !form && h('p', { class: 'ta-unit' }, '沒填，照券商的數字算。'),
    form ? fields(c, form, plans, store, key) : h('p', { class: 'ta-edit' }, link(`add-${id}`, plans.length ? '再加一段折扣' : '填折扣', () => edit(undefined), { disabled: wait }), savingLine(picked, key)));
}

function fields(c: Ctx, form: FeeForm, plans: readonly FeePlan[], store: (next: readonly Omit<FeePlan, 'account'>[]) => Promise<boolean>, key: string): Node {
  const { picked, render } = c;
  const wait = busy(picked);
  const id = form.account;
  const close = () => { picked.fees = {}; settle(picked); render(); focusKey(document, `add-${id}`); };
  const say = (text: string) => { picked.saving = { key, text, failed: true }; render(); };
  const submit = () => {
    if (busy(picked)) return;
    const discount = discountOf(form.discount);
    const minFee = amountOf(form.minFee);
    if (discount === undefined) { say('打幾折看不懂：6 折填 6，65 折填 6.5，沒打折填 10'); return; }
    if (minFee === undefined) { say('最低手續費請填 0 以上的數字'); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(form.from)) { say('請填從哪天起算'); return; }
    // 年份打到一半（0002 年）、多打一位的，不要存進去
    if (form.from < '1990-01-01' || Number(form.from.slice(0, 4)) > Number((c.state.through ?? form.from).slice(0, 4)) + 1) { say('從哪天起算的年份不對'); return; }
    const others = plans.filter((p) => p.from !== form.old);
    if (others.some((p) => p.from === form.from)) { say(`${longDay(form.from)} 起已經有一份了`); return; }
    void store([...others, { discount, minFee, from: form.from as FeePlan['from'], basis: form.basis }].sort((a, b) => (a.from < b.from ? -1 : 1))).then((ok) => { if (!ok || picked.fees?.form !== form) return; if (c.shape === 'phone') leave(c); else close(); });
  };
  const input = (name: 'discount' | 'minFee' | 'from', label: string, type = 'text'): HTMLInputElement => {
    const e = h('input', { type, inputmode: type === 'text' ? 'decimal' : undefined, class: 'ta-input', id: `ta-${name}`, 'aria-label': label, 'data-key': `${name}-${id}`, readonly: wait });
    e.value = form[name];
    e.addEventListener('input', () => { form[name] = e.value; if (name === 'discount') example.textContent = exampleOf(e.value); });
    e.addEventListener('keydown', (x) => { if (x.isComposing) return; if (x.key === 'Enter') submit(); else if (x.key === 'Escape' && !wait) close(); });
    return e;
  };
  const example = h('small', {}, exampleOf(form.discount));
  const line = (label: Node | string, ...more: (Node | string)[]) => h('div', { class: 'ta-field' }, h('span', {}, label), h('div', {}, ...more));
  return h('div', { class: 'ta-form' },
    line('手續費打幾折', input('discount', '手續費打幾折'), ' 折', example), line('最低手續費', input('minFee', '最低手續費'), ' 元', h('small', {}, '一筆最少收多少')),
    line('從哪天起算', input('from', '從哪天起算', 'date'), h('small', {}, '以前的交易照以前的折扣算')),
    line('券商給的手續費', choices('券商給的手續費', BASIS.map((b) => ({ ...b, disabled: wait })), form.basis, (b) => { form.basis = b; render(); }), h('small', {}, '自動判斷會拿你的買進比對；折扣已經直接扣在手續費裡的，不會再扣一次')),
    h('p', { class: 'ta-edit' }, link(`ok-${id}`, '存', submit, { disabled: wait }), link(`no-${id}`, '取消', close, { disabled: wait }), savingLine(picked, key)));
}
function exampleOf(text: string): string {
  const d = discountOf(text);
  return d === undefined ? '例如 6 折填 6，65 折填 6.5' : `買 10 萬元，公定價 142 元，${discountText(d)}是 ${Math.floor(142.5 * d + 1e-9)} 元`;
}
