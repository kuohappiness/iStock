// 手機自選股頁最上面的群組列（docs/plans/ui-design.md〈手機版（談定的樣子）〉自選股頁，草稿 P09）：
// - 中間是目前的群組名稱（後面一個小 ▾），下面一排小圓點標出是第幾組；點名稱打開群組清單（index.ts 的 openGroups）。
// - 在這一列上左右滑換上一組、下一組：名稱和整份清單跟著手指走，放開時拖過 3 成或夠快就換過去，不然彈回；
//   第一組再往右、最後一組再往左只拉得動一點點（不繞圈）。在清單上左右滑是捲欄位，不換群組（使用者 2026-12-15 選的）。
// - 最左邊放大鏡：只查一檔、直接看個股頁，不加進群組（外殼的代號搜尋）；最右邊編輯圖示：加股票、刪除、排序、移到別組、管理群組。
// - 編輯時這一列換成「搜尋代號或名稱，加入自選股」與「完成」。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。純計算（換不換、圓點顯示哪幾個）另外匯出給測試。

/** 💡 拖過這一列寬度的幾成就換組。 */
export const SWIPE_RATIO = 0.3;
/** 💡 放開時手指每毫秒走多少像素以上算「夠快」（拖得短也換）。 */
export const SWIPE_SPEED = 0.5;
/** 💡 手指橫著走多少才算在拖（之前算點一下）。 */
const DRAG_SLOP = 8;
/** 💡 沒有上一組、下一組時，拉得動的比例。 */
const RUBBER = 0.25;
/** 💡 換過去的動畫多久（毫秒）。 */
const SLIDE_MS = 160;
/** 💡 小圓點最多畫幾個：群組多時只畫目前那一組附近的。 */
export const MAX_DOTS = 9;

/**
 * 放開手指時換不換：1 是下一組（往左拖）、-1 是上一組（往右拖）、0 是彈回。
 * dx 是拖了多少（往右為正）、speed 是放開前的速度（像素／毫秒，往右為正）、width 是這一列的寬。
 */
export function swipeOutcome(dx: number, speed: number, width: number, hasPrev: boolean, hasNext: boolean): -1 | 0 | 1 {
  const far = Math.abs(dx) >= width * SWIPE_RATIO;
  const fast = Math.abs(speed) >= SWIPE_SPEED && Math.sign(speed) === Math.sign(dx);
  if (!far && !fast) return 0;
  if (dx < 0) return hasNext ? 1 : 0;
  if (dx > 0) return hasPrev ? -1 : 0;
  return 0;
}

/** 小圓點畫第幾個到第幾個（不含 to）：最多 max 個，目前那一組盡量在中間。 */
export function dotWindow(count: number, index: number, max = MAX_DOTS): { from: number; to: number } {
  if (count <= max) return { from: 0, to: count };
  const from = Math.min(Math.max(0, index - Math.floor(max / 2)), count - max);
  return { from, to: from + max };
}

export interface GroupRowActions {
  /** 點名稱：打開群組清單。 */
  list(): void;
  /** 換到上一組（-1）或下一組（1）；換了回 true。 */
  step(dir: -1 | 1): boolean;
  /** 編輯圖示：進入編輯。 */
  edit(): void;
  /** 「完成」：離開編輯。 */
  done(): void;
  /** 放大鏡（只查一檔）與編輯時的「搜尋…加入」：外殼的代號搜尋；外殼沒給時是 undefined，按鈕不出現。 */
  search?: () => void;
  /** 跟著手指一起動的那幾塊（名稱以外，例如整份清單）。 */
  moving(): readonly HTMLElement[];
}

export interface GroupRow {
  readonly element: HTMLElement;
  /** 最右邊那一格：群組有自己的面板時（setOwned）讓給主程式放東西（PanelContext.mountGroup 的 corner）。 */
  readonly corner: HTMLElement;
  /** 這一組有自己的面板：沒有東西可以編輯，編輯圖示收起來、讓出那一格。 */
  setOwned(on: boolean): void;
  /** 群組名稱與第幾組（從 0 數）、共幾組。 */
  render(name: string, index: number, count: number): void;
  setEditing(on: boolean): void;
  dispose(): void;
}

const NS = 'http://www.w3.org/2000/svg';
const SEARCH_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5"/></svg>';
/** 方框加一支筆（不寫字、不加框；使用者 2026-12-15）。 */
const EDIT_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.75H6.25a2.5 2.5 0 0 0-2.5 2.5v11.5a2.5 2.5 0 0 0 2.5 2.5h11.5a2.5 2.5 0 0 0 2.5-2.5V12"/><path d="M18.3 3.2a1.95 1.95 0 0 1 2.75 2.75l-8.1 8.1-3.55 0.85 0.85-3.55z"/></svg>';

export function createGroupRow(actions: GroupRowActions): GroupRow {
  const element = document.createElement('div');
  element.className = 'wl-grow';
  // ---- 平常：放大鏡、名稱與圓點、編輯 ----
  const normal = document.createElement('div');
  normal.className = 'wl-grow-normal';
  const icon = (cls: string, label: string, svg: string) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `wl-grow-icon ${cls}`;
    b.setAttribute('aria-label', label);
    b.title = label;
    b.innerHTML = svg;
    return b;
  };
  const find = icon('wl-grow-search', '查一檔（看個股頁，不加入群組）', SEARCH_ICON);
  find.hidden = !actions.search;
  find.addEventListener('click', () => actions.search?.());
  const middle = document.createElement('div');
  middle.className = 'wl-grow-middle';
  const name = document.createElement('button');
  name.type = 'button';
  name.className = 'wl-grow-name';
  const nameText = document.createElement('span');
  nameText.className = 'wl-grow-text';
  const caret = document.createElementNS(NS, 'svg');
  caret.setAttribute('class', 'wl-grow-caret');
  caret.setAttribute('viewBox', '0 0 10 10');
  caret.setAttribute('aria-hidden', 'true');
  caret.innerHTML = '<path d="M1.5 3.2h7L5 7.4z"/>';
  name.append(nameText, caret);
  const dots = document.createElement('div');
  dots.className = 'wl-grow-dots';
  dots.setAttribute('aria-hidden', 'true');
  middle.append(name, dots);
  const edit = icon('wl-grow-edit', '編輯自選股', EDIT_ICON);
  edit.addEventListener('click', () => actions.edit());
  const corner = document.createElement('span');
  corner.className = 'wl-grow-corner';
  corner.hidden = true;
  normal.append(find, middle, edit, corner);
  // ---- 編輯時：搜尋加入、完成 ----
  const editing = document.createElement('div');
  editing.className = 'wl-grow-editing';
  editing.hidden = true;
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'wl-grow-add';
  add.innerHTML = `${SEARCH_ICON}<span>搜尋代號或名稱，加入自選股</span>`;
  add.hidden = !actions.search;
  add.addEventListener('click', () => actions.search?.());
  const done = document.createElement('button');
  done.type = 'button';
  done.className = 'wl-grow-done';
  done.textContent = '完成';
  done.addEventListener('click', () => actions.done());
  editing.append(add, done);
  element.append(normal, editing);

  let index = 0;
  let count = 0;
  let isEditing = false;

  // ---- 左右滑換群組 ----
  const motion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : undefined;
  let drag: { id: number; x0: number; y0: number; dx: number; on: boolean; t: number; x: number; speed: number } | undefined;
  /** 拖過了：放開時那一下不算點名稱。 */
  let swallowClick = false;
  let sliding = false;
  let disposed = false;
  const targets = () => [middle, ...actions.moving()];
  const place = (dx: number, animate: boolean) => {
    for (const el of targets()) {
      el.style.transition = animate && !motion?.matches ? `transform ${SLIDE_MS}ms ease-out` : '';
      el.style.transform = dx ? `translateX(${dx}px)` : '';
    }
  };
  const settle = () => new Promise<void>((done) => { if (motion?.matches) done(); else setTimeout(done, SLIDE_MS); });
  const onDown = (e: PointerEvent) => {
    if (isEditing || sliding || e.button !== 0 || (e.target as Element).closest('.wl-grow-icon, .wl-grow-corner')) return;
    drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, dx: 0, on: false, t: e.timeStamp, x: e.clientX, speed: 0 };
  };
  const onMove = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    // 滑鼠在列外放開（沒收到 pointerup）、沒按著又移回來：不算拖（審查 5）
    if (e.pointerType === 'mouse' && e.buttons === 0) { drag = undefined; if (element.classList.contains('dragging')) { element.classList.remove('dragging'); place(0, true); } return; }
    const dx = e.clientX - drag.x0;
    if (!drag.on) {
      if (Math.abs(dx) < DRAG_SLOP) return;
      // 比較像上下捲：不算
      if (Math.abs(e.clientY - drag.y0) > Math.abs(dx)) { drag = undefined; return; }
      drag.on = true;
      element.classList.add('dragging');
      try { element.setPointerCapture(e.pointerId); } catch { /* 拿不到也照樣跟著走 */ }
    }
    const dt = e.timeStamp - drag.t;
    if (dt > 0) drag.speed = (e.clientX - drag.x) / dt;
    drag.t = e.timeStamp;
    drag.x = e.clientX;
    const blocked = (dx > 0 && index <= 0) || (dx < 0 && index >= count - 1);
    drag.dx = blocked ? dx * RUBBER : dx;
    place(drag.dx, false);
  };
  const onUp = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = undefined;
    if (!d.on) return;
    element.classList.remove('dragging');
    swallowClick = true;
    setTimeout(() => { swallowClick = false; }, 0);
    // 手指停住一下才放開：不算快
    const speed = e.timeStamp - d.t > 80 ? 0 : d.speed;
    const dir = e.type === 'pointercancel' ? 0 : swipeOutcome(d.dx, speed, element.clientWidth || 1, index > 0, index < count - 1);
    if (!dir) { place(0, true); return; }
    void slide(dir);
  };
  /** 換過去：目前這一組滑出去，換成新的一組，從另一邊滑進來。 */
  const slide = async (dir: -1 | 1) => {
    sliding = true;
    const w = element.clientWidth || 1;
    place(-dir * w, true);
    await settle();
    if (disposed) return; // 滑的期間面板關掉了：不換（審查 5）
    const moved = actions.step(dir);
    place(moved ? dir * w : 0, false);
    // 讓新的位置先畫上去，再滑回中間
    void element.offsetWidth;
    place(0, true);
    await settle();
    for (const el of targets()) el.style.transition = '';
    sliding = false;
  };
  element.addEventListener('pointerdown', onDown);
  element.addEventListener('pointermove', onMove);
  element.addEventListener('pointerup', onUp);
  element.addEventListener('pointercancel', onUp);
  name.addEventListener('click', (e) => {
    if (swallowClick) { e.preventDefault(); return; }
    actions.list();
  });

  return {
    element,
    corner,
    setOwned(on) { edit.style.display = on ? 'none' : ''; corner.hidden = !on; },
    render(groupName, i, n) {
      index = i;
      count = n;
      if (nameText.textContent !== groupName) nameText.textContent = groupName;
      name.setAttribute('aria-label', `群組：${groupName}（第 ${i + 1} 組，共 ${n} 組），點了換群組`);
      const { from, to } = dotWindow(n, i);
      const want = n > 1 ? to - from : 0;
      while (dots.childElementCount < want) dots.append(document.createElement('i'));
      while (dots.childElementCount > want) dots.lastElementChild!.remove();
      for (let k = 0; k < want; k++) {
        const dot = dots.children[k] as HTMLElement;
        dot.classList.toggle('on', from + k === i);
        // 畫不下的那一頭，邊上的圓點小一點，看得出後面還有
        dot.classList.toggle('more', (k === 0 && from > 0) || (k === want - 1 && to < n));
      }
    },
    setEditing(on) {
      isEditing = on;
      normal.hidden = on;
      editing.hidden = !on;
      if (on) place(0, false);
    },
    dispose() {
      disposed = true;
      element.removeEventListener('pointerdown', onDown);
      element.removeEventListener('pointermove', onMove);
      element.removeEventListener('pointerup', onUp);
      element.removeEventListener('pointercancel', onUp);
      for (const el of targets()) { el.style.transform = ''; el.style.transition = ''; }
      element.remove();
    },
  };
}
