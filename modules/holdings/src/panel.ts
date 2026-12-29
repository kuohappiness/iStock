// 庫存面板（docs/tasks/accounting.md 第 3 段 3b 第 2 點，草稿 P12 的 A）：選到自選股的「庫存」群組時，主程式把它放在清單那一塊。
// 上面是未實現、今天、持股比重、幾點的庫存與「更新」；下面一列一個部位；沒有庫存、還沒確認、打不開各有自己的一段話。
// 股數、均價、市值與損益金額一律由 SDK 的 amountText 寫（遮住時是圓點）；遮上時馬上重寫，不等下一個畫面。
// 帳務只在記憶體：這裡不存任何東西，不寫 log。
import { amountText, change, formatClock, formatPrice, ratioText } from '@istock/sdk';
import type { HoldingRow, InstrumentId, Panel, PanelContext, SwitchInput } from '@istock/sdk';
import { BLOCKED, ordered, summarize, tagsOf, toneOf, weights } from './core.ts';
import type { Tag } from './core.ts';
import { el, put, putAmount, putGain, putTags, tone } from './dom.ts';

/** 滑鼠停在一列多久先抓它的 K 線（毫秒），和自選股一樣。 */
const PRELOAD_DELAY_MS = 100;
const REDO = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12a7 7 0 1 1-2.2-5.1M19.2 3.8v4.2h-4.2"/></svg>';

interface Row {
  key: string; id: InstrumentId | null; root: HTMLElement;
  name: HTMLElement; tags: HTMLElement; quantity: HTMLElement;
  price: HTMLElement; average: HTMLElement; gain: HTMLElement; ratio: HTMLElement; note: HTMLElement;
}

const keyOf = ({ position: p }: HoldingRow) => [p.accountRef, p.instrument ?? '', p.symbol, p.kind, p.side].join('|');

export function createHoldingsPanel(context: PanelContext<HTMLElement>): Panel {
  const { element, account, data } = context;
  const phone = context.layout === 'phone';
  const root = el('div', phone ? 'hd hd-phone' : 'hd', element);
  if (!account) {
    put(el('div', 'hd-message', root), '這個版面拿不到帳務');
    return { setInstrument() {}, dispose() { root.remove(); } };
  }
  const amounts = amountText(account.privacy);

  // ---- 上面：合計、比重、幾點的庫存 ----
  const head = el('div', 'hd-head', root);
  const totals = el('div', 'hd-totals', head);
  const total = (label: string) => {
    const box = el('div', 'hd-total', totals);
    const title = el('div', 'hd-label', box);
    put(el('span', '', title), label);
    const missing = el('span', 'hd-warn', title);
    return { missing, amount: el('div', 'hd-big num', box), ratio: el('div', 'hd-sub num', box) };
  };
  const unrealized = total('未實現');
  const today = total('今天');
  const bar = el('div', 'hd-weights', head);
  bar.setAttribute('role', 'img');
  bar.setAttribute('aria-label', '持股比重');
  const line = el('div', 'hd-line', head);
  const lineText = el('div', 'hd-line-text', line);
  lineText.setAttribute('role', 'status');
  const at = el('span', 'hd-at', lineText);
  const after = el('span', 'hd-wide', lineText);
  const notes = el('span', 'hd-notes', lineText);
  const button = el('button', 'hd-refresh', line) as HTMLButtonElement;
  button.type = 'button';
  button.innerHTML = REDO;
  const buttonText = el('span', '', button);
  let does: 'refresh' | 'cancel' | null = null;
  button.addEventListener('click', () => { if (does === 'refresh') account.refresh(); else if (does === 'cancel') account.cancelRefresh(); });

  // ---- 下面：一列一個部位，或一段話 ----
  const table = el('div', 'hd-table', root);
  table.setAttribute('role', 'table');
  table.setAttribute('aria-label', '庫存');
  if (!phone) table.tabIndex = 0;
  const titles = el('div', 'hd-row hd-titles', table);
  titles.setAttribute('role', 'row');
  for (const t of ['股名／股數', '現價／均價', '未實現']) { const c = el('div', '', titles); c.setAttribute('role', 'columnheader'); put(c, t); }
  const body = el('div', 'hd-body', table);
  body.setAttribute('role', 'rowgroup');
  const foot = el('div', 'hd-foot', table);
  const market = el('div', '', foot);
  put(el('span', '', market), '市值 ');
  const marketAmount = el('span', 'num', market);
  const accountsLine = el('div', '', foot);
  put(el('div', '', foot), '「今天」只算昨天收盤時就有、現在還在的；今天才買的、已經賣掉的不算，當天賣掉又買回的分不出來，會算進去。');
  const message = el('div', 'hd-message', root);
  const messageTitle = el('strong', '', message);
  const messageText = el('span', '', message);

  let rows: Row[] = [];
  let selected: InstrumentId | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const preload = (id: InstrumentId) => { clearTimeout(timer); timer = setTimeout(() => context.preload(id), PRELOAD_DELAY_MS); };

  const makeRow = (row: HoldingRow): Row => {
    const { position: p } = row;
    const root = el('div', 'hd-row', body);
    root.setAttribute('role', 'row');
    const cell = (cls: string) => { const c = el('div', cls, root); c.setAttribute('role', 'cell'); return c; };
    const first = cell('hd-c-name');
    const top = el('div', 'hd-1', first);
    const out: Row = {
      key: keyOf(row), id: p.instrument, root, name: el('span', 'hd-name', top), tags: el('span', 'hd-tags', top), quantity: el('span', 'num', el('div', 'hd-2', first)),
      price: undefined!, average: undefined!, gain: undefined!, ratio: undefined!, note: undefined!,
    };
    put(el('span', '', out.quantity.parentElement!), p.multiplier === 1 ? ' 股' : ' 口');
    const second = cell('hd-c-price');
    out.price = el('div', 'hd-1 num', second);
    out.average = el('div', 'hd-2 num', second);
    const third = cell('hd-c-gain');
    out.gain = el('div', 'hd-1 num', third);
    out.ratio = el('div', 'hd-2 num', third);
    out.note = cell('hd-c-note');
    const id = p.instrument;
    if (id !== null) {
      root.dataset.instrument = id;
      root.classList.add('hd-pick');
      root.addEventListener('click', (e) => context.select(id, { timeStamp: e.timeStamp, kind: 'pointer', repeat: false }));
      root.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') preload(id); });
      root.addEventListener('pointerleave', () => clearTimeout(timer));
    }
    return out;
  };
  const markSelected = () => { for (const r of rows) r.root.classList.toggle('selected', !phone && r.id !== null && r.id === selected); };

  /** 回傳這一列的價格是不是舊的（斷線、停住）。 */
  const renderRow = (r: Row, row: HoldingRow, tags: Tag[], masked: boolean): boolean => {
    const { position: p, value } = row;
    put(r.name, p.name);
    if (r.name.title !== p.name) r.name.title = p.name;
    putTags(r.tags, tags);
    putAmount(r.quantity, amounts.quantity(p.quantity), masked);
    const blocked = value.blocked;
    r.root.classList.toggle('hd-blocked', blocked !== null);
    if (blocked) {
      put(r.note, BLOCKED[blocked].join('\n'));
      // 藏起來的格子也清掉：不留舊的數字
      for (const e of [r.price, r.average, r.gain, r.ratio]) put(e, '');
      delete r.price.dataset.snap;
      r.root.classList.remove('stale');
      return false;
    }
    put(r.note, '');
    const q = p.instrument === null ? undefined : data.quote(p.instrument);
    put(r.price, formatPrice(value.price!, q?.priceDecimals ?? 2));
    tone(r.price, change(value.price, q?.referencePrice)?.direction ?? 'flat');
    // 沒有即時名額的照自選股的樣子：價格前面一個小字「快照 10:30」；斷線、停住的變灰
    const snap = q?.realtime === false ? `快照${q.ts === undefined ? '' : ` ${formatClock(q.ts, q.instrument)}`}` : '';
    if ((r.price.dataset.snap ?? '') !== snap) r.price.dataset.snap = snap;
    const stale = q !== undefined && !q.live;
    r.root.classList.toggle('stale', stale);
    putAmount(r.average, amounts.price(p.avgPrice, p.priceDecimals), masked);
    putGain(r.gain, amounts.gain(value.unrealized!), toneOf(value.unrealized), masked);
    put(r.ratio, value.ratio === undefined ? '' : ratioText(value.ratio));
    tone(r.ratio, toneOf(value.ratio));
    return stale;
  };

  const renderWeights = (list: ReturnType<typeof weights>) => {
    bar.hidden = !list.length;
    while (bar.childElementCount > list.length) bar.lastElementChild!.remove();
    while (bar.childElementCount < list.length) el('i', '', bar);
    list.forEach((w, i) => {
      const seg = bar.children[i] as HTMLElement;
      // 只寫比例，不把市值寫進樣式
      const grow = String(Math.max(1, Math.round(w.share * 1000)));
      if (seg.style.flexGrow !== grow) seg.style.flexGrow = grow;
      const strength = `${w.pct === 0 ? 100 : Math.round(28 + Math.min(Math.abs(w.pct), 8) * 9)}%`;
      if (seg.style.getPropertyValue('--hd-strength') !== strength) seg.style.setProperty('--hd-strength', strength);
      const dir = toneOf(w.pct);
      if (seg.dataset.dir !== dir) seg.dataset.dir = dir;
      const title = `${w.name} ${(w.share * 100).toFixed(1)}%`;
      if (seg.title !== title) seg.title = title;
    });
  };

  /** 金額比較長時欄寬跟著放寬（幾個字寬）；遮住時每一列一樣長，看不出金額有幾位。 */
  const fit = (name: string, texts: (HTMLElement | undefined)[]) => {
    const width = `${Math.max(0, ...texts.map((e) => e?.textContent?.length ?? 0))}ch`;
    if (table.style.getPropertyValue(name) !== width) table.style.setProperty(name, width);
  };
  let shownNotes = '';
  const render = () => {
    if (disposed) return;
    const view = account.view();
    const masked = account.privacy.masked();
    if (!view) {
      rows = [];
      body.replaceChildren();
      for (const e of [unrealized.amount, unrealized.ratio, today.amount, today.ratio, marketAmount]) put(e, '');
      renderWeights([]);
      root.dataset.mode = 'none';
      put(messageTitle, '這台伺服器沒有帳務');
      put(messageText, '');
      return;
    }
    const s = summarize(view, data.now(), data.connection().device === 'open');
    root.dataset.mode = s.mode;
    put(at, s.line.text);
    put(after, s.after);
    at.classList.toggle('hd-warn', s.line.warn);
    const noteKey = JSON.stringify(s.notes);
    if (noteKey !== shownNotes) {
      shownNotes = noteKey;
      notes.replaceChildren(...s.notes.map((n) => { const e = el('span', n.warn ? 'hd-note hd-warn' : 'hd-note'); put(e, n.text); return e; }));
    }
    does = s.action.does;
    put(buttonText, s.action.label);
    // 只在真的不能按時停用；用 aria-disabled 會讓人以為按了沒反應
    if (button.disabled !== (does === null)) button.disabled = does === null;
    button.classList.toggle('hd-plain', s.action.label !== '更新');
    put(messageTitle, s.message?.title ?? '');
    put(messageText, s.message?.text ?? '');

    const t = view.total;
    const counted = t && t.counted > 0 ? t : undefined;
    const sum = (box: typeof today, n: number | undefined, ratio: number | undefined) => {
      if (n === undefined) { putGain(box.amount, '算不出來', 'flat', false); box.amount.classList.add('hd-none'); put(box.ratio, ''); return; }
      box.amount.classList.remove('hd-none');
      putGain(box.amount, amounts.gain(n), toneOf(n), masked);
      put(box.ratio, ratio === undefined ? '' : ratioText(ratio));
      tone(box.ratio, toneOf(ratio));
    };
    sum(unrealized, counted?.unrealized, counted?.ratio);
    sum(today, counted?.today, counted?.todayRatio);
    put(today.missing, counted?.today !== undefined && s.todayMissing ? `${s.todayMissing} 檔沒算` : '');
    putAmount(marketAmount, counted ? amounts.money(counted.market) : '算不出來', masked && !!counted);
    put(accountsLine, s.accounts.join('　'));
    renderWeights(weights(view, (id) => data.quote(id)));

    const list = ordered(view.rows);
    if (list.length !== rows.length || list.some((r, i) => keyOf(r) !== rows[i]!.key)) {
      body.replaceChildren();
      rows = list.map(makeRow);
      markSelected();
    }
    // 有一列的價格是舊的，合計就也是舊的：一起變灰
    let stale = false;
    list.forEach((r, i) => { if (renderRow(rows[i]!, r, tagsOf(r.position, view), masked)) stale = true; });
    totals.classList.toggle('stale', stale);
    fit('--hd-price', rows.flatMap((r) => [r.price, r.average]));
    fit('--hd-gain', rows.map((r) => r.gain));
  };

  // 鍵盤：和自選股一樣，↑↓ 換一檔；放開前先抓下一檔
  const choose = (id: InstrumentId, input: SwitchInput) => context.select(id, input);
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const ids = [...new Set(rows.flatMap((r) => (r.id === null ? [] : [r.id])))];
    if (!ids.length) return;
    e.preventDefault();
    const by = e.key === 'ArrowDown' ? 1 : -1;
    const i = selected === undefined ? -1 : ids.indexOf(selected);
    const to = i < 0 ? 0 : (i + by + ids.length) % ids.length;
    choose(ids[to]!, { timeStamp: e.timeStamp, kind: 'key', repeat: e.repeat });
    preload(ids[(to + by + ids.length) % ids.length]!);
    rows.find((r) => r.id === ids[to])?.root.scrollIntoView({ block: 'nearest' });
  };
  if (!phone) table.addEventListener('keydown', onKey);

  render();
  // 開著過夜：過了午夜「今天 20:00」要變成「昨天 20:00」。有庫存時資料中心每 30 秒會叫重畫，沒有庫存的要自己來
  const clock = setInterval(render, 60_000);
  const offs = [account.onChange(render), account.privacy.onChange(render), data.onConnection(render)];
  return {
    setInstrument(id) { selected = id; markSelected(); },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      clearInterval(clock);
      for (const off of offs) off();
      root.remove();
    },
  };
}
