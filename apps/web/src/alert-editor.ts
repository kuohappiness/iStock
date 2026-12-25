// 設提醒的視窗（docs/tasks/first-release-batch1.md 第 4 段 4d 第 1 點）：報價面板、自選股的列（右鍵、長按）與提醒面板共用，主程式畫。
// - 六種條件，照這個順序與寫法（使用者 2026-12-15，草稿 P10）：成交價 ≤、成交價 ≥、跌幅 ≤ −%、漲幅 ≥ %、破當日低、過當日高。
//   電腦版畫面夠寬，用一排按鈕點選；手機照舊用下拉選單（deps.phone）。
//   價格預設填目前的成交價（沒有就用參考價），− ＋ 加減一檔；漲跌幅預設 💡 3%，− ＋ 一次 💡 0.5%。底下寫換算：價格寫和參考價差幾 %，
//   漲跌幅寫今天換算出來的價位。破當日低、過當日高不用填價位（那一行藏起來），底下寫今天到現在的最低、最高。
// - 送出後伺服器回 alreadyMet（現在已經是這個價位）：先問「還要設嗎」，按了才帶 ifMet 再送一次（4a 第 2 點）。
// - 成功時伺服器的提示（對齊過升降單位、今天碰不到、等今天的參考價、還不知道在哪一邊、沒有一台開了通知）寫在視窗裡，按「完成」才關；
//   沒有提示的直接關。停在「完成」時又改了欄位，按鈕變回「儲存」，改的會存（審查 S1）。
// - 每次打開是一回：送出後關掉、再打開別檔，前一回晚到的回應丟掉，不會落在新的視窗（審查 M5）。新設的那一條在這一回裡
//   用同一個 alertId：回應掉了再按一次，伺服器認得是同一條，不會設出兩條（審查 M3）。
// - 刪除按兩次（第一次變成「確定刪除」）；面板的列草稿 P10 起改成刪了底部可以復原，這個視窗裡還是按兩次。
// 用 <dialog> 的 showModal()：焦點留在裡面、Esc 關閉、蓋在所有面板上面都由瀏覽器做（和代號搜尋一樣）。
import { addTicks, alignPrice, CHANGE_BP_MAX, CHANGE_BP_MIN, changeLevel, describeCondition, formatPrice, isChangeCondition, isDayExtremeCondition, isUpCondition, noteText, parsePrice, rejectText, shownName, tickRule } from '@istock/sdk';
import type { AlertAccess, AlertCommandResult, AlertCondition, InstrumentId, InstrumentInfo, Quote } from '@istock/sdk';

export interface AlertEditorDeps {
  info(id: InstrumentId): InstrumentInfo | undefined;
  quote(id: InstrumentId): Quote | undefined;
  alerts: AlertAccess;
  /** 手機：條件用下拉選單（電腦版用一排按鈕）。 */
  phone?: boolean;
}

export interface AlertEditor {
  readonly element: HTMLDialogElement;
  /** price：新設的價位先填好（比現價高是「漲到」、低是「跌到」）。 */
  open(instrument: InstrumentId, alertId?: string, price?: number): void;
  close(): void;
  dispose(): void;
}

/** 💡 漲跌幅的預設值與一次加減多少（萬分之一）。 */
export const DEFAULT_CHANGE_BP = 300;
export const CHANGE_STEP_BP = 50;

/** 條件的順序與寫法（使用者 2026-12-15）。 */
export const CONDITIONS: readonly { id: AlertCondition; label: string }[] = [
  { id: 'price.lte', label: '成交價 ≤' },
  { id: 'price.gte', label: '成交價 ≥' },
  { id: 'change.lte', label: '跌幅 ≤ −%' },
  { id: 'change.gte', label: '漲幅 ≥ %' },
  { id: 'day.low', label: '破當日低' },
  { id: 'day.high', label: '過當日高' },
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
  const conditionLabel = document.createElement(deps.phone ? 'label' : 'div');
  conditionLabel.className = 'ae-row ae-condition-row';
  const conditionName = document.createElement('span');
  conditionName.className = 'ae-condition-name';
  conditionName.textContent = '條件';
  // 現在選的條件：手機是下拉選單的值，電腦版是按下去的那一顆
  const condition = document.createElement('select');
  condition.className = 'ae-condition';
  for (const c of CONDITIONS) condition.append(new Option(c.label, c.id));
  const choices = document.createElement('div');
  choices.className = 'ae-choices';
  choices.setAttribute('role', 'radiogroup');
  choices.setAttribute('aria-label', '條件');
  const paintChoices = () => {
    for (const b of choices.querySelectorAll<HTMLButtonElement>('button')) {
      const on = b.dataset.condition === condition.value;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
  };
  for (const c of CONDITIONS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.dataset.condition = c.id;
    b.textContent = c.label;
    b.addEventListener('click', () => {
      if (condition.value === c.id) return;
      condition.value = c.id;
      condition.dispatchEvent(new Event('change'));
    });
    choices.append(b);
  }
  // 方向鍵在按鈕之間換（radiogroup 的慣例）
  choices.addEventListener('keydown', (e) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const at = CONDITIONS.findIndex((c) => c.id === condition.value);
    const next = CONDITIONS[(at + step + CONDITIONS.length) % CONDITIONS.length]!;
    choices.querySelector<HTMLButtonElement>(`[data-condition="${next.id}"]`)?.click();
    choices.querySelector<HTMLButtonElement>(`[data-condition="${next.id}"]`)?.focus();
  });
  conditionLabel.append(conditionName, deps.phone ? condition : choices);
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
  value.setAttribute('aria-label', '價格');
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
  /** 這是第幾回打開：回應回來時已經不是同一回的就丟掉。 */
  let session = 0;
  /** 這一回新設的那一條用的 alertId（重送時同一個）。 */
  let newId = '';
  let removeArmed: ReturnType<typeof setTimeout> | undefined;
  let removeArmedAt = 0;

  const isChange = () => isChangeCondition(condition.value as AlertCondition);
  /** 破當日低、過當日高：不用填價位。 */
  const isExtreme = () => isDayExtremeCondition(condition.value as AlertCondition);
  const say = (text: string, tone: 'info' | 'warn' = 'info') => { message.textContent = text; message.dataset.tone = tone; };

  /** 輸入框的值換成要送的數字：價格是整數價、漲跌幅是萬分之一。 */
  const parsed = (): number | undefined => {
    if (isExtreme()) return 0;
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

  const show = (n: number) => { value.value = isExtreme() ? '' : isChange() ? String(n / 100) : formatPrice(n, decimals); };

  const renderDerived = () => {
    const q = deps.quote(instrument);
    const ref = q?.referencePrice;
    if (isExtreme()) {
      const up = isUpCondition(condition.value as AlertCondition);
      const extreme = up ? q?.high : q?.low;
      derived.textContent = extreme === undefined
        ? `今天還沒有成交：第一筆成交之後，${up ? '比當天最高還高' : '比當天最低還低'}就響`
        : `今天到現在的${up ? '最高' : '最低'} ${formatPrice(extreme, decimals)}，${up ? '再高' : '再低'}一檔就響`;
      return;
    }
    const n = parsed();
    if (n === undefined) { derived.textContent = isChange() ? '漲跌幅在 0.01% 到 99% 之間' : '輸入價格'; return; }
    if (isChange()) {
      derived.textContent = ref === undefined || ref <= 0 ? '今天的價位要等參考價' : `今天的價位約 ${formatPrice(changeLevel(rule, ref, n, isUpCondition(condition.value as AlertCondition)), decimals)}`;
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
    if (isExtreme()) return 0;
    if (isChange()) return DEFAULT_CHANGE_BP;
    const q = deps.quote(instrument);
    return q?.last ?? q?.referencePrice;
  };

  /** 單位與按鈕的說明跟著條件換（螢幕閱讀器念的也對）。 */
  const renderUnit = () => {
    valueRow.hidden = isExtreme();
    paintChoices();
    unit.textContent = isChange() ? '%' : deps.info(instrument)?.kind === 'future' ? '點' : '元';
    value.setAttribute('aria-label', isChange() ? '漲跌幅（%）' : '價格');
    minus.setAttribute('aria-label', isChange() ? `少 ${CHANGE_STEP_BP / 100}%` : '少一檔');
    plus.setAttribute('aria-label', isChange() ? `多 ${CHANGE_STEP_BP / 100}%` : '多一檔');
  };

  condition.addEventListener('change', () => {
    const v = defaultValue();
    if (v === undefined) value.value = ''; else show(v);
    renderUnit();
    resetFlow();
    renderDerived();
  });
  value.addEventListener('input', () => { resetFlow(); renderDerived(); });
  daily.addEventListener('change', () => resetFlow());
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

  const finish = (result: AlertCommandResult, leftover?: string) => {
    if (result.ok && leftover) {
      // 新的設好了、舊的沒刪掉：留在視窗說清楚（審查 S2）。
      if (result.alert) editing = result.alert.id;
      done = true;
      submit.textContent = '完成';
      say(`改好了，但原本那一條沒刪掉（${leftover}）：到提醒面板刪掉它。`, 'warn');
      return;
    }
    if (result.ok) {
      const aligned = result.alert && !isChangeCondition(result.alert.condition) && !isDayExtremeCondition(result.alert.condition) ? formatPrice(result.alert.value, decimals) : undefined;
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
    const mine = session;
    const ifMet = confirmMet ? { ifMet: true } : {};
    const update = (alert: { id: string; revision: number; enabled: boolean }) =>
      deps.alerts.command({ op: 'update', alertId: alert.id, revision: alert.revision, value: n, daily: daily.checked, ...(alert.enabled ? {} : { enabled: true }), ...ifMet });
    /** 刪掉舊的那一條；另一台剛改過（staleRevision）就拿最新的版本再刪一次。失敗回原因。 */
    const removeOld = async (id: string, revision: number): Promise<string | undefined> => {
      let r = await deps.alerts.command({ op: 'delete', alertId: id, revision });
      if (!r.ok && r.code === 'staleRevision') {
        const latest = deps.alerts.list().find((a) => a.id === id);
        if (!latest) return undefined;
        r = await deps.alerts.command({ op: 'delete', alertId: id, revision: latest.revision });
      }
      return r.ok || r.code === 'unknownAlert' ? undefined : rejectText(r.code).replace(/[。：].*$/, '');
    };
    // 改條件的種類（價格 ↔ 漲跌幅、≥ ↔ ≤）伺服器不收：先設一條新的，成功了再刪掉舊的（不會兩條都沒了）。
    const send = async (): Promise<[AlertCommandResult, (string | undefined)?]> => {
      if (existing && existing.condition === c) return [await update(existing)];
      const create = () => deps.alerts.command({ op: 'create', alertId: newId, instrument, condition: c, value: n, daily: daily.checked, ...ifMet });
      const created = await create();
      if (!created.ok && created.code === 'alertExists') {
        // 前一次其實設好了、只是回應掉了（內容後來又改過）
        const made = deps.alerts.list().find((a) => a.id === newId);
        if (!made) return [created];
        if (made.condition === c) {
          // 同一種條件：改那一條
          const r = await update(made);
          return [r, r.ok && existing ? await removeOld(existing.id, existing.revision) : undefined];
        }
        // 條件的種類也換了：另設一條，前一次設好的那條（和原本的那條）刪掉（再審 5）
        newId = crypto.randomUUID();
        const again = await create();
        if (!again.ok) return [again];
        const left = await removeOld(made.id, made.revision);
        return [again, left ?? (existing ? await removeOld(existing.id, existing.revision) : undefined)];
      }
      return [created, created.ok && existing ? await removeOld(existing.id, existing.revision) : undefined];
    };
    void send().then(([r, leftover]) => {
      if (mine !== session) return;
      // 設好了：這一回之後再設（例如換條件的種類）是另一條，換一個 alertId。
      if (r.ok) newId = crypto.randomUUID();
      finish(r, leftover);
    }, () => { if (mine === session) say(rejectText(''), 'warn'); })
      .finally(() => { if (mine === session) { busy = false; submit.disabled = false; } });
  });

  const disarmRemove = () => {
    if (removeArmed) clearTimeout(removeArmed);
    removeArmed = undefined;
    remove.textContent = '刪除';
    remove.classList.remove('armed');
  };
  // 按兩次才刪：第一次變成「確定刪除」，3 秒沒按就變回來。
  remove.addEventListener('click', (e) => {
    const existing = editing ? deps.alerts.list().find((a) => a.id === editing) : undefined;
    if (!existing || busy) return;
    if (!removeArmed) {
      remove.textContent = '確定刪除';
      remove.classList.add('armed');
      removeArmed = setTimeout(disarmRemove, 3000);
      removeArmedAt = e.timeStamp;
      return;
    }
    // 連點兩下的第二下太快不算（💡 0.3 秒，和提醒面板一樣）
    if (e.timeStamp - removeArmedAt < 300) return;
    disarmRemove();
    busy = true;
    const mine = session;
    void deps.alerts.command({ op: 'delete', alertId: existing.id, revision: existing.revision })
      .then((r) => { if (mine !== session) return; if (r.ok || r.code === 'unknownAlert') dialog.close(); else say(rejectText(r.code), 'warn'); })
      .finally(() => { if (mine === session) busy = false; });
  });
  // 關掉就是這一回結束了：之後才到的回應丟掉。
  dialog.addEventListener('close', () => { session++; disarmRemove(); });

  return {
    element: dialog,
    open(id, alertId, price) {
      // 視窗開著時別的地方叫的（例如面板重新啟用被拒絕的回應晚到）：不換掉正在打的這一條（再審 4）。使用者自己點不到，視窗是 modal。
      if (dialog.open) return;
      session++;
      busy = false;
      submit.disabled = false;
      newId = crypto.randomUUID();
      disarmRemove();
      instrument = id;
      const info = deps.info(id);
      decimals = info?.priceDecimals ?? 2;
      rule = tickRule(info?.tickRule ?? 'tw-stock');
      const existing = alertId ? deps.alerts.list().find((a) => a.id === alertId) : undefined;
      const symbol = info?.symbol ?? id.split(':')[1] ?? id;
      title.textContent = `${existing ? '改提醒' : '設提醒'}：${symbol} ${shownName(info)}`.trim();
      dialog.setAttribute('aria-label', title.textContent);
      const q = deps.quote(id);
      const last = q?.last ?? q?.referencePrice;
      // 試撮的時段 last 是試撮價（報價面板也標「試撮」）
      now.textContent = last === undefined ? '目前沒有價格' : `${q?.last === undefined ? '參考價' : q.trial ? '試撮' : '成交'} ${formatPrice(last, decimals)}`;
      // 帶了價位（手機 K 線點右軸）：比現價低的是「跌到」
      const preset = !existing && price !== undefined && price > 0 ? alignPrice(rule, price) : undefined;
      condition.value = existing?.condition ?? (preset !== undefined && last !== undefined && preset < last ? 'price.lte' : 'price.gte');
      renderUnit();
      daily.checked = existing?.daily ?? false;
      const v = existing?.value ?? preset ?? defaultValue();
      if (v === undefined) value.value = ''; else show(v);
      remove.hidden = !existing;
      editing = existing?.id;
      resetFlow();
      renderDerived();
      if (existing) say(`目前：${describeCondition(existing, decimals, existing.level)}${existing.enabled ? '' : '（停用中，儲存後重新啟用）'}`);
      if (!dialog.open) dialog.showModal();
      if (isExtreme()) (deps.phone ? condition : choices.querySelector<HTMLButtonElement>('[aria-checked="true"]'))?.focus();
      else { value.focus(); value.select(); }
    },
    close: () => dialog.close(),
    dispose: () => dialog.remove(),
  };
}
