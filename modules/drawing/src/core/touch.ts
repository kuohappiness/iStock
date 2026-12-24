// 觸控的按鈕（畫線第 6 段，docs/tasks/drawing.md；設計 docs/plans/drawing.md 6.2、6.3；草稿 P11-O notes〈縮到 1180 寬〉）：
// - iPad 用手指或筆畫（沒接鍵盤）：選了工具時 K 線上緣出現「取消」「完成」兩顆 44 點高的按鈕（取消＝Esc：先丟畫到一半的、再放掉工具；
//   完成＝結束畫線、放掉工具，連點兩下鎖住的工具也結束；畫到一半、點還不夠的不存，終點要點下去才算）。滑鼠畫的不出現（電腦有鍵盤）。
// - 手機：點一下線選取，K 線下緣出現「隱藏」「刪除」；按了之後底部「已刪除 1 條　復原」（💡 10 秒，和到價提醒的刪除一樣），
//   復原就是這一檔的上一步。電腦與 iPad 的「刪除全部」用同一條先問「刪除 N 條線？　確定」，刪完再出現「復原」（畫線第 7 段，使用者 2026-12-18 選先問一次）。手機不能畫、不能拖（免得和左右滑換股、長按十字線、拖分隔改高度搶手勢）。
// 只用 DOM（按鈕），不碰畫布；線的文字不放進按鈕、提示。選取的小工具列（電腦、iPad）在 core/index.ts（第 5 段搬去 bar.ts）。

/** 💡 刪除、隱藏之後「復原」留多久（毫秒；和到價提醒的刪除一樣 10 秒）。 */
export const UNDO_MS = 10_000;

export interface TouchActions {
  /** 「完成」：結束畫線、放掉工具（畫到一半、點還不夠的不存）。 */
  done(): void;
  /** 「取消」：和 Esc 一樣。 */
  cancel(): void;
  /** 手機：隱藏、刪除選取中的那一條（回 false 是沒做，例如鎖定的不能刪）。 */
  hide(): boolean;
  remove(): boolean;
  /** 手機：選取中的那一條，右側的價格標不標（只有這台裝置）。 */
  togglePrice(): void;
  /** 復原上一步。 */
  undo(): void;
}

export interface TouchView {
  /** iPad：選了工具、上一下是手指或筆。 */
  drawing: boolean;
  /** 手機：選取中的那一條（undefined 是沒選）；locked 的不能刪；price 是右側的價格開著。 */
  phoneSelected: { locked: boolean; price: boolean } | undefined;
}

export interface TouchUi {
  render(view: TouchView): void;
  /** 換股、關掉圖：收掉「復原」（上一步是每一檔各自的）。 */
  clearUndo(): void;
  /** 底部出現「text　label」10 秒，按 label 做 run（預設「復原」上一步；「刪除全部」先問也用這條，畫線第 7 段）。 */
  offer(text: string, label?: string, run?: () => void): void;
  dispose(): void;
}

export function createTouchUi(overlay: HTMLElement, act: TouchActions): TouchUi {
  // 不放 title：觸控螢幕沒有滑鼠移上去的提示，按鈕的字就是說明（省程式大小，畫線模組 gzip ≤ 30 KB）
  const button = (cls: string, text: string, run: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = text;
    // 按在按鈕上不讓圖表收到（不拖圖、不出十字線），也不算點一下
    b.addEventListener('pointerdown', (e) => e.stopPropagation());
    b.addEventListener('click', (e) => { e.stopPropagation(); run(); });
    return b;
  };

  // iPad：取消、完成
  const pen = document.createElement('div');
  pen.className = 'dr-done';
  pen.hidden = true;
  const cancel = button('dr-done-cancel', '取消', () => act.cancel());
  const done = button('dr-done-ok', '完成', () => act.done());
  pen.append(cancel, done);

  // 手機：隱藏、刪除
  const phone = document.createElement('div');
  phone.className = 'dr-phone-bar';
  phone.hidden = true;
  const hide = button('dr-phone-hide', '隱藏', () => { if (act.hide()) offer('已隱藏 1 條'); });
  const remove = button('dr-phone-del', '刪除', () => { if (act.remove()) offer('已刪除 1 條'); });
  const price = button('dr-phone-price', '', () => act.togglePrice());
  phone.append(price, hide, remove);

  // 復原
  const undoBar = document.createElement('div');
  undoBar.className = 'dr-undo';
  undoBar.hidden = true;
  undoBar.setAttribute('role', 'status');
  const undoText = document.createElement('span');
  let run = act.undo;
  const undo = button('dr-undo-btn', '', () => { const f = run; clearUndo(); f(); });
  undoBar.append(undoText, undo);

  overlay.append(pen, phone, undoBar);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const clearUndo = () => {
    clearTimeout(timer);
    timer = undefined;
    undoBar.hidden = true;
  };
  const offer = (text: string, label = '復原', then = act.undo) => {
    clearTimeout(timer);
    undoText.textContent = text;
    undo.textContent = label;
    run = then;
    undoBar.hidden = false;
    timer = setTimeout(clearUndo, UNDO_MS);
  };

  return {
    render(view) {
      pen.hidden = !view.drawing;
      phone.hidden = !view.phoneSelected;
      price.textContent = view.phoneSelected?.price ? '收起價格' : '顯示價格';
      remove.disabled = !!view.phoneSelected?.locked;
      // 選了另一條：復原留著（還是這一檔的上一步），排到「隱藏／刪除」上面（style.css）
    },
    clearUndo,
    offer,
    dispose() {
      clearUndo();
      pen.remove();
      phone.remove();
      undoBar.remove();
    },
  };
}
