// 個股頁的到價提醒（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁，照 P03-O 的樣子）：標題列「到價提醒」，右邊「＋ 新增」；
// 這一檔的每則提醒一列：鈴鐺、條件（例如 ≥ 255.00）、還差多少 % 或觸發的時間、狀態（等待中；已觸發用重點色）。
// 點一列打開那一條的設定視窗（修改、刪除都在那裡）。全部的提醒與紀錄在提醒頁。
// 刪除（草稿 P10）：往左滑一條、或標題列「編輯」多選後按底部「刪除（N）」；刪了先藏起來，底部 10 秒內可以復原（remove.ts）。
// 電腦版（docs/tasks/desktop-layout.md 第 2 段第 2、3 點）：疊在左下那組分頁裡，下面多一個可以展開的「全部提醒」（全部提醒的面板）；
// 分頁標籤旁寫還沒看過的提醒數（PanelContext.tab），切到這一頁或在這一頁裡點了東西時都算看過、數字歸零。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。純計算另外匯出給測試。
import { formatClock, formatPrice, shownLevel } from '@istock/sdk';
import type { Alert, AlertEvent, InstrumentId, Panel, PanelContext, PanelFactory, TradingDay } from '@istock/sdk';
import { attachSwipeDelete, createMultiSelect, createUndoBar, hiddenAlert, onRemoveChange, removeAlerts } from './remove.ts';

const bp = (v: number) => `${(v / 100).toFixed(2)}%`;

/** 條件寫成短的：≥ 255.00、≤ 80.00、≥ +3.00%、≤ −2.00%、破當日低、過當日高。 */
export function shortCondition(alert: Pick<Alert, 'condition' | 'value' | 'level'>, decimals: number): string {
  switch (alert.condition) {
    case 'price.gte': return `≥ ${formatPrice(alert.value, decimals)}`;
    case 'price.lte': return `≤ ${formatPrice(alert.value, decimals)}`;
    case 'change.gte': return `≥ +${bp(alert.value)}`;
    case 'change.lte': return `≤ −${bp(alert.value)}`;
    case 'day.low': return '破當日低';
    case 'day.high': return '過當日高';
  }
}

/** 還差多少：從現價到價位要再漲（+）或跌（−）幾 %；沒有現價或價位時是 undefined。 */
export function distance(level: number | undefined, last: number | undefined): string | undefined {
  if (level === undefined || last === undefined || last <= 0) return undefined;
  const pct = ((level - last) / last) * 100;
  return `還差 ${pct > 0 ? '+' : pct < 0 ? '−' : ''}${Math.abs(pct).toFixed(2)}%`;
}

/** 一條提醒在清單裡的樣子：今天觸發過的是「已觸發」，等著的是「等待中」，關掉的是「停用」。 */
export function stockAlertState(alert: Pick<Alert, 'enabled' | 'lastTriggeredDay'>, today: TradingDay | undefined): 'waiting' | 'triggered' | 'off' {
  if (alert.lastTriggeredDay !== undefined && alert.lastTriggeredDay === today) return 'triggered';
  return alert.enabled ? 'waiting' : 'off';
}

const STATE_TEXT = { waiting: '等待中', triggered: '已觸發', off: '停用' } as const;
const BELL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z"/><path class="sa-clapper" d="M10 21a2 2 0 0 0 4 0"/></svg>';

/** 標籤上的數字：超過 99 寫 99+，沒有寫空字串（拿掉）。 */
export function unseenBadge(count: number): string {
  return count <= 0 ? '' : count > 99 ? '99+' : String(count);
}

/** allAlerts 是全部提醒的面板（同一個模組的 alerts；電腦版展開「全部提醒」時才建）。 */
export function createStockAlerts(context: PanelContext<HTMLElement>, allAlerts?: PanelFactory<HTMLElement>): Panel {
  const root = context.element;
  root.classList.add('sa');
  if (context.layout === 'desktop') root.classList.add('sa-desktop');
  const head = document.createElement('div');
  head.className = 'sa-head';
  const title = document.createElement('span');
  title.className = 'sa-title';
  title.textContent = '到價提醒';
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'sa-add';
  add.textContent = '＋ 新增';
  add.addEventListener('click', () => { if (current) context.alerts.openEditor(current); });
  const list = document.createElement('ul');
  list.className = 'sa-list';
  const rows = new Map<string, { li: HTMLLIElement; b: HTMLButtonElement; cond: HTMLElement; note: HTMLElement; st: HTMLElement }>();
  const empty = document.createElement('div');
  empty.className = 'sa-empty';
  empty.textContent = '這一檔還沒有提醒';
  const remove = (ids: string[]) => removeAlerts(context.alerts, ids);
  const select = createMultiSelect(root, list, remove);
  head.append(title, select.toggle, add);
  const undoBar = createUndoBar();
  root.append(head, list, empty, select.bar, undoBar.element);
  const offSwipe = attachSwipeDelete(list, (id) => remove([id]), select.editing, undefined, context.layout === 'desktop');

  let current: InstrumentId | undefined;
  let frame = 0;
  let unwatch = () => {};

  // 電腦版的「全部提醒」：展開時才建全部提醒的面板（沒展開的不畫、不訂）
  let all: Panel | undefined;
  if (context.layout === 'desktop' && allAlerts) {
    const more = document.createElement('details');
    more.className = 'sa-all';
    const summary = document.createElement('summary');
    summary.textContent = '全部提醒';
    const body = document.createElement('div');
    body.className = 'sa-all-body';
    more.append(summary, body);
    more.addEventListener('toggle', () => {
      if (!more.open || all) return;
      all = allAlerts({ ...context, element: body });
      if (current) all.setInstrument(current);
    });
    root.append(more);
    // 底部的多選列與復原列放在最後（展開的全部提醒下面），捲到哪裡都貼在底部
    root.append(select.bar, undoBar.element);
  }

  // 分頁標籤上的數字：還沒看過的提醒數。使用者切到這一頁、或在這一頁裡點了東西，才算看過（和手機的提醒頁一樣）：
  // 這一頁本來就開著時新觸發的照樣寫數字（人可能不在螢幕前、或觸發的不是這一檔）。
  // 切過來要等下一個畫面還看得到才算：編輯版面按「預設版面」時舊的這一頁會短暫變成選中的、接著就被收掉（第 1 輪 S2）
  const tab = context.tab;
  let disposed = false;
  let seenFrame = 0;
  const syncTab = () => { if (tab) tab.setBadge(unseenBadge(context.alerts.unseen().length)); };
  const markSeen = () => { if (!disposed && context.alerts.unseen().length > 0) context.alerts.markSeen(); };
  const offTab = tab?.onVisibility((shown) => {
    if (!shown) return;
    cancelAnimationFrame(seenFrame);
    seenFrame = requestAnimationFrame(() => { if (tab.visible()) markSeen(); });
  }) ?? (() => {});
  if (tab) { root.addEventListener('pointerdown', markSeen); root.addEventListener('keydown', markSeen); }

  const render = () => {
    frame = 0;
    const id = current;
    if (!id) return;
    const today = context.alerts.tradingDay(id);
    const q = context.data.quote(id);
    const d = context.data.info(id)?.priceDecimals ?? 2;
    const order = { waiting: 0, triggered: 1, off: 2 };
    const alerts = context.alerts.list().filter((a) => a.instrument === id && !hiddenAlert(a.id))
      .map((a) => ({ a, state: stockAlertState(a, today) }))
      .sort((x, y) => order[x.state] - order[y.state] || (x.a.level ?? x.a.value) - (y.a.level ?? y.a.value));
    // 今天觸發的時間：這一條今天最新的那一則觸發紀錄
    const lastTrigger = new Map<string, AlertEvent>();
    for (const e of context.alerts.events()) {
      if (e.kind !== 'trigger' || e.instrument !== id || e.tradingDay !== today || !e.alertId) continue;
      const seen = lastTrigger.get(e.alertId);
      if (!seen || e.id > seen.id) lastTrigger.set(e.alertId, e);
    }
    // 每一條的列留著重用、只改字：盤中每跳一次價就重畫（「還差多少」），整列換掉的話手指正在滑的那一列會斷掉（滑不動、刪除鈕閃掉）
    const keep = new Set(alerts.map(({ a }) => a.id));
    for (const [alertId, row] of rows) if (!keep.has(alertId)) { row.li.remove(); rows.delete(alertId); }
    const ordered = alerts.map(({ a, state }) => {
      let row = rows.get(a.id);
      if (!row) {
        const li = document.createElement('li');
        li.dataset.alert = a.id;
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.alert = a.id;
        const icon = document.createElement('span');
        icon.className = 'sa-bell';
        icon.innerHTML = BELL;
        const cond = document.createElement('span');
        cond.className = 'sa-cond num';
        const note = document.createElement('span');
        note.className = 'sa-note num';
        const st = document.createElement('span');
        st.className = 'sa-state';
        b.append(icon, cond, note, st);
        const alertId = a.id;
        b.addEventListener('click', () => { if (current) context.alerts.openEditor(current, alertId); });
        li.append(b);
        row = { li, b, cond, note, st };
        rows.set(a.id, row);
      }
      const { li, b, cond, note, st } = row;
      b.className = `sa-item ${state}`;
      cond.textContent = shortCondition(a, d);
      const ev = lastTrigger.get(a.id);
      const ts = ev?.tradeTs ?? ev?.recvTs;
      note.textContent = state === 'triggered' ? (ts === undefined ? '今天觸發' : `${formatClock(ts, id, true)} 觸發`) : state === 'waiting' ? (distance(a.level === undefined ? undefined : shownLevel(a.condition, a.level), q?.last) ?? '') : '';
      st.textContent = STATE_TEXT[state];
      b.setAttribute('aria-label', `${cond.textContent}，${STATE_TEXT[state]}${note.textContent ? `，${note.textContent}` : ''}；點了修改`);
      return li;
    });
    // 順序有變才搬（沒變時一個都不動）
    ordered.forEach((li, i) => { if (list.children[i] !== li) list.insertBefore(li, list.children[i] ?? null); });
    empty.hidden = alerts.length > 0 || context.alerts.state() !== 'ready';
    select.sync();
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(render); };
  const offAlerts = context.alerts.onChange(() => { schedule(); syncTab(); });
  const offRemove = onRemoveChange(schedule);
  syncTab();

  return {
    setInstrument(id) {
      if (id === current) return;
      current = id;
      unwatch();
      // 「還差多少」跟著現價變
      unwatch = context.data.watch([id], schedule);
      all?.setInstrument(id);
      schedule();
    },
    dispose() { disposed = true; offAlerts(); offRemove(); offSwipe(); select.dispose(); undoBar.dispose(); offTab(); cancelAnimationFrame(seenFrame); root.removeEventListener('pointerdown', markSeen); root.removeEventListener('keydown', markSeen); unwatch(); all?.dispose(); cancelAnimationFrame(frame); root.replaceChildren(); },
  };
}
