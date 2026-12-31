// 看的那一檔有持股時多一行（docs/tasks/accounting.md 第 3 段 3b 第 3 點）：手機在個股頁漲跌的右邊、電腦在 K 線備註那一行的左邊。
// 沒有持股時把自己那一塊 hidden，不佔高度。金額一律由 SDK 的 amountText 寫。
import { amountText, ratioText } from '@istock/sdk';
import type { InstrumentId, Widget, WidgetContext } from '@istock/sdk';
import { holdingOf, lineRefresh, toneOf } from './core.ts';
import { el, put, putAmount, putGain, putTags, tone } from './dom.ts';
import { refreshButton } from './refresh.ts';

export function createHoldingWidget(context: WidgetContext<HTMLElement>): Widget {
  const { element, account, data } = context;
  const phone = context.layout === 'phone';
  element.hidden = true;
  if (!account) return { setInstrument() {}, dispose() {} };
  const amounts = amountText(account.privacy);
  const root = el('div', phone ? 'hd-one hd-one-phone' : 'hd-one', element);
  // 手機分兩行：上面昨日與現在的股數，下面損益
  const [top, bottom] = phone ? [el('div', 'hd-one-row', root), el('div', 'hd-one-row', root)] : [root, root];
  const part = (cls: string, row = bottom) => el('span', cls, row);
  /** 「昨:1,000股」這種一小段：前面的字、數字、後面的字。 */
  const amount = (label: string, row = bottom) => {
    const box = part('hd-one-part', row);
    const name = el('span', '', box);
    put(name, label);
    return { box, name, value: el('span', 'num', box), after: el('span', '', box) };
  };
  const before = amount('', top);
  const now = amount('現:', top);
  const tags = el('span', 'hd-tags', now.box);
  // 電腦：幾點查的寫在「現」後面的括號裡；手機不寫時間（使用者 2026-12-30）
  const asOf = phone ? part('hd-one-at') : el('span', 'hd-one-at', now.box);
  // 還沒含今天的交易：一顆「更新」（使用者 2026-12-30），不能查的時候寫字；查過今天的只留圖示（使用者 2026-12-31）。電腦在括號後面、手機在損益前面
  const again = part('hd-one-again');
  const reason = el('span', '', again);
  const button = refreshButton(again, account);
  const average = amount('均價:');
  const gain = amount(phone ? '' : '未實現:');
  // 百分比跟著損益，換行時不會只剩它自己一行
  put(gain.after, ' ');
  const ratio = el('span', 'num hd-one-ratio', gain.box);
  const why = part('hd-warn');

  let instrument: InstrumentId | undefined;
  let disposed = false;
  const render = () => {
    if (disposed) return;
    const view = account.view();
    const h = holdingOf(view, instrument, data.now());
    if (element.hidden !== !h) element.hidden = !h;
    const q = instrument === undefined ? undefined : data.quote(instrument);
    root.classList.toggle('stale', q !== undefined && !q.live);
    const masked = account.privacy.masked();
    if (!h || !view) { for (const e of [before.value, now.value, asOf, average.value, gain.value, ratio, why]) put(e, ''); return; }

    before.box.hidden = h.mixed;
    put(before.name, `${h.before.label}:`);
    if (h.before.quantity === undefined) putAmount(before.value, h.mixed ? '' : '—', false); else putAmount(before.value, amounts.quantity(h.before.quantity), masked);
    put(before.after, h.before.quantity === undefined ? '' : h.unit);
    const several = h.mixed && h.count > 1;
    if (several) putAmount(now.value, String(h.count), false); else putAmount(now.value, amounts.quantity(h.now), masked);
    put(now.after, several ? '筆' : h.unit);
    putTags(tags, h.tags);
    put(asOf, phone ? h.asOf.note : ` (${[h.asOf.time, h.asOf.note].filter(Boolean).join('，')})`);
    const refresh = lineRefresh(view, h.asOf, data.connection().device === 'open');
    const hint = [h.asOf.hint, refresh.title].filter(Boolean).join('；');
    if (now.box.title !== hint) now.box.title = hint;
    again.hidden = !refresh.action && !refresh.text;
    // 手機放不下整句原因（在庫存那一頁看得到）
    put(reason, phone && refresh.warn ? '沒查成' : refresh.text);
    reason.classList.toggle('hd-warn', refresh.warn);
    if (again.title !== refresh.title) again.title = refresh.title;
    button.element.hidden = !refresh.action;
    if (refresh.action) button.set(refresh.action);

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
