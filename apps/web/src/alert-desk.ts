// 電腦版、iPad 的到價提示（docs/plans/ui-design.md〈電腦版（談定的樣子）〉；使用者 2026-12-29：原本在左下角不明顯、沒有聲音、要滑掉不方便）：
// 上方中間一張一張往下疊，最新的在最上面，跳出來時響一聲（alert-sound.ts）、邊框亮幾下；人不在這個視窗時標題會閃（alert-attention.ts）。
// - 關掉：點「×」，Esc 或「全部關閉」一次全關；iPad 也可以用手指左右滑掉。「查看」切到那一檔與「到價提醒」那一頁。
// - 💡 最多同時看到 3 張，其餘寫「還有 n 則」，關掉一張補一張。
// - 💡 人不在就一直留著：回到這個視窗、動了滑鼠或鍵盤才開始算 30 秒，時間到自己收起來（左下標籤的數字照樣留著）。
// - 開 App 之前就有的觸發不跳。
import type { AlertAccess, AlertEvent, InstrumentId, InstrumentInfo } from '@istock/sdk';
import { createAttention } from './alert-attention.ts';
import { attachSwipe, BELL, cardText, createCardText } from './alert-card.ts';
import { watchTriggers } from './alert-pick.ts';
import { playAlertSound, unlockAlertSound } from './alert-sound.ts';

export const MAX_CARDS = 3;
export const AFTER_ACTIVE_MS = 30_000;
/** 💡 清單自己動了（新的擠進來、到時間收掉）之後這麼久之內不收點擊：正要點的那一張被推走，不會關錯（毫秒）。 */
const GUARD_MS = 350;

export interface DeskAlertDeps {
  alerts: Pick<AlertAccess, 'events' | 'state' | 'onChange'>;
  info(id: InstrumentId): InstrumentInfo | undefined;
  /** 「查看」：切到那一檔與「到價提醒」那一頁。 */
  open(id: InstrumentId): void;
}

interface Card { element: HTMLElement; label: string; timer: ReturnType<typeof setTimeout> | undefined }

/** 正在打字：Esc 是取消那個框的。拉桿、勾選框、下拉選單不算。 */
const typing = (e: KeyboardEvent): boolean => e.isComposing
  || !!(e.target as Element | null)?.closest?.('input:not([type="checkbox"], [type="radio"], [type="range"], [type="color"], [type="button"]), textarea, [contenteditable="true"]');
const dialogOpen = (): boolean => !!document.querySelector('dialog[open]');
/** 開著的選單與展開的清單（收著的搜尋裡，輸入框也一直標著展開：看得到的才算）。 */
const isOpen = (el: Element): boolean => el.matches('[role="menu"], [aria-expanded="true"]') && el.getClientRects().length > 0;
const openThings = (): Element[] => [...document.querySelectorAll('[role="menu"], [aria-expanded="true"]')].filter(isOpen);

export function createDeskAlerts(deps: DeskAlertDeps): { element: HTMLElement; dispose(): void } {
  const root = document.createElement('div');
  root.className = 'alert-desk';
  root.hidden = true;
  const button = (cls: string, text: string) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = text;
    return b;
  };
  const foot = document.createElement('div');
  foot.className = 'ad-foot';
  const mute = document.createElement('span');
  mute.className = 'ad-mute';
  mute.textContent = '沒有出聲：打開 App 後要先點一下畫面，瀏覽器才准出聲';
  mute.hidden = true;
  const more = document.createElement('span');
  more.className = 'ad-more';
  const closeAll = button('ad-close-all', '全部關閉');
  foot.append(mute, more, closeAll);
  root.append(foot);

  /** 新的在前。 */
  let cards: Card[] = [];
  const visible = () => cards.slice(0, MAX_CARDS);
  const attention = createAttention();

  let movedAt = -Infinity;
  const guarded = (run: () => void) => () => { if (performance.now() - movedAt >= GUARD_MS) run(); };

  const sync = () => {
    cards.forEach((c, i) => {
      c.element.hidden = i >= MAX_CARDS;
      // 被擠到看不見的不算時間，補上來再重算
      if (c.element.hidden) { clearTimeout(c.timer); c.timer = undefined; }
    });
    const rest = cards.length - MAX_CARDS;
    more.textContent = rest > 0 ? `還有 ${rest} 則` : '';
    closeAll.hidden = cards.length < 2;
    if (!cards.length) mute.hidden = true;
    foot.hidden = closeAll.hidden && mute.hidden;
    root.hidden = !cards.length;
    attention.set(cards[0]?.label, cards.length);
    watchActivity(visible().some((c) => c.timer === undefined));
  };
  const drop = (gone: readonly Card[]) => {
    for (const c of gone) { clearTimeout(c.timer); c.element.remove(); }
    cards = cards.filter((c) => !gone.includes(c));
    sync();
  };

  const expire = (c: Card) => {
    // 這時人走了、或對話框蓋著：不收，等人回來再重算
    if (document.visibilityState !== 'visible' || dialogOpen()) { c.timer = undefined; sync(); return; }
    movedAt = performance.now();
    drop([c]);
  };

  // 看得到的提示裡有還沒開始算時間的，才聽滑鼠與鍵盤
  let watching = false;
  const onActive = () => {
    // 對話框開著時提示在暗幕底下、點不到：關掉再算
    if (document.visibilityState !== 'visible' || dialogOpen()) return;
    for (const c of visible()) c.timer ??= setTimeout(() => expire(c), AFTER_ACTIVE_MS);
    watchActivity(false);
  };
  const ACTIVITY = ['pointermove', 'pointerdown', 'wheel', 'keydown'] as const;
  function watchActivity(on: boolean): void {
    if (on === watching) return;
    watching = on;
    for (const name of ACTIVITY) {
      if (on) window.addEventListener(name, onActive, { capture: true, passive: true });
      else window.removeEventListener(name, onActive, true);
    }
  }

  const add = (e: AlertEvent) => {
    const what = cardText(e, deps.info(e.instrument!));
    const element = document.createElement('div');
    element.className = 'alert-toast-desk';
    element.setAttribute('role', 'alert');
    element.innerHTML = BELL;
    const text = createCardText();
    text.set(what);
    const view = button('at-view', '查看');
    view.setAttribute('aria-label', `查看 ${what.name}`);
    const close = button('at-close', '');
    close.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    close.title = '關閉（Esc 全部關閉）';
    close.setAttribute('aria-label', `關閉 ${what.name} 的提示`);
    element.append(text.element, view, close);
    const card: Card = { element, label: `${what.code || what.name} ${what.cond}`, timer: undefined };
    view.addEventListener('click', guarded(() => { drop([card]); deps.open(e.instrument!); }));
    close.addEventListener('click', guarded(() => drop([card])));
    attachSwipe(element, () => drop([card]), true);
    cards.unshift(card);
    root.prepend(element);
  };

  closeAll.addEventListener('click', guarded(() => drop(cards)));
  // 滑鼠點了不搶焦點：原本在自選股用上下鍵、在畫線的，關掉提示後接著用
  root.addEventListener('mousedown', (e) => e.preventDefault());
  // Esc 先給別人：按下去之前先記著開著什麼（capture），輪到這裡時有東西收起來了，這一下就是它的
  let before: Element[] = [];
  let taken = false;
  const beforeEscape = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !cards.length) return;
    taken = typing(e) || dialogOpen();
    before = openThings();
  };
  const onEscape = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && cards.length && !taken && !e.defaultPrevented && before.every((el) => el.isConnected && isOpen(el))) drop(cards);
  };
  window.addEventListener('keydown', beforeEscape, true);
  window.addEventListener('keydown', onEscape);

  const offUnlock = unlockAlertSound(() => { if (!mute.hidden) { mute.hidden = true; sync(); } });
  const off = watchTriggers(deps.alerts, (events) => {
    events.forEach(add);
    movedAt = performance.now();
    sync();
    void playAlertSound().then((r) => {
      if (r === 'quiet') return;
      mute.hidden = r !== 'blocked';
      sync();
    });
  });

  return {
    element: root,
    dispose: () => {
      off();
      offUnlock();
      drop(cards);
      attention.dispose();
      window.removeEventListener('keydown', beforeEscape, true);
      window.removeEventListener('keydown', onEscape);
      root.remove();
    },
  };
}
