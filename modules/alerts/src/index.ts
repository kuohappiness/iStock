// 提醒面板（docs/tasks/first-release-batch1.md 第 4 段 4d 第 2 點）：全部提醒（商品、條件、啟用、修改、刪除）、
// 最近 7 天觸發的紀錄（晚到、判斷不了、沒補查到、通知沒送到都標出來；不是今天的寫日期），這台沒開通知時提示到設定頁開。
// 判斷都在伺服器；這裡只畫 context.alerts 給的清單，改動送指令。設提醒、修改用主程式的視窗（context.alerts.openEditor）。
// 連動群組換了一檔時，上面的「設提醒」換成那一檔；點清單裡的代號切過去。
// 重畫：變動合併到下一個畫面一次（requestAnimationFrame），每一列照內容比對，沒變的列不動：價格在價位兩邊來回、推送很密時，
// 「確定刪除」與鍵盤的焦點不會被洗掉（審查 M7）。
// 這個檔在 Node 也要載得了（說明書的檢查）：最上層不碰 DOM。
import { describeCondition, formatClock, formatPrice, noteText, parseInstrumentId, rejectText } from '@istock/sdk';
import type { Alert, AlertEvent, InstrumentId, Panel, PanelContext, PanelFactory, TradingDay } from '@istock/sdk';
import { createStockAlerts } from './stock.ts';

/** 💡 「刪除」按了之後多久內的第二下不算（連點兩下不會直接刪掉）。 */
export const DOUBLE_CLICK_MS = 300;

/** 一筆紀錄的標記：晚到、判斷不了、沒補查到、通知沒送到。 */
export function eventMarks(event: AlertEvent): string[] {
  const marks: string[] = [];
  if (event.kind === 'unsure') marks.push('判斷不了');
  else if (event.kind === 'noBackfill') marks.push('沒補查到');
  else if (event.late === 'late') marks.push(event.via === 'snapshot' ? '晚到（快照）' : '晚到');
  if (event.push === 'failed') marks.push('通知沒送到');
  return marks;
}

/**
 * 一筆紀錄的時間（審查 M6）：有觸發那一筆成交的時間就寫它；只看得出「中斷期間碰過」的寫中斷的時段，不編時間；
 * 快照判斷的寫「快照 HH:MM」。不是今天的前面加日期。venueOf 是用來決定時區的商品（紀錄沒有商品時給別的一檔，沒有就不寫時間）。
 */
export function eventWhen(event: AlertEvent, venueOf: InstrumentId | undefined, today: TradingDay | undefined): string {
  const day = event.tradingDay === today ? '' : `${event.tradingDay.slice(5).replace('-', '/')} `;
  if (!venueOf) return day.trim();
  const clock = (ts: number) => formatClock(ts, venueOf);
  let when: string;
  if (event.tradeTs !== undefined) when = formatClock(event.tradeTs, venueOf, true);
  else if (event.gapTo !== undefined && (event.via === 'backfill' || event.kind !== 'trigger')) {
    when = event.gapFrom === undefined ? `中斷～${clock(event.gapTo)}` : `中斷 ${clock(event.gapFrom)}～${clock(event.gapTo)}`;
  } else if (event.via === 'snapshot') when = `快照 ${clock(event.recvTs)}`;
  else when = formatClock(event.recvTs, venueOf, true);
  return day + when;
}

/** 紀錄的價格：觸發的那一筆成交寫「成交」，補查、快照的是判斷那一刻的「現價」（和通知的內文一樣）。 */
export function eventPrice(event: AlertEvent, decimals: number): string {
  if (event.price === undefined) return '';
  return `${event.via === 'trade' ? '成交' : '現價'} ${formatPrice(event.price, decimals)}`;
}

/** 一條提醒的狀態寫成字。 */
export function alertStatus(alert: Alert, day: TradingDay | undefined, snapshot: boolean): string {
  if (!alert.enabled) return alert.lastTriggeredDay ? '已觸發、停用' : '停用';
  const parts: string[] = [];
  if (alert.lastTriggeredDay !== undefined && alert.lastTriggeredDay === day) parts.push('今天響過');
  if (alert.level === undefined && (alert.condition === 'change.gte' || alert.condition === 'change.lte')) parts.push('等今天的參考價');
  else if (alert.side === 'unknown') parts.push('等第一筆成交');
  else if (alert.side === 'met' && !parts.length) parts.push('價格已經到了：離開這個價位再回來才會響');
  if (snapshot) parts.push('改用快照，可能晚到');
  if (alert.daily) parts.push('每天');
  return parts.join('・');
}

/** 照順序把 nodes 放進 container：已經在對的位置的不動（焦點不會掉），多的拿掉。 */
function reconcile(container: HTMLElement, nodes: readonly HTMLElement[]): void {
  nodes.forEach((node, i) => {
    const at = container.children[i];
    if (at !== node) container.insertBefore(node, at ?? null);
  });
  while (container.children.length > nodes.length) container.lastElementChild!.remove();
}

const createAlerts: PanelFactory<HTMLElement> = (context: PanelContext<HTMLElement>): Panel => {
  const root = context.element;
  root.classList.add('al');
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent?: HTMLElement, text?: string) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    parent?.append(e);
    return e;
  };
  const head = el('div', 'al-head', root);
  const add = el('button', 'al-add', head, '＋ 設提醒');
  add.type = 'button';
  add.disabled = true;
  const hint = el('p', 'al-hint', root);
  hint.hidden = true;
  hint.append('這台還沒開啟通知，觸發時收不到：到');
  const settings = el('a', '', hint, '設定');
  settings.href = '#/settings';
  hint.append('按「開啟通知」。');
  const loading = el('p', 'al-loading', root);
  el('h3', 'al-title', root, '最近觸發的');
  const eventList = el('ul', 'al-events', root);
  eventList.setAttribute('aria-label', '最近觸發的');
  const eventsEmpty = el('p', 'al-empty', root, '最近 7 天沒有觸發的提醒。');
  el('h3', 'al-title', root, '全部提醒');
  const list = el('ul', 'al-list', root);
  list.setAttribute('aria-label', '全部提醒');
  const empty = el('p', 'al-empty', root, '還沒有提醒：在報價面板或自選股（右鍵、長按）按「設提醒」。');
  const note = el('p', 'al-note', root);
  note.setAttribute('role', 'status');

  let current: InstrumentId | undefined;
  let disposed = false;
  const busy = new Set<string>();
  /** 按了一次「刪除」、等第二下的（3 秒沒按就變回來）。存在面板上，重畫不會洗掉。 */
  const armed = new Map<string, { timer: ReturnType<typeof setTimeout>; at: number }>();
  const alertRows = new Map<string, { li: HTMLLIElement; sig: string }>();
  const eventRows = new Map<number, { li: HTMLLIElement; sig: string }>();

  const nameOf = (id: InstrumentId) => {
    const q = context.data.quote(id);
    // 報價還沒有名稱時主程式用代碼頂著：當成還沒有
    const name = q?.name && q.name !== id ? q.name : '';
    return { symbol: parseInstrumentId(id).symbol, name, decimals: q?.priceDecimals ?? 2 };
  };

  const symbolButton = (id: InstrumentId, parent: HTMLElement) => {
    const { symbol, name } = nameOf(id);
    const b = el('button', 'al-symbol', parent);
    b.type = 'button';
    b.setAttribute('aria-label', `切到 ${symbol} ${name}`.trim());
    el('span', 'al-code', b, symbol);
    el('span', 'al-name', b, name);
    b.addEventListener('click', (e) => context.select(id, { timeStamp: e.timeStamp, kind: 'pointer', repeat: false }));
    return b;
  };

  const send = async (key: string, run: () => Promise<Awaited<ReturnType<PanelContext['alerts']['command']>>>, onFail?: (code: string) => void) => {
    if (busy.has(key)) return;
    busy.add(key);
    note.textContent = '';
    try {
      const r = await run();
      if (disposed) return;
      if (r.ok) {
        // 成功時伺服器的提示（沒有一台開通知、今天碰不到⋯）也寫出來
        const notes = r.notes.filter((n) => n !== 'aligned').map((n) => noteText(n));
        note.textContent = notes.join('');
      } else {
        note.textContent = rejectText(r.code);
        onFail?.(r.code);
      }
    } finally {
      busy.delete(key);
    }
  };

  const armedLook = (button: HTMLButtonElement, on: boolean) => {
    button.textContent = on ? '確定刪除' : '刪除';
    button.classList.toggle('armed', on);
    button.setAttribute('aria-label', `${button.textContent} ${button.dataset.what ?? ''}`.trim());
  };

  const disarm = (id: string) => {
    const t = armed.get(id);
    if (t !== undefined) clearTimeout(t.timer);
    armed.delete(id);
  };

  const buildAlert = (alert: Alert, status: string, snapshot: boolean) => {
    const li = el('li', 'al-item');
    li.dataset.alert = alert.id;
    li.classList.toggle('off', !alert.enabled);
    const main = el('div', 'al-main', li);
    symbolButton(alert.instrument, main);
    const { symbol, decimals } = nameOf(alert.instrument);
    const cond = describeCondition(alert, decimals, alert.level);
    el('span', 'al-cond num', main, cond);
    const statusEl = el('span', 'al-status', main, status);
    if (snapshot) statusEl.classList.add('warn');
    const what = `${symbol} ${cond}`;
    const tools = el('div', 'al-tools', li);
    const toggle = el('label', 'al-toggle', tools);
    const box = el('input', '', toggle);
    box.type = 'checkbox';
    box.checked = alert.enabled;
    box.setAttribute('aria-label', `啟用 ${what}`);
    toggle.append(' 啟用');
    box.addEventListener('change', () => {
      const enable = box.checked;
      void send(alert.id, () => context.alerts.command({ op: 'update', alertId: alert.id, revision: alert.revision, enabled: enable }), (code) => {
        // 沒改成：勾選框畫回伺服器的狀態（審查 M2）
        box.checked = context.alerts.list().find((a) => a.id === alert.id)?.enabled ?? alert.enabled;
        // 重新啟用時已經到了：打開視窗問「還要設嗎」（4a 第 2 點）
        if (code === 'alreadyMet') {
          note.textContent = '現在已經是這個價位：在視窗裡按「儲存」，確認要不要重新啟用。';
          context.alerts.openEditor(alert.instrument, alert.id);
        }
      });
    });
    const edit = el('button', 'al-edit', tools, '修改');
    edit.type = 'button';
    edit.setAttribute('aria-label', `修改 ${what}`);
    edit.addEventListener('click', () => context.alerts.openEditor(alert.instrument, alert.id));
    const remove = el('button', 'al-delete', tools);
    remove.type = 'button';
    remove.dataset.what = what;
    armedLook(remove, armed.has(alert.id));
    // 按兩次才刪：第一次變成「確定刪除」，3 秒沒按就變回來（不用瀏覽器的確認視窗）。按鈕直接改字、不重畫那一列（焦點留著）；
    // 等第二下的狀態記在面板上，這段時間那一列重畫了也還是「確定刪除」。
    remove.addEventListener('click', (e) => {
      const pending = armed.get(alert.id);
      if (!pending) {
        armed.set(alert.id, { at: e.timeStamp, timer: setTimeout(() => {
          armed.delete(alert.id);
          const now = alertRows.get(alert.id)?.li.querySelector<HTMLButtonElement>('.al-delete');
          if (now) armedLook(now, false);
        }, 3000) });
        armedLook(remove, true);
        return;
      }
      // 習慣連點兩下的：第二下太快不算（💡 0.3 秒）
      if (e.timeStamp - pending.at < DOUBLE_CLICK_MS) return;
      disarm(alert.id);
      armedLook(remove, false);
      void send(alert.id, () => context.alerts.command({ op: 'delete', alertId: alert.id, revision: alert.revision }));
    });
    return li;
  };

  const buildEvent = (event: AlertEvent, venue: InstrumentId | undefined, day: TradingDay | undefined) => {
    const li = el('li', 'al-event');
    li.dataset.event = String(event.id);
    li.dataset.kind = event.kind;
    el('span', 'al-time num', li, eventWhen(event, venue, day));
    const id = event.instrument;
    if (id) {
      symbolButton(id, li);
      const { decimals } = nameOf(id);
      const cond = event.condition !== undefined && event.value !== undefined ? describeCondition({ condition: event.condition, value: event.value }, decimals, event.level) : '';
      el('span', 'al-cond num', li, cond);
      const price = eventPrice(event, decimals);
      if (price) el('span', 'al-price num', li, price);
    } else {
      el('span', 'al-cond', li, '行情中斷那段的提醒沒辦法補查');
    }
    for (const mark of eventMarks(event)) el('span', 'al-mark', li, mark);
    return li;
  };

  const render = () => {
    frame = 0;
    if (disposed) return;
    const state = context.alerts.state();
    loading.hidden = state === 'ready';
    loading.textContent = state === 'failed' ? '讀不到提醒（連上伺服器之後會再讀）。' : '載入中⋯';
    const day = context.alerts.tradingDay();
    const alerts = context.alerts.list();
    const snapshot = context.alerts.snapshotMode();
    // 沒有商品的紀錄（沒補查到）用哪一檔的市場算時間：清單裡的第一檔
    const venue = alerts[0]?.instrument ?? context.alerts.events().find((e) => e.instrument)?.instrument;

    const events = context.alerts.events();
    const seenEvents = new Set<number>();
    reconcile(eventList, events.map((e) => {
      seenEvents.add(e.id);
      const name = e.instrument ? nameOf(e.instrument) : undefined;
      const sig = JSON.stringify([e, venue, day, name]);
      let row = eventRows.get(e.id);
      if (row?.sig !== sig) { row = { li: buildEvent(e, venue, day), sig }; eventRows.set(e.id, row); }
      return row.li;
    }));
    for (const id of eventRows.keys()) if (!seenEvents.has(id)) eventRows.delete(id);
    eventsEmpty.hidden = events.length > 0 || state !== 'ready';

    // 焦點在要重建的那一列（價格在價位兩邊來回時狀態會變）：重建後放回新的那一列的同一個控制項（再審 3）
    const focused = document.activeElement instanceof HTMLElement && list.contains(document.activeElement) ? document.activeElement : undefined;
    const focusRow = focused?.closest<HTMLElement>('.al-item')?.dataset.alert;
    const focusWhat = focused?.matches('.al-toggle input') ? '.al-toggle input' : focused?.classList[0] ? `.${focused.classList[0]}` : undefined;
    const seenAlerts = new Set<string>();
    reconcile(list, alerts.map((a) => {
      seenAlerts.add(a.id);
      const snap = snapshot.has(a.instrument);
      const status = alertStatus(a, day, snap);
      const sig = JSON.stringify([a, status, snap, nameOf(a.instrument)]);
      let row = alertRows.get(a.id);
      if (row?.sig !== sig) { row = { li: buildAlert(a, status, snap), sig }; alertRows.set(a.id, row); }
      return row.li;
    }));
    for (const id of alertRows.keys()) if (!seenAlerts.has(id)) { alertRows.delete(id); disarm(id); }
    if (focused && !focused.isConnected && focusRow && focusWhat) alertRows.get(focusRow)?.li.querySelector<HTMLElement>(focusWhat)?.focus({ preventScroll: true });
    empty.hidden = alerts.length > 0 || state !== 'ready';
  };
  let frame = 0;
  const schedule = () => { if (!frame && !disposed) frame = requestAnimationFrame(render); };

  const renderAdd = () => {
    add.disabled = current === undefined;
    add.textContent = current ? `＋ 設 ${parseInstrumentId(current).symbol} 的提醒` : '＋ 設提醒';
  };
  add.addEventListener('click', () => { if (current) context.alerts.openEditor(current); });

  // 名稱與小數位數來自報價：清單比報價早到時，等到名稱有了再畫一次（只看還沒有名稱的那幾檔）。
  let unwatch = () => {};
  let waitingFor = '';
  /** 換了要等的那幾檔就回 true。 */
  const watchNames = (): boolean => {
    const ids = [...new Set([...context.alerts.list().map((a) => a.instrument), ...context.alerts.events().flatMap((e) => (e.instrument ? [e.instrument] : []))])];
    const pending = ids.filter((id) => !nameOf(id).name);
    const key = pending.join(',');
    if (key === waitingFor) return false;
    waitingFor = key;
    unwatch();
    unwatch = pending.length ? context.data.watch(pending, () => { if (watchNames()) schedule(); }) : () => {};
    return true;
  };
  const off = context.alerts.onChange(() => { schedule(); watchNames(); });
  // 這台有沒有開通知：打開時、回到看盤頁與從背景切回來時再查一次（到設定頁開了再回來，提示就消失）。
  const checkPush = () => { void context.alerts.pushEnabled().then((enabled) => { if (!disposed) hint.hidden = enabled !== false; }); };
  const onVisible = () => { if (document.visibilityState === 'visible') checkPush(); };
  window.addEventListener('hashchange', checkPush);
  document.addEventListener('visibilitychange', onVisible);
  checkPush();
  render();
  watchNames();
  renderAdd();

  return {
    setInstrument(id) {
      current = id;
      renderAdd();
    },
    dispose() {
      disposed = true;
      if (frame) cancelAnimationFrame(frame);
      for (const id of [...armed.keys()]) disarm(id);
      off();
      unwatch();
      window.removeEventListener('hashchange', checkPush);
      document.removeEventListener('visibilitychange', onVisible);
      root.replaceChildren();
    },
  };
};

export const panels: Record<string, PanelFactory<HTMLElement>> = { alerts: createAlerts, 'stock-alerts': (context) => createStockAlerts(context, createAlerts) };
