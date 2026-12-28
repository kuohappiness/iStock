// 今日走勢吸附到 K 線（docs/tasks/desktop-layout.md 第 6 段；docs/plans/ui-design.md〈今日走勢〉）：編輯版面時把今日走勢的標籤拖到
// K 線今天那根 K 棒右邊，亮出落點，放開就接在 K 棒與價格軸之間；從上緣的把手拖離，放到別的位置就又是自己的一塊。
// - 這裡只管落點與狀態：位置與座標由面板自己交出來（SDK 的 TodaySlot），不認得圖怎麼畫。
// - 接上的今日走勢不是 dockview 的一塊，記在 K 線那個面板的參數裡（snap），跟著版面存、每一套排法各記。
// - 有兩張 K 線時只接第一張（跟著連動群組的那一張）；已經接著時不再接第二個。
// - 接著時拖兩塊中間那一條改寬度（和左欄一樣不用解鎖、每台裝置各記），點兩下回到自動算的；記的是佔 K 線面板的比例（snapShare），
//   視窗變大變小照比例，拖離再接回來照舊。
// - K 線換到不接的週期（TodaySlot.fits，使用者 2026-12-28）：今日走勢放回接上之前的位置，換回來再接上。K 線那個面板照樣記著 snap，
//   另外記原本的位置（snapHome，home.ts）與放回去的那一塊的代號（snapAway，有這個就是現在放回去了）。放回去的那一塊被使用者關掉就不再接。
//   在不接的週期把今日走勢拖上來：叫 K 線把這個週期也勾起來（allow）。
// - 只認今日走勢這一種；別的面板拖到同一個地方照 dockview 原本的落點（並排、疊分頁）。
import type { DockviewApi, DockviewGroupPanel, IDockviewPanel } from 'dockview-core';
import type { PanelMenuItem, PanelTab, TodaySlot, TodayZone } from '@istock/sdk';
import { dragSize } from './divider.ts';
import type { MountedPanel } from './host.ts';
import { createTabMenu } from './menu.ts';
import { contains, dropDirection, dropRect } from './drop.ts';
import type { DropDirection, Rect } from './drop.ts';
import { readHome } from './home.ts';
import type { SnapHome } from './home.ts';

/** 可以接上去的面板種類。 */
export const SNAP = 'intraday';
/** 拖多遠才算拖（像素）。 */
const DRAG_START = 5;
export interface SnapDeps {
  api: DockviewApi;
  /** 面板的標題（說明書的短名字）。 */
  title: string;
  editing(): boolean;
  /** 把今日走勢掛進 target，照 slot 的座標畫。 */
  mount(target: HTMLElement, host: IDockviewPanel, slot: TodaySlot<HTMLElement>, tab: PanelTab): MountedPanel;
  /** 拿掉 dockview 裡原本的那一塊（不算使用者關掉），回傳它原本在哪裡。 */
  remove(panel: IDockviewPanel): SnapHome;
  /** 放回原本的位置（沒記、那裡已經沒有了就放進左下那組分頁），回傳那一塊的代號。 */
  putBack(host: IDockviewPanel, home: SnapHome | undefined): string;
  /** 拖離後放回版面。 */
  place(host: IDockviewPanel, group: DockviewGroupPanel, direction: DropDirection): void;
  /** 版面變了：重畫鎖定的樣子、存檔。 */
  changed(): void;
}

export interface Snap {
  /** 一張 K 線交出它讓得出來的那一塊（PanelContext.today）；存的版面裡接著的，這時接回去。 */
  offer(hostId: string, slot: TodaySlot<HTMLElement>): () => void;
  /** dockview 裡的一塊被使用者關掉了：是放回原位的那一塊的話，之後不再接上。 */
  closed(panelId: string): void;
  /** 拖到一半的作廢、落點收掉（鎖定版面時）。 */
  cancel(): void;
  dispose(): void;
}

interface Guest { panel: MountedPanel; menu: ReturnType<typeof createTabMenu>; frame: HTMLElement; stopResize(): void }

export function createSnap(deps: SnapDeps): Snap {
  const { api } = deps;
  const slots = new Map<string, TodaySlot<HTMLElement>>();
  const guests = new Map<string, Guest>();
  const paramsOf = (p: IDockviewPanel) => (p.params ?? {}) as { snap?: unknown; snapHome?: unknown; snapAway?: unknown };
  const snapOf = (p: IDockviewPanel) => paramsOf(p).snap;
  const forget = (p: IDockviewPanel) => p.api.updateParameters({ snap: undefined, snapHome: undefined, snapAway: undefined });
  const fits = (slot: TodaySlot<HTMLElement>) => slot.fits?.() ?? true;
  const shareOf = (p: IDockviewPanel) => {
    const share = (p.params as { snapShare?: unknown } | undefined)?.snapShare;
    return typeof share === 'number' && share > 0 && share < 1 ? share : undefined;
  };
  const fixedOf = (p: IDockviewPanel) => (p.params as { fixed?: unknown } | undefined)?.fixed;

  // 落點：和 dockview 的落點同一個樣子（app.css）
  const mark = document.createElement('div');
  mark.className = 'dock-snap-mark';
  mark.hidden = true;
  mark.setAttribute('aria-hidden', 'true');
  const markText = document.createElement('span');
  mark.append(markText);
  document.body.append(mark);
  const show = (r: Rect | undefined, text = '') => {
    mark.hidden = !r;
    if (!r) return;
    Object.assign(mark.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.right - r.left}px`, height: `${r.bottom - r.top}px` });
    markText.hidden = !text;
    if (markText.textContent !== text) markText.textContent = text;
  };

  const attach = (host: IDockviewPanel, slot: TodaySlot<HTMLElement>) => {
    if (guests.size) return;
    const frame = document.createElement('div');
    frame.className = 'dock-snap';
    const content = document.createElement('div');
    content.className = 'dock-snap-body';
    const bar = document.createElement('div');
    bar.className = 'dock-snap-bar';
    const grip = document.createElement('div');
    grip.className = 'dock-snap-grip';
    grip.textContent = deps.title;
    let items: readonly PanelMenuItem[] = [];
    const menu = createTabMenu(() => items);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'dock-snap-close';
    close.textContent = '✕';
    close.setAttribute('aria-label', `關閉${deps.title}`);
    close.addEventListener('click', () => { release(host); deps.changed(); });
    bar.append(grip, menu.element, close);
    frame.append(content, bar);
    slot.element.append(frame);
    slot.setShare?.(shareOf(host));
    slot.open(true);
    const stopResize = slot.setShare ? addEdge(frame, host, slot) : () => {};
    const tab: PanelTab = {
      setBadge: () => {},
      visible: () => host.api.isVisible,
      onVisibility: (listener) => { const d = host.api.onDidVisibilityChange((e) => listener(e.isVisible)); return () => d.dispose(); },
      setMenu: (next) => { items = next; menu.refresh(); },
    };
    guests.set(host.id, { panel: deps.mount(content, host, slot, tab), menu, frame, stopResize });
    grip.addEventListener('pointerdown', (e) => { if (deps.editing() && e.button === 0) drag(host, slot, grip, e); });
  };
  /** 兩塊中間那一條：拖了改寬度，放開才記。 */
  const addEdge = (frame: HTMLElement, host: IDockviewPanel, slot: TodaySlot<HTMLElement>): (() => void) => {
    const edge = document.createElement('div');
    edge.className = 'dock-snap-edge';
    edge.setAttribute('role', 'separator');
    edge.setAttribute('aria-orientation', 'vertical');
    edge.setAttribute('aria-label', `拖這裡調 K 線與${deps.title}的寬度，點兩下回到自動`);
    frame.append(edge);
    /** 這次拖完要記的（share 是 undefined：回到自動）。藏起來時量不到寬度，不算。 */
    let next: { share: number | undefined } | undefined;
    const drag = dragSize(edge, edge, {
      // full 是 K 線面板的寬度：拖的時候不會變
      side: () => {
        const share = slot.share?.();
        const size = slot.element.getBoundingClientRect().width;
        return share && size ? { axis: 'x' as const, at: 'end' as const, size, full: size / share } : undefined;
      },
      resize: (side, size) => {
        if (!slot.share?.()) return;
        slot.setShare?.(Math.max(0, size / side.full));
        next = { share: slot.share() };
      },
      reset: () => { slot.setShare?.(undefined); next = { share: undefined }; },
      done: () => {
        // 拖超過底線時，那一塊手上還是拖到的比例：換成記的這一個，視窗變大才和重新整理後一樣寬
        if (next) { slot.setShare?.(next.share); host.api.updateParameters({ snapShare: next.share }); }
        next = undefined;
      },
    });
    // 拖到一半用鍵盤打開設定、換到同一組的別頁：那一條離開畫面，不一定收得到放開。照藏起來之前的寬度記
    const seen = new ResizeObserver(() => { if (!edge.offsetWidth) drag.finish(); });
    seen.observe(edge);
    return () => { seen.disconnect(); drag.stop(); };
  };
  /** 收掉接著的（K 線關掉、拖離、按 ×）。 */
  const detach = (hostId: string) => {
    const guest = guests.get(hostId);
    if (!guest) return;
    stopDrag();
    guests.delete(hostId);
    guest.stopResize();
    guest.panel.dispose();
    guest.menu.dispose();
    guest.frame.remove();
    slots.get(hostId)?.open(false);
  };
  const release = (host: IDockviewPanel) => {
    detach(host.id);
    forget(host);
  };
  /** 接著今日走勢的那一張照它現在的週期接上，或放回原本的位置。 */
  const settle = (hostId: string) => {
    // dockview 正拖著標籤：這時拿走一塊，它放開時會找不到而丟錯。等放開再搬
    if (pulling) { waiting.add(hostId); return; }
    const host = api.getPanel(hostId);
    const slot = slots.get(hostId);
    if (!host || !slot || snapOf(host) !== SNAP) return;
    const { snapHome, snapAway } = paramsOf(host);
    const found = typeof snapAway === 'string' ? api.getPanel(snapAway) : undefined;
    const away = found?.api.component === SNAP ? found : undefined;
    if (fits(slot)) {
      if (guests.has(hostId)) return;
      host.api.updateParameters({ snapHome: away ? deps.remove(away) : readHome(snapHome), snapAway: undefined });
      attach(host, slot);
    } else {
      if (away) return;
      detach(hostId);
      host.api.updateParameters({ snapAway: deps.putBack(host, readHome(snapHome)) });
    }
    deps.changed();
  };

  // ── 拖上去：dockview 拖標籤時，游標在落點裡就換成自己的落點 ─────────────
  /** 接得上的那一張：第一張跟著連動群組的（都固定看一檔時是第一張）；一個版面只接一張，哪一張接著了就沒有。 */
  const target = (): { host: IDockviewPanel; slot: TodaySlot<HTMLElement>; zone: TodayZone } | undefined => {
    if (guests.size) return undefined;
    const hosts = api.panels.filter((p) => slots.has(p.id));
    const host = hosts.find((p) => fixedOf(p) === undefined) ?? hosts[0];
    if (!host) return undefined;
    const slot = slots.get(host.id)!;
    const zone = slot.zone();
    return zone && { host, slot, zone };
  };
  let dragged: IDockviewPanel | undefined;
  const over = (e: { clientX: number; clientY: number }) => {
    const t = dragged && target();
    return t && contains(t.zone, e.clientX, e.clientY) ? t : undefined;
  };
  const onMove = (e: PointerEvent) => { const t = over(e); show(t?.zone, t ? '接在今天的 K 棒右邊' : ''); };
  const stopTab = () => {
    dragged = undefined;
    show(undefined);
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', stopTab, true);
    window.removeEventListener('keydown', onEscape, true);
  };
  const onEscape = (e: KeyboardEvent) => { if (e.key === 'Escape') stopTab(); };
  const onUp = (e: PointerEvent) => {
    const t = over(e);
    const panel = dragged;
    stopTab();
    if (!t || !panel) return;
    // dockview 先收完自己的拖拉（它的落點在 onWillShowOverlay 擋掉了），再把那一塊換過去
    setTimeout(() => {
      if (!api.getPanel(panel.id) || !api.getPanel(t.host.id) || guests.size || !deps.editing()) return;
      for (const p of api.panels) if (p !== t.host && snapOf(p) === SNAP) forget(p);
      // 拖的是放回原位的那一塊：勾起這個週期就接回來（settle）；別的就換成接這一塊
      if (paramsOf(t.host).snapAway !== panel.id) t.host.api.updateParameters({ snap: SNAP, snapHome: deps.remove(panel), snapAway: undefined });
      if (!fits(t.slot)) t.slot.allow?.();
      settle(t.host.id);
      deps.changed();
    }, 0);
  };
  /** dockview 自己的拖拉：按 Esc 只收掉上面的落點，它要到放開才結束。 */
  let pulling = false;
  const waiting = new Set<string>();
  /** 拖著的那一根手指（或滑鼠）：別根手指點了又放開不算放開。 */
  let finger: number | undefined;
  const onRelease = (e: PointerEvent) => { if (finger === undefined || e.pointerId === finger) endPull(); };
  const endPull = () => {
    window.removeEventListener('pointerup', onRelease, true);
    window.removeEventListener('pointercancel', onRelease, true);
    pulling = false;
    const ids = [...waiting];
    waiting.clear();
    if (ids.length) setTimeout(() => { for (const id of ids) settle(id); }, 0);
  };
  const startPull = (e: { nativeEvent: Event }) => {
    pulling = true;
    finger = (e.nativeEvent as Partial<PointerEvent>).pointerId;
    window.addEventListener('pointerup', onRelease, true);
    window.addEventListener('pointercancel', onRelease, true);
  };
  const offDragGroup = api.onWillDragGroup(startPull);
  /** 原本的那一組沒有了：把記的位置拿掉。重新整理後 dockview 會重新編號，留著會認成別組。 */
  const offRemoveGroup = api.onDidRemoveGroup(() => queueMicrotask(() => {
    for (const p of api.panels) {
      if (snapOf(p) !== SNAP) continue;
      const home = readHome(paramsOf(p).snapHome);
      const group = home?.group ?? home?.beside?.group;
      if (home && group !== undefined && !api.getGroup(group)) { p.api.updateParameters({ snapHome: { id: home.id } }); deps.changed(); }
    }
  }));
  const offDrag = api.onWillDragPanel((e) => {
    startPull(e);
    if (e.panel.api.component !== SNAP) return;
    stopTab();
    dragged = e.panel;
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', stopTab, true);
    window.addEventListener('keydown', onEscape, true);
  });
  const offOverlay = api.onWillShowOverlay((e) => { if (over(e.nativeEvent as unknown as PointerEvent)) e.preventDefault(); });

  // ── 拖離：從把手拖出去，指到哪一塊就照 dockview 的規則並排或疊分頁 ────────
  let stopDrag = () => {};
  function drag(host: IDockviewPanel, slot: TodaySlot<HTMLElement>, grip: HTMLElement, start: PointerEvent) {
    stopDrag();
    start.preventDefault();
    grip.setPointerCapture(start.pointerId);
    let moving = false;
    let drop: { group: DockviewGroupPanel; direction: DropDirection } | undefined;
    const find = (x: number, y: number) => {
      const zone = slot.zone();
      if (zone && contains(zone, x, y)) return undefined;
      for (const group of api.groups) {
        const r = group.element.getBoundingClientRect();
        if (!r.width || !r.height || !contains(r, x, y)) continue;
        const header = group.header.hidden ? 0 : group.element.querySelector('.dv-tabs-and-actions-container')?.getBoundingClientRect().height ?? 0;
        const direction = dropDirection(r, x, y, header);
        return { group, direction, rect: dropRect(r, direction) };
      }
      return undefined;
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== start.pointerId) return;
      if (!moving && Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY) < DRAG_START) return;
      moving = true;
      const found = find(e.clientX, e.clientY);
      drop = found;
      show(found?.rect);
    };
    const end = (e: PointerEvent) => {
      if (e.pointerId !== start.pointerId) return;
      const to = moving ? drop : undefined;
      stopDrag();
      if (!to || !deps.editing()) return;
      release(host);
      deps.place(host, to.group, to.direction);
      deps.changed();
    };
    // 拖到一半，指著的那一塊被關掉（鍵盤）：落點跟著收掉，放開時還接著
    const offGroup = api.onDidRemoveGroup((group) => { if (drop?.group === group) { drop = undefined; show(undefined); } });
    // 用鍵盤換到同一組的別頁：把手跟著 K 線離開畫面，收不到放開
    const offVisible = host.api.onDidVisibilityChange((e) => { if (!e.isVisible) stopDrag(); });
    const cancel = (e: PointerEvent) => { if (e.pointerId === start.pointerId) stopDrag(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); stopDrag(); } };
    stopDrag = () => {
      stopDrag = () => {};
      show(undefined);
      offGroup.dispose();
      offVisible.dispose();
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', end);
      grip.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key, true);
      if (grip.hasPointerCapture(start.pointerId)) grip.releasePointerCapture(start.pointerId);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key, true);
  }

  return {
    offer(hostId, slot) {
      const host = api.getPanel(hostId);
      if (host && snapOf(host) === SNAP) {
        // 存檔裡不只一張記著接著：只接第一張，別張的記號拿掉（不然關掉它時會多補一份）
        if ([...slots.keys()].some((id) => { const p = id === hostId ? undefined : api.getPanel(id); return p && snapOf(p) === SNAP; })) forget(host);
        else if (fits(slot) && paramsOf(host).snapAway === undefined) attach(host, slot);
        // 存的時候和現在的週期不一樣（例如另一個方向換過週期、更新前就接著）：等這一輪做完、版面讀好了再搬
        else queueMicrotask(() => settle(hostId));
      }
      slots.set(hostId, slot);
      const offFits = slot.onFits?.(() => settle(hostId));
      return () => {
        offFits?.();
        if (slots.get(hostId) !== slot) return;
        detach(hostId);
        slots.delete(hostId);
      };
    },
    closed(panelId) { for (const p of api.panels) if (snapOf(p) === SNAP && paramsOf(p).snapAway === panelId) forget(p); },
    cancel() { stopTab(); stopDrag(); },
    dispose() {
      stopTab();
      stopDrag();
      endPull();
      offDrag.dispose();
      offDragGroup.dispose();
      offRemoveGroup.dispose();
      offOverlay.dispose();
      for (const id of [...guests.keys()]) detach(id);
      mark.remove();
    },
  };
}
