// 提醒面板（docs/tasks/first-release-batch1.md 第 4 段 4d 第 2 點）：全部提醒（商品、條件、啟用、修改、刪除）、
// 今天觸發過的紀錄（晚到、判斷不了、沒補查到、通知沒送到都標出來），這台沒開通知時提示到設定頁開。
// 判斷都在伺服器；這裡只畫 context.alerts 給的清單，改動送指令。設提醒、修改用主程式的視窗（context.alerts.openEditor）。
// 連動群組換了一檔時，上面的「設提醒」換成那一檔；點清單裡的代號切過去。
// 這個檔在 Node 也要載得了（說明書的檢查）：最上層不碰 DOM。
import { describeCondition, formatClock, formatPrice, parseInstrumentId } from '@istock/sdk';
import type { Alert, AlertEvent, InstrumentId, Panel, PanelContext, PanelFactory } from '@istock/sdk';

/** 一筆紀錄的標記：晚到、判斷不了、沒補查到、通知沒送到。 */
export function eventMarks(event: AlertEvent): string[] {
  const marks: string[] = [];
  if (event.kind === 'unsure') marks.push('判斷不了');
  else if (event.kind === 'noBackfill') marks.push('沒補查到');
  else if (event.late === 'late') marks.push(event.via === 'snapshot' ? '晚到（快照）' : '晚到');
  if (event.push === 'failed') marks.push('通知沒送到');
  return marks;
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
  const todayTitle = el('h3', 'al-title', root, '今天觸發的');
  const todayList = el('ul', 'al-events', root);
  todayList.setAttribute('aria-label', '今天觸發的');
  const todayEmpty = el('p', 'al-empty', root, '今天還沒有觸發的提醒。');
  el('h3', 'al-title', root, '全部提醒');
  const list = el('ul', 'al-list', root);
  list.setAttribute('aria-label', '全部提醒');
  const empty = el('p', 'al-empty', root, '還沒有提醒：在報價面板或自選股（右鍵、長按）按「設提醒」。');
  const note = el('p', 'al-note', root);
  note.setAttribute('role', 'status');

  let current: InstrumentId | undefined;
  let disposed = false;
  const busy = new Set<string>();

  const nameOf = (id: InstrumentId) => {
    const q = context.data.quote(id);
    return { symbol: parseInstrumentId(id).symbol, name: q?.name ?? '', decimals: q?.priceDecimals ?? 2 };
  };

  const symbolButton = (id: InstrumentId, parent: HTMLElement) => {
    const { symbol, name } = nameOf(id);
    const b = el('button', 'al-symbol', parent);
    b.type = 'button';
    el('span', 'al-code', b, symbol);
    el('span', 'al-name', b, name);
    b.addEventListener('click', (e) => context.select(id, { timeStamp: e.timeStamp, kind: 'pointer', repeat: false }));
    return b;
  };

  const statusOf = (alert: Alert): string => {
    const day = context.alerts.tradingDay();
    if (!alert.enabled) return alert.lastTriggeredDay ? '已觸發、停用' : '停用';
    const parts: string[] = [];
    if (alert.lastTriggeredDay !== undefined && alert.lastTriggeredDay === day) parts.push('今天響過');
    if (alert.level === undefined && (alert.condition === 'change.gte' || alert.condition === 'change.lte')) parts.push('等今天的參考價');
    else if (alert.side === 'unknown') parts.push('等第一筆成交');
    else if (alert.side === 'met' && !parts.length) parts.push('已經在線上，離開再回來才響');
    if (context.alerts.snapshotMode().has(alert.instrument)) parts.push('改用快照，可能晚到');
    if (alert.daily) parts.push('每天');
    return parts.join('・');
  };

  const send = async (key: string, run: () => Promise<{ ok: boolean; code?: string }>) => {
    if (busy.has(key)) return;
    busy.add(key);
    note.textContent = '';
    try {
      const r = await run();
      if (!r.ok && !disposed) note.textContent = r.code === 'staleRevision' ? '另一台裝置剛改過，已經換成最新的，再按一次。' : r.code === 'offline' ? '沒有連上伺服器。' : '沒有改成，再試一次。';
    } finally {
      busy.delete(key);
    }
  };

  const renderAlert = (alert: Alert) => {
    const li = el('li', 'al-item');
    li.dataset.alert = alert.id;
    li.classList.toggle('off', !alert.enabled);
    const main = el('div', 'al-main', li);
    symbolButton(alert.instrument, main);
    const { decimals } = nameOf(alert.instrument);
    el('span', 'al-cond num', main, describeCondition(alert, decimals, alert.level));
    const status = el('span', 'al-status', main, statusOf(alert));
    if (context.alerts.snapshotMode().has(alert.instrument)) status.classList.add('warn');
    const tools = el('div', 'al-tools', li);
    const toggle = el('label', 'al-toggle', tools);
    const box = el('input', '', toggle);
    box.type = 'checkbox';
    box.checked = alert.enabled;
    box.setAttribute('aria-label', '啟用');
    toggle.append(' 啟用');
    box.addEventListener('change', () => {
      void send(alert.id, () => context.alerts.command({ op: 'update', alertId: alert.id, revision: alert.revision, enabled: box.checked }));
    });
    const edit = el('button', 'al-edit', tools, '修改');
    edit.type = 'button';
    edit.addEventListener('click', () => context.alerts.openEditor(alert.instrument, alert.id));
    const remove = el('button', 'al-delete', tools, '刪除');
    remove.type = 'button';
    // 按兩次才刪：第一次變成「確定刪除」，3 秒沒按就變回來（不用瀏覽器的確認視窗）。
    let armed: ReturnType<typeof setTimeout> | undefined;
    remove.addEventListener('click', () => {
      if (!armed) {
        remove.textContent = '確定刪除';
        remove.classList.add('armed');
        armed = setTimeout(() => { armed = undefined; remove.textContent = '刪除'; remove.classList.remove('armed'); }, 3000);
        return;
      }
      clearTimeout(armed);
      armed = undefined;
      void send(alert.id, () => context.alerts.command({ op: 'delete', alertId: alert.id, revision: alert.revision }));
    });
    return li;
  };

  const renderEvent = (event: AlertEvent) => {
    const li = el('li', 'al-event');
    li.dataset.event = String(event.id);
    li.dataset.kind = event.kind;
    const ts = event.tradeTs ?? event.recvTs;
    const id = event.instrument;
    el('span', 'al-time num', li, formatClock(ts, id ?? context.alerts.list()[0]?.instrument ?? 'TWSE:0000', true));
    if (id) {
      symbolButton(id, li);
      const { decimals } = nameOf(id);
      const cond = event.condition !== undefined && event.value !== undefined ? describeCondition({ condition: event.condition, value: event.value }, decimals, event.level) : '';
      el('span', 'al-cond num', li, cond);
      if (event.price !== undefined) el('span', 'al-price num', li, formatPrice(event.price, decimals));
    } else {
      el('span', 'al-cond', li, '行情中斷那段的提醒沒辦法補查');
    }
    for (const mark of eventMarks(event)) el('span', 'al-mark', li, mark);
    return li;
  };

  const render = () => {
    if (disposed) return;
    const day = context.alerts.tradingDay();
    const today = context.alerts.events().filter((e) => e.tradingDay === day);
    todayList.replaceChildren(...today.map(renderEvent));
    todayEmpty.hidden = today.length > 0;
    todayTitle.textContent = today.length ? `今天觸發的（${today.length}）` : '今天觸發的';
    const alerts = context.alerts.list();
    list.replaceChildren(...alerts.map(renderAlert));
    empty.hidden = alerts.length > 0;
  };

  const renderAdd = () => {
    add.disabled = current === undefined;
    add.textContent = current ? `＋ 設 ${parseInstrumentId(current).symbol} 的提醒` : '＋ 設提醒';
  };
  add.addEventListener('click', () => { if (current) context.alerts.openEditor(current); });

  const off = context.alerts.onChange(render);
  // 名稱與小數位數來自報價：清單比報價早到時，報價到了再畫一次。
  let unwatch = () => {};
  const watchNames = () => {
    unwatch();
    const ids = [...new Set([...context.alerts.list().map((a) => a.instrument), ...context.alerts.events().flatMap((e) => (e.instrument ? [e.instrument] : []))])];
    let pending = ids.filter((id) => !context.data.quote(id)?.name);
    if (!pending.length) return;
    unwatch = context.data.watch(pending, () => {
      pending = pending.filter((id) => !context.data.quote(id)?.name);
      if (!pending.length) { unwatch(); unwatch = () => {}; render(); }
    });
  };
  const offNames = context.alerts.onChange(watchNames);
  void context.alerts.pushEnabled().then((enabled) => { if (!disposed) hint.hidden = enabled !== false; });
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
      off();
      offNames();
      unwatch();
      root.replaceChildren();
    },
  };
};

export const panels = { alerts: createAlerts };
