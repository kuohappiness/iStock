// 個股頁的到價提醒（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁，照 P03-O 的樣子）：標題列「到價提醒」，右邊「＋ 新增」；
// 這一檔的每則提醒一列：鈴鐺、條件（例如 ≥ 255.00）、還差多少 % 或觸發的時間、狀態（等待中；已觸發用重點色）。
// 點一列打開那一條的設定視窗（修改、刪除都在那裡）。全部的提醒與紀錄在提醒頁。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。純計算另外匯出給測試。
import { formatClock, formatPrice } from '@istock/sdk';
import type { Alert, AlertEvent, InstrumentId, Panel, PanelContext, PanelFactory, TradingDay } from '@istock/sdk';

const bp = (v: number) => `${(v / 100).toFixed(2)}%`;

/** 條件寫成短的：≥ 255.00、≤ 80.00、≥ +3.00%、≤ −2.00%（漲跌幅的價位寫在括號裡）。 */
export function shortCondition(alert: Pick<Alert, 'condition' | 'value' | 'level'>, decimals: number): string {
  switch (alert.condition) {
    case 'price.gte': return `≥ ${formatPrice(alert.value, decimals)}`;
    case 'price.lte': return `≤ ${formatPrice(alert.value, decimals)}`;
    case 'change.gte': return `≥ +${bp(alert.value)}`;
    case 'change.lte': return `≤ −${bp(alert.value)}`;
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

export const createStockAlerts: PanelFactory<HTMLElement> = (context: PanelContext<HTMLElement>): Panel => {
  const root = context.element;
  root.classList.add('sa');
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
  head.append(title, add);
  const list = document.createElement('ul');
  list.className = 'sa-list';
  const empty = document.createElement('div');
  empty.className = 'sa-empty';
  empty.textContent = '這一檔還沒有提醒';
  root.append(head, list, empty);

  let current: InstrumentId | undefined;
  let frame = 0;
  let unwatch = () => {};

  const render = () => {
    frame = 0;
    const id = current;
    if (!id) return;
    const today = context.alerts.tradingDay();
    const q = context.data.quote(id);
    const d = q?.priceDecimals ?? 2;
    const order = { waiting: 0, triggered: 1, off: 2 };
    const alerts = context.alerts.list().filter((a) => a.instrument === id)
      .map((a) => ({ a, state: stockAlertState(a, today) }))
      .sort((x, y) => order[x.state] - order[y.state] || (x.a.level ?? x.a.value) - (y.a.level ?? y.a.value));
    // 今天觸發的時間：這一條今天最新的那一則觸發紀錄
    const lastTrigger = new Map<string, AlertEvent>();
    for (const e of context.alerts.events()) {
      if (e.kind !== 'trigger' || e.instrument !== id || e.tradingDay !== today || !e.alertId) continue;
      const seen = lastTrigger.get(e.alertId);
      if (!seen || e.id > seen.id) lastTrigger.set(e.alertId, e);
    }
    list.replaceChildren(...alerts.map(({ a, state }) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `sa-item ${state}`;
      b.dataset.alert = a.id;
      const icon = document.createElement('span');
      icon.className = 'sa-bell';
      icon.innerHTML = BELL;
      const cond = document.createElement('span');
      cond.className = 'sa-cond num';
      cond.textContent = shortCondition(a, d);
      const note = document.createElement('span');
      note.className = 'sa-note num';
      const ev = lastTrigger.get(a.id);
      const ts = ev?.tradeTs ?? ev?.recvTs;
      note.textContent = state === 'triggered' ? (ts === undefined ? '今天觸發' : `${formatClock(ts, id, true)} 觸發`) : state === 'waiting' ? (distance(a.level, q?.last) ?? '') : '';
      const st = document.createElement('span');
      st.className = 'sa-state';
      st.textContent = STATE_TEXT[state];
      b.append(icon, cond, note, st);
      b.setAttribute('aria-label', `${cond.textContent}，${STATE_TEXT[state]}${note.textContent ? `，${note.textContent}` : ''}；點了修改`);
      b.addEventListener('click', () => context.alerts.openEditor(id, a.id));
      li.append(b);
      return li;
    }));
    empty.hidden = alerts.length > 0 || context.alerts.state() !== 'ready';
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(render); };
  const offAlerts = context.alerts.onChange(schedule);

  return {
    setInstrument(id) {
      if (id === current) return;
      current = id;
      unwatch();
      // 「還差多少」跟著現價變
      unwatch = context.data.watch([id], schedule);
      schedule();
    },
    dispose() { offAlerts(); unwatch(); cancelAnimationFrame(frame); root.replaceChildren(); },
  };
};
