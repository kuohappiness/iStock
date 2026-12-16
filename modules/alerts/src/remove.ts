// 刪除提醒（草稿 P10，使用者 2026-12-15）：個股頁的「提醒」分頁與提醒頁共用。
// - 刪了不再問「確定刪除」：那幾條先藏起來，底部出現「已刪除 N 條　復原」，💡 10 秒內按復原就回來（什麼都還沒送）；
//   時間到、新的一次刪除、App 切到背景或離開這一頁時才真的送出刪除（和自選股移除的 10 秒復原同一套想法）。
//   送出時用那時候最新的版本號：10 秒內另一台改過的也照樣刪（使用者已經決定刪這一條）；另一台已經刪掉的（unknownAlert）算刪好了。
//   伺服器拒絕或離線送不出去的會再出現，底部那一條寫「有 N 條沒刪成功」幾秒，提醒頁的提示行另外寫原因。
// - 手指往左滑一條：右邊露出紅色「刪除」，點它刪；一口氣滑過寬度的 6 成直接刪。點別的地方收回。
// - 多選：標題列的「編輯」→ 每條前面出現勾選圈，點一條勾選；底部「刪除（N）」。
// 等著刪的放在模組這一層（兩個面板看到同一份：個股頁刪的，提醒頁也藏起來）。
// 這個檔在 Node 也要載得了：最上層不碰 DOM（document、window 只在函式裡用）。
import type { Alert, PanelContext } from '@istock/sdk';

/** 💡 刪了之後多久才真的送出。 */
export const UNDO_MS = 10_000;
/** 往左滑露出「刪除」的寬度（px），與一口氣直接刪的比例。 */
export const SWIPE_OPEN_PX = 64;
export const SWIPE_DELETE_RATIO = 0.6;

type Alerts = PanelContext['alerts'];
interface Batch { ids: string[]; alerts: Alerts; timer: ReturnType<typeof setTimeout>; onFail: ((code: string) => void) | undefined }
/** 沒刪成功的提示留幾毫秒。 */
export const FAIL_NOTICE_MS = 4000;

let batch: Batch | undefined;
/** 送出去、回應還沒到的（照樣藏著）。 */
const sending = new Set<string>();
const listeners = new Set<() => void>();
let flushHooked = false;
/** 最近一次送出沒刪成功的條數（底部那一條寫出來，幾秒後清掉）。 */
let failed = 0;
let failTimer: ReturnType<typeof setTimeout> | undefined;
const noteFailure = () => {
  failed += 1;
  clearTimeout(failTimer);
  failTimer = setTimeout(() => { failed = 0; changed(); }, FAIL_NOTICE_MS);
};
const changed = () => { for (const fn of [...listeners]) fn(); };

/** 這一條現在要藏起來（等著刪、或刪除送出去了還沒回應）。 */
export function hiddenAlert(id: string): boolean {
  return sending.has(id) || (batch?.ids.includes(id) ?? false);
}

/** 等著刪的這一批有幾條（復原的提示用）；沒有是 0。 */
export function pendingCount(): number { return batch?.ids.length ?? 0; }

/** 最近送出、沒刪成功的條數（幾秒後回到 0）。 */
export function failedCount(): number { return failed; }

export function onRemoveChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 刪掉這幾條：先藏起來，UNDO_MS 後送；上一批還在等的現在送。 */
export function removeAlerts(alerts: Alerts, ids: readonly string[], onFail?: (code: string) => void): void {
  if (!ids.length) return;
  flushRemovals();
  const timer = setTimeout(() => flushRemovals(), UNDO_MS);
  batch = { ids: [...ids], alerts, timer, onFail };
  if (!flushHooked && typeof document !== 'undefined') {
    flushHooked = true;
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushRemovals(); });
    window.addEventListener('pagehide', () => flushRemovals());
  }
  changed();
}

/** 復原這一批（還沒送才復原得了）。 */
export function undoRemoval(): boolean {
  if (!batch) return false;
  clearTimeout(batch.timer);
  batch = undefined;
  changed();
  return true;
}

/** 等著的這一批現在送（沒刪成功時告訴當初刪的那個面板）。 */
export function flushRemovals(): void {
  const b = batch;
  if (!b) return;
  clearTimeout(b.timer);
  batch = undefined;
  for (const id of b.ids) {
    const alert = b.alerts.list().find((a) => a.id === id);
    if (!alert) continue;
    sending.add(id);
    void b.alerts.command({ op: 'delete', alertId: id, revision: alert.revision })
      .then((r) => { if (!r.ok && r.code !== 'unknownAlert') { noteFailure(); b.onFail?.(r.code); } }, () => { noteFailure(); b.onFail?.('offline'); })
      .finally(() => { sending.delete(id); changed(); });
  }
  changed();
}

/** 底部的「已刪除 N 條　復原」。 */
export function createUndoBar(): { element: HTMLElement; dispose(): void } {
  const element = document.createElement('div');
  element.className = 'al-undo';
  element.setAttribute('role', 'status');
  const text = document.createElement('span');
  const undo = document.createElement('button');
  undo.type = 'button';
  undo.className = 'al-undo-btn';
  undo.textContent = '復原';
  undo.addEventListener('click', () => undoRemoval());
  element.append(text, undo);
  const render = () => {
    const n = pendingCount();
    const bad = failedCount();
    element.hidden = n === 0 && bad === 0;
    undo.hidden = n === 0;
    text.textContent = n ? `已刪除 ${n} 條` : bad ? `有 ${bad} 條沒刪成功，放回清單了` : '';
  };
  render();
  const off = onRemoveChange(render);
  return { element, dispose: () => { off(); element.remove(); } };
}

/**
 * 往左滑刪一條：list 裡每一列（li，data-alert 是哪一條）。列的內容跟著手指往左走，右邊露出紅色「刪除」。
 * 編輯中（多選）不滑。
 * hover（電腦版，使用者 2026-12-16）：滑鼠移到一列上，最右邊（狀態那一格）換成同一個「刪除」鈕，點一次就刪（不問，底部照樣可以復原）；
 * 點那一列其他地方照舊打開設定視窗。鈕在滑鼠移上去時才建立，看不看得到由樣式決定（style.css，只在有滑鼠的裝置）。
 */
export function attachSwipeDelete(list: HTMLElement, onDelete: (id: string) => void, editing: () => boolean, onSettle?: () => void, hover = false): () => void {
  let start: { x: number; y: number; li: HTMLElement } | undefined;
  let mode: 'swipe' | 'other' | undefined;
  let open: HTMLElement | undefined;
  const setDx = (li: HTMLElement, dx: number, animate: boolean) => {
    li.classList.toggle('al-swiping', !animate);
    // 刪除鈕只在列往左移開時看得到（停用的列半透明，平常不能從後面透出來）
    li.classList.toggle('al-del-shown', dx < 0);
    li.style.setProperty('--al-dx', `${dx}px`);
    // 收回原位：滑著時先不重建的那一列可以重畫了
    if (dx === 0 && animate) onSettle?.();
  };
  const ensureButton = (li: HTMLElement) => {
    let b = li.querySelector<HTMLButtonElement>(':scope > .al-swipe-del');
    if (!b) {
      b = document.createElement('button');
      b.type = 'button';
      b.className = 'al-swipe-del';
      b.textContent = '刪除';
      b.addEventListener('click', (e) => { e.stopPropagation(); const id = li.dataset.alert; close(); if (id) onDelete(id); });
      li.prepend(b);
    }
    return b;
  };
  const close = () => {
    if (!open) return;
    setDx(open, 0, true);
    open = undefined;
    document.removeEventListener('touchstart', onOutside, true);
  };
  const setOpen = (li: HTMLElement) => {
    open = li;
    document.addEventListener('touchstart', onOutside, { capture: true, passive: true });
  };
  /** 滑開之後點清單外面（「編輯」「＋ 新增」、別的分頁）也收回。 */
  const onOutside = (e: TouchEvent) => { if (open && !(e.target instanceof Node && open.contains(e.target))) close(); };
  /** 點滑開的那一列（刪除鈕以外）是收回，不打開設定視窗。 */
  const onClick = (e: MouseEvent) => {
    if (!open || !(e.target instanceof Element) || !open.contains(e.target) || e.target.closest('.al-swipe-del')) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  /** 手勢斷掉（系統取消、放上第二根手指）：回到原本的位置，不刪。 */
  const abort = () => {
    const s = start;
    start = undefined;
    if (mode === 'swipe' && s) setDx(s.li, open === s.li ? -SWIPE_OPEN_PX : 0, true);
    mode = undefined;
  };
  const onStart = (e: TouchEvent) => {
    const t = e.touches[0];
    const li = e.target instanceof Element ? e.target.closest<HTMLElement>('li[data-alert]') : null;
    // 滑到一半又放上一根手指（或上一次沒收到放開）：那一列先回原位
    if (mode === 'swipe') abort();
    if (open && (!li || li !== open)) close();
    start = t && li && e.touches.length === 1 && !editing() ? { x: t.clientX, y: t.clientY, li } : undefined;
    mode = undefined;
  };
  const onMove = (e: TouchEvent) => {
    const t = e.touches[0];
    if (!start || !t) return;
    if (e.touches.length > 1) { abort(); return; }
    const dx = t.clientX - start.x, dy = t.clientY - start.y;
    if (mode === undefined) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      mode = Math.abs(dy) < Math.abs(dx) ? 'swipe' : 'other';
      if (mode === 'swipe') ensureButton(start.li);
    }
    if (mode !== 'swipe') return;
    const base = open === start.li ? -SWIPE_OPEN_PX : 0;
    setDx(start.li, Math.min(0, base + dx), false);
  };
  const onEnd = (e: TouchEvent) => {
    const t = e.changedTouches[0];
    const s = start;
    start = undefined;
    if (mode !== 'swipe' || !s || !t) return;
    mode = undefined;
    const base = open === s.li ? -SWIPE_OPEN_PX : 0;
    const dx = Math.min(0, base + t.clientX - s.x);
    // 滑過之後放開的那一下點擊不算（不打開設定視窗）
    const swallow = (ev: Event) => { if (ev.target instanceof Element && ev.target.closest('.al-swipe-del')) return; ev.preventDefault(); ev.stopPropagation(); };
    s.li.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => s.li.removeEventListener('click', swallow, { capture: true }), 400);
    if (-dx >= s.li.offsetWidth * SWIPE_DELETE_RATIO) { if (open === s.li) close(); setDx(s.li, 0, true); const id = s.li.dataset.alert; if (id) onDelete(id); return; }
    if (-dx >= SWIPE_OPEN_PX / 2) { setDx(s.li, -SWIPE_OPEN_PX, true); if (open !== s.li) setOpen(s.li); return; }
    setDx(s.li, 0, true);
    if (open === s.li) close();
  };
  const onOver = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse' || editing()) return;
    const li = e.target instanceof Element ? e.target.closest<HTMLElement>('li[data-alert]') : null;
    if (li && list.contains(li)) ensureButton(li);
  };
  if (hover) list.addEventListener('pointerover', onOver);
  const passive = { passive: true } as const;
  list.addEventListener('touchstart', onStart, passive);
  list.addEventListener('touchmove', onMove, passive);
  list.addEventListener('touchend', onEnd, passive);
  list.addEventListener('touchcancel', abort, passive);
  list.addEventListener('click', onClick, true);
  return () => {
    list.removeEventListener('touchstart', onStart);
    list.removeEventListener('touchmove', onMove);
    list.removeEventListener('touchend', onEnd);
    list.removeEventListener('touchcancel', abort);
    list.removeEventListener('click', onClick, true);
    list.removeEventListener('pointerover', onOver);
    document.removeEventListener('touchstart', onOutside, true);
  };
}

export interface MultiSelect {
  /** 標題列的「編輯」按鈕（編輯中是「完成」）。 */
  readonly toggle: HTMLButtonElement;
  /** 底部「全選」與「刪除（N）」那一條。 */
  readonly bar: HTMLElement;
  editing(): boolean;
  /** 重畫清單之後叫：勾選圈與勾了哪幾條跟著畫。 */
  sync(): void;
  dispose(): void;
}

/** 多選刪除：rows() 是清單裡現在的每一列（li，data-alert）；root 加上 al-editing、清單加上 al-list-editing（樣式只看清單自己的，電腦版裡面還包著一份全部提醒）。 */
export function createMultiSelect(root: HTMLElement, list: HTMLElement, onDelete: (ids: string[]) => void): MultiSelect {
  let on = false;
  const picked = new Set<string>();
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'al-edit-toggle';
  const bar = document.createElement('div');
  bar.className = 'al-select-bar';
  const all = document.createElement('button');
  all.type = 'button';
  all.className = 'al-select-all';
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'al-select-delete';
  bar.append(all, del);
  const rows = () => [...list.querySelectorAll<HTMLElement>(':scope > li[data-alert]')].filter((li) => !li.hidden);
  const sync = () => {
    root.classList.toggle('al-editing', on);
    list.classList.toggle('al-list-editing', on);
    toggle.textContent = on ? '完成' : '編輯';
    bar.hidden = !on;
    const live = new Set(rows().map((li) => li.dataset.alert!));
    for (const id of [...picked]) if (!live.has(id)) picked.delete(id);
    for (const li of rows()) {
      let check = li.querySelector<HTMLElement>(':scope > .al-check');
      if (!check) { check = document.createElement('span'); check.className = 'al-check'; check.setAttribute('aria-hidden', 'true'); li.prepend(check); }
      li.classList.toggle('al-picked', picked.has(li.dataset.alert!));
      if (on) li.setAttribute('aria-selected', String(picked.has(li.dataset.alert!))); else li.removeAttribute('aria-selected');
    }
    all.textContent = picked.size && picked.size === live.size ? '全不選' : '全選';
    del.textContent = `刪除（${picked.size}）`;
    del.disabled = picked.size === 0;
    toggle.hidden = !on && live.size === 0;
  };
  toggle.addEventListener('click', () => { on = !on; picked.clear(); sync(); });
  all.addEventListener('click', () => {
    const ids = rows().map((li) => li.dataset.alert!);
    if (picked.size === ids.length) picked.clear(); else for (const id of ids) picked.add(id);
    sync();
  });
  del.addEventListener('click', () => { const ids = [...picked]; picked.clear(); on = false; sync(); onDelete(ids); });
  // 編輯中點一列是勾選（不打開設定視窗、不切股票）
  const onClick = (e: MouseEvent) => {
    if (!on) return;
    const li = e.target instanceof Element ? e.target.closest<HTMLElement>('li[data-alert]') : null;
    if (!li || !list.contains(li)) return;
    e.preventDefault();
    e.stopPropagation();
    const id = li.dataset.alert!;
    if (picked.has(id)) picked.delete(id); else picked.add(id);
    sync();
  };
  list.addEventListener('click', onClick, true);
  sync();
  return { toggle, bar, editing: () => on, sync, dispose: () => { list.removeEventListener('click', onClick, true); bar.remove(); toggle.remove(); } };
}
