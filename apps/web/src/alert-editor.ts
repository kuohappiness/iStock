// 設提醒的視窗（docs/tasks/first-release-batch1.md 第 4 段 4d 第 1 點）：報價面板、自選股的列（右鍵、長按）與提醒面板共用，主程式畫。
// - 四種條件：漲到（成交價 ≥）、跌到（≤）、漲幅到（≥ +%）、跌幅到（≤ −%）。價格預設填目前的成交價（沒有就用參考價），− ＋ 加減一檔；
//   漲跌幅預設 💡 3%，− ＋ 一次 💡 0.5%。底下寫換算：價格寫和參考價差幾 %，漲跌幅寫今天換算出來的價位。
// - 送出後伺服器回 alreadyMet（現在已經是這個價位）：先問「還要設嗎」，按了才帶 ifMet 再送一次（4a 第 2 點）。
// - 成功時伺服器的提示（對齊過升降單位、今天碰不到、等今天的參考價、還不知道在哪一邊、沒有一台開了通知）寫在視窗裡，按「完成」才關；
//   沒有提示的直接關。
// 用 <dialog> 的 showModal()：焦點留在裡面、Esc 關閉、蓋在所有面板上面都由瀏覽器做（和代號搜尋一樣）。
import { addTicks, alignPrice, CHANGE_BP_MAX, CHANGE_BP_MIN, changeLevel, describeCondition, formatPrice, isChangeCondition, isUpCondition, parsePrice, tickRule } from '@istock/sdk';
import type { AlertAccess, AlertCommandResult, AlertCondition, InstrumentId, InstrumentInfo, Quote } from '@istock/sdk';
import { noteText, rejectText } from './alert-text.ts';

export interface AlertEditorDeps {
  info(id: InstrumentId): InstrumentInfo | undefined;
  quote(id: InstrumentId): Quote | undefined;
  alerts: AlertAccess;
}

export interface AlertEditor {
  readonly element: HTMLDialogElement;
  open(instrument: InstrumentId, alertId?: string): void;
  close(): void;
  dispose(): void;
}

/** 💡 漲跌幅的預設值與一次加減多少（萬分之一）。 */
export const DEFAULT_CHANGE_BP = 300;
export const CHANGE_STEP_BP = 50;

const CONDITIONS: { id: AlertCondition; label: string }[] = [
  { id: 'price.gte', label: '漲到（成交價 ≥）' },
  { id: 'price.lte', label: '跌到（成交價 ≤）' },
  { id: 'change.gte', label: '漲幅到（≥ +%）' },
  { id: 'change.lte', label: '跌幅到（≤ −%）' },
];

export function createAlertEditor(deps: AlertEditorDeps): AlertEditor {
  const dialog = document.createElement('dialog');
  dialog.className = 'alert-editor';
  dialog.setAttribute('aria-label', '設提醒');
  const form = document.createElement('form');
  form.method = 'dialog';
  const title = document.createElement('h2');
  title.className = 'ae-title';
  const now = document.createElement('p');
  now.className = 'ae-now';
  const conditionLabel = document.createElement('label');
  conditionLabel.className = 'ae-row';
  conditionLabel.textContent = '條件 ';
  const condition = document.createElement('select');
  condition.className = 'ae-condition';
  for (const c of CONDITIONS) condition.append(new Option(c.label, c.id));
  conditionLabel.append(condition);
  const valueRow = document.createElement('div');
  valueRow.className = 'ae-row ae-value-row';
  const minus = document.createElement('button');
  minus.type = 'button';
  minus.className = 'ae-step';
  minus.textContent = '−';
  minus.setAttribute('aria-label', '少一檔');
  const value = document.createElement('input');
  value.className = 'ae-value';
  value.inputMode = 'decimal';
  value.autocomplete = 'off';
  value.setAttribute('aria-label', '價位');
  const unit = document.createElement('span');
  unit.className = 'ae-unit';
  const plus = document.createElement('button');
  plus.type = 'button';
  plus.className = 'ae-step';
  plus.textContent = '＋';
  plus.setAttribute('aria-label', '多一檔');
  valueRow.append(minus, value, unit, plus);
  const derived = document.createElement('p');
  derived.className = 'ae-derived';
  const dailyLabel = document.createElement('label');
  dailyLabel.className = 'ae-row';
  const daily = document.createElement('input');
  daily.type = 'checkbox';
  daily.className = 'ae-daily';
  dailyLabel.append(daily, ' 每個交易日重新啟用（沒勾的響一次就停用）');
  const message = document.createElement('p');
  message.className = 'ae-message';
  message.setAttribute('role', 'status');
  const buttons = document.createElement('div');
  buttons.className = 'ae-buttons';
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'ae-delete';
  remove.textContent = '刪除';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = '取消';
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.className = 'ae-submit';
  buttons.append(remove, cancel, submit);
  form.append(title, now, conditionLabel, valueRow, derived, dailyLabel, message, buttons);
  dialog.append(form);
  document.body.append(dialog);

  let instrument: InstrumentId = '';
  let editing: string | undefined;
  let decimals = 2;
  let rule = tickRule('tw-stock');
  /** 伺服器回「現在已經到了」之後，下一次送出帶 ifMet。 */
  let confirmMet = false;
  /** 設好了、在看提示：按鈕變成「完成」。 */
  let done = false;
  let busy = false;

  const isChange = () => isChangeCondition(condition.value as AlertCondition);
  const say = (text: string, tone: 'info' | 'warn' = 'info') => { message.textContent = text; message.dataset.tone = tone; };

  /** 輸入框的值換成要送的數字：價格是整數價、漲跌幅是萬分之一。 */
  const parsed = (): number | undefined => {
    const text = value.value.trim().replace(/[%％]$/, '');
    if (isChange()) {
      const n = Number(text);
      if (!Number.isFinite(n)) return undefined;
      const bp = Math.round(n * 100);
      return bp >= CHANGE_BP_MIN && bp <= CHANGE_BP_MAX ? bp : undefined;
    }
    const p = parsePrice(text, decimals).value;
    return p !== undefined && p > 0 ? p : undefined;
  };

  const show = (n: number) => { value.value = isChange() ? String(n / 100) : formatPrice(n, decimals); };

  const renderDerived = () => {
    const q = deps.quote(instrument);
    const ref = q?.referencePrice;
    const n = parsed();
    if (n === undefined) { derived.textContent = isChange() ? '漲跌幅在 0.01% 到 99% 之間' : '輸入價格'; return; }
    if (isChange()) {
      derived.textContent = ref === undefined ? '今天的價位要等參考價' : `今天的價位約 ${formatPrice(changeLevel(rule, ref, n, isUpCondition(condition.value as AlertCondition)), decimals)}`;
    } else {
      let aligned = n;
      try { aligned = alignPrice(rule, n); } catch { /* 送出時伺服器會擋 */ }
      const parts: string[] = [];
      if (aligned !== n) parts.push(`會存成 ${formatPrice(aligned, decimals)}（升降單位）`);
      if (ref !== undefined && ref > 0) {
        const pct = ((aligned - ref) / ref) * 100;
        parts.push(`和參考價差 ${pct > 0 ? '+' : ''}${pct.toFixed(2)}%`);
      }
      derived.textContent = parts.join('，');
    }
  };

  const resetFlow = () => {
    confirmMet = false;
    done = false;
    submit.textContent = editing ? '儲存' : '設定';
    say('');
  };

  const defaultValue = () => {
    if (isChange()) return DEFAULT_CHANGE_BP;
    const q = deps.quote(instrument);
    return q?.last ?? q?.referencePrice;
  };

  condition.addEventListener('change', () => {
    const v = defaultValue();
    if (v === undefined) value.value = ''; else show(v);
    unit.textContent = isChange() ? '%' : '元';
    minus.setAttribute('aria-label', isChange() ? `少 ${CHANGE_STEP_BP / 100}%` : '少一檔');
    plus.setAttribute('aria-label', isChange() ? `多 ${CHANGE_STEP_BP / 100}%` : '多一檔');
    resetFlow();
    renderDerived();
  });
  value.addEventListener('input', () => { resetFlow(); renderDerived(); });
  daily.addEventListener('change', () => { if (!done) resetFlow(); });
  const stepBy = (n: number) => {
    const current = parsed() ?? defaultValue();
    if (current === undefined) return;
    if (isChange()) show(Math.min(CHANGE_BP_MAX, Math.max(CHANGE_BP_MIN, current + n * CHANGE_STEP_BP)));
    else {
      let base = current;
      try { base = alignPrice(rule, current); } catch { return; }
      show(addTicks(rule, base, n));
    }
    resetFlow();
    renderDerived();
  };
  minus.addEventListener('click', () => stepBy(-1));
  plus.addEventListener('click', () => stepBy(1));
  cancel.addEventListener('click', () => dialog.close());

  const finish = (result: AlertCommandResult) => {
    if (result.ok) {
      const aligned = result.alert && !isChangeCondition(result.alert.condition) ? formatPrice(result.alert.value, decimals) : undefined;
      const notes = result.notes.map((n) => noteText(n, aligned));
      if (!notes.length) { dialog.close(); return; }
      done = true;
      submit.textContent = '完成';
      say(`${editing ? '改好了。' : '設好了。'}${notes.join('')}`, result.notes.includes('noPushDevice') || result.notes.includes('unreachable') ? 'warn' : 'info');
      if (result.alert) editing = result.alert.id;
      return;
    }
    if (result.code === 'alreadyMet') {
      confirmMet = true;
      submit.textContent = '還是要設';
      const price = result.price === undefined ? '' : `（${formatPrice(result.price, decimals)}）`;
      say(`現在已經是這個價位${price}，還要設嗎？設了要先離開這個價位再回來才會響。`, 'warn');
      return;
    }
    say(rejectText(result.code), 'warn');
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (done) { dialog.close(); return; }
    if (busy) return;
    const n = parsed();
    if (n === undefined) { say(isChange() ? '漲跌幅要在 0.01% 到 99% 之間。' : '價格要是大於 0 的數字。', 'warn'); return; }
    const c = condition.value as AlertCondition;
    const existing = editing ? deps.alerts.list().find((a) => a.id === editing) : undefined;
    if (editing && !existing) { say(rejectText('unknownAlert'), 'warn'); return; }
    busy = true;
    submit.disabled = true;
    const ifMet = confirmMet ? { ifMet: true } : {};
    // 改條件的種類（價格 ↔ 漲跌幅、≥ ↔ ≤）伺服器不收：刪掉舊的、設一條新的。
    const send = async (): Promise<AlertCommandResult> => {
      if (existing && existing.condition === c) {
        return deps.alerts.command({ op: 'update', alertId: existing.id, revision: existing.revision, value: n, daily: daily.checked, ...(existing.enabled ? {} : { enabled: true }), ...ifMet });
      }
      const created = await deps.alerts.command({ op: 'create', alertId: '', instrument, condition: c, value: n, daily: daily.checked, ...ifMet });
      if (created.ok && existing) await deps.alerts.command({ op: 'delete', alertId: existing.id, revision: existing.revision });
      return created;
    };
    void send().then(finish, () => say(rejectText(''), 'warn')).finally(() => { busy = false; submit.disabled = false; });
  });

  remove.addEventListener('click', () => {
    const existing = editing ? deps.alerts.list().find((a) => a.id === editing) : undefined;
    if (!existing || busy) return;
    busy = true;
    void deps.alerts.command({ op: 'delete', alertId: existing.id, revision: existing.revision })
      .then((r) => { if (r.ok) dialog.close(); else say(rejectText(r.code), 'warn'); })
      .finally(() => { busy = false; });
  });

  return {
    element: dialog,
    open(id, alertId) {
      instrument = id;
      const info = deps.info(id);
      decimals = info?.priceDecimals ?? 2;
      rule = tickRule(info?.tickRule ?? 'tw-stock');
      const existing = alertId ? deps.alerts.list().find((a) => a.id === alertId) : undefined;
      editing = existing?.id;
      const symbol = info?.symbol ?? id.split(':')[1] ?? id;
      title.textContent = `${existing ? '改提醒' : '設提醒'}：${symbol} ${info?.name ?? ''}`.trim();
      const q = deps.quote(id);
      const last = q?.last ?? q?.referencePrice;
      now.textContent = last === undefined ? '目前沒有價格' : `${q?.last === undefined ? '參考價' : '成交'} ${formatPrice(last, decimals)}`;
      condition.value = existing?.condition ?? 'price.gte';
      unit.textContent = isChange() ? '%' : '元';
      daily.checked = existing?.daily ?? false;
      const v = existing?.value ?? defaultValue();
      if (v === undefined) value.value = ''; else show(v);
      remove.hidden = !existing;
      editing = existing?.id;
      resetFlow();
      renderDerived();
      if (existing) say(`目前：${describeCondition(existing, decimals)}${existing.enabled ? '' : '（停用中，儲存後重新啟用）'}`);
      if (!dialog.open) dialog.showModal();
      value.focus();
      value.select();
    },
    close: () => dialog.close(),
    dispose: () => dialog.remove(),
  };
}
