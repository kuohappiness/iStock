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
  // 手機分兩行：上面昨日與現在的股數，下面幾點查的與損益
  const [top, bottom] = phone ? [el('div', 'hd-one-row', root), el('div', 'hd-one-row', root)] : [root, root];
  const part = (cls: string, row = bottom) => el('span', cls, row);
  /** 「昨日 1,000 股」這種一小段：前面的字、數字、後面的字。 */
  const amount = (label: string, row = bottom) => {
    const box = part('hd-one-part', row);
    const name = el('span', '', box);
    put(name, label);
    return { box, name, value: el('span', 'num', box), after: el('span', '', box) };
  };
  const before = amount('', top);
  const now = amount(phone ? '現 ' : '目前 ', top);
  const tags = el('span', 'hd-tags', now.box);
  // 電腦：增減與幾點查的寫在「目前」後面的括號裡；手機只另外寫幾點查的
  const detail = phone ? part('hd-one-at') : el('span', 'hd-one-at', now.box);
  const open = el('span', '', detail);
  const change = el('span', 'num', detail);
  const asOf = el('span', '', detail);
  const average = amount('均價 ');
  const gain = amount(phone ? '' : '未實現 ');
  // 百分比跟著損益，換行時不會只剩它自己一行
  put(gain.after, ' ');
  const ratio = el('span', 'num hd-one-ratio', gain.box);
  const why = part('hd-warn');

  let instrument: InstrumentId | undefined;
  let disposed = false;
  const render = () => {
    if (disposed) return;
    const h = holdingOf(account.view(), instrument, data.now());
    if (element.hidden !== !h) element.hidden = !h;
    const q = instrument === undefined ? undefined : data.quote(instrument);
    root.classList.toggle('stale', q !== undefined && !q.live);
    const masked = account.privacy.masked();
    if (!h) { for (const e of [before.value, now.value, open, change, asOf, average.value, gain.value, ratio, why]) put(e, ''); return; }

    // 手機放不下：還沒含今天的交易時，現在的和昨日的是同一份，只寫昨日。有帳戶查過今天的就兩個都寫：遮著時才看不出有沒有變
    const same = phone && h.asOf.old && h.before.quantity === h.now;
    before.box.hidden = h.mixed;
    put(before.name, `${phone ? h.before.short : h.before.label} `);
    if (h.before.quantity === undefined) putAmount(before.value, h.mixed ? '' : '—', false); else putAmount(before.value, amounts.quantity(h.before.quantity), masked);
    put(before.after, h.before.quantity !== undefined && (!phone || same) ? ` ${h.unit}` : '');
    now.box.hidden = same;
    if (h.mixed && h.count > 1) putAmount(now.value, String(h.count), false); else putAmount(now.value, amounts.quantity(h.now), masked);
    put(now.after, h.mixed && h.count > 1 ? ' 筆' : ` ${h.unit}`);
    const holder = (same ? before : now).after;
    if (tags.previousSibling !== holder) holder.after(tags);
    putTags(tags, h.tags);

    // 遮住時整段增減都不寫：有沒有、正負都看得出今天有沒有買賣
    const moved = !phone && !masked ? h.change : undefined;
    put(open, phone ? '' : `（${moved ? `${moved.label}${moved.quantity === undefined ? '可能有除權息，增減先不算，' : ' '}` : ''}`);
    put(change, moved?.quantity === undefined ? '' : amounts.gain(moved.quantity));
    put(asOf, phone ? h.asOf.tight : `${moved?.quantity === undefined ? '' : '，'}${[h.asOf.text, h.asOf.note].filter(Boolean).join('，')}）`);

    average.box.hidden = phone || !h.one;
    putAmount(average.value, h.one ? amounts.price(h.one.avgPrice, h.one.priceDecimals) : '', masked);
    gain.box.hidden = h.unrealized === undefined;
    putGain(gain.value, h.unrealized === undefined ? '' : amounts.gain(h.unrealized), toneOf(h.unrealized), masked);
    put(ratio, h.ratio === undefined ? '' : ratioText(h.ratio));
    tone(ratio, toneOf(h.ratio));
    put(why, h.why);
  };
  // 過了午夜，「今天」「昨日」要換成日期；只剩今天賣光的時候沒有價格會叫重畫，要自己來
  const clock = setInterval(render, 60_000);
  const offs = [account.onChange(render), account.privacy.onChange(render), data.onConnection(render)];
  return {
    setInstrument(id) { instrument = id; render(); },
    dispose() { disposed = true; clearInterval(clock); for (const off of offs) off(); root.remove(); },
  };
}
