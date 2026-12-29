// 看的那一檔有持股時多一行（docs/tasks/accounting.md 第 3 段 3b 第 3 點）：手機在個股頁漲跌的右邊、電腦在 K 線備註那一行的左邊。
// 沒有持股時把自己那一塊 hidden，不佔高度。金額一律由 SDK 的 amountText 寫。
import { amountText, ratioText } from '@istock/sdk';
import type { InstrumentId, Widget, WidgetContext } from '@istock/sdk';
import { holdingOf, toneOf } from './core.ts';
import { el, put, putAmount, putGain, putTags, tone } from './dom.ts';

export function createHoldingWidget(context: WidgetContext<HTMLElement>): Widget {
  const { element, account, data } = context;
  const phone = context.layout === 'phone';
  element.hidden = true;
  if (!account) return { setInstrument() {}, dispose() {} };
  const amounts = amountText(account.privacy);
  const root = el('div', phone ? 'hd-one hd-one-phone' : 'hd-one', element);
  const part = (cls: string) => el('span', cls, root);
  const label = (parent: HTMLElement, text: string) => { if (!phone) put(el('span', '', parent), text); };
  const amountBox = part('hd-one-part');
  label(amountBox, '持有 ');
  const quantity = el('span', 'num', amountBox);
  const unit = el('span', '', amountBox);
  const tags = el('span', 'hd-tags', amountBox);
  const averageBox = part('hd-one-part');
  label(averageBox, '均價 ');
  const average = el('span', 'num', averageBox);
  const gainBox = part('hd-one-part');
  label(gainBox, '未實現 ');
  const gain = el('span', 'num', gainBox);
  const ratio = part('num');
  const why = part('hd-warn');

  let instrument: InstrumentId | undefined;
  let disposed = false;
  const render = () => {
    if (disposed) return;
    const h = holdingOf(account.view(), instrument);
    if (element.hidden !== !h) element.hidden = !h;
    const q = instrument === undefined ? undefined : data.quote(instrument);
    root.classList.toggle('stale', q !== undefined && !q.live);
    const masked = account.privacy.masked();
    if (!h) { for (const e of [quantity, average, gain, ratio, why]) put(e, ''); return; }
    if (h.one) putAmount(quantity, amounts.quantity(h.one.quantity), masked); else putAmount(quantity, String(h.count), false);
    put(unit, h.one ? (h.one.multiplier === 1 ? ' 股' : ' 口') : ' 筆');
    putTags(tags, h.tags);
    averageBox.hidden = phone || !h.one;
    putAmount(average, h.one ? amounts.price(h.one.avgPrice, h.one.priceDecimals) : '', masked);
    gainBox.hidden = h.unrealized === undefined;
    putGain(gain, h.unrealized === undefined ? '' : amounts.gain(h.unrealized), toneOf(h.unrealized), masked);
    put(ratio, h.ratio === undefined ? '' : ratioText(h.ratio));
    tone(ratio, toneOf(h.ratio));
    put(why, h.why);
  };
  const offs = [account.onChange(render), account.privacy.onChange(render), data.onConnection(render)];
  return {
    setInstrument(id) { instrument = id; render(); },
    dispose() { disposed = true; for (const off of offs) off(); root.remove(); },
  };
}
