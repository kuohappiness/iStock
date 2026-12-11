// 要看盤區換到哪一頁（第一批 4d 審查 M4、S14）：點通知要看那一檔的個股頁、點提醒的標記要看提醒面板。
// 版面的程式是另外下載的、看盤區在別的頁面（設定、關於）時是藏起來的：記著要去的那一頁，版面建好、看盤區顯示了再去。
// 手機換到那一頁（底部快捷列也經過這裡）；桌面的自選股與個股就在面板上，不用動，提醒面板切到最上面。

export type BoardView = 'list' | 'stock' | 'alerts';

export interface BoardLayoutView {
  showList(): void;
  showStock(): void;
  showAlerts(): void;
}

export class BoardNav {
  #layout: BoardLayoutView | undefined;
  #pending: BoardView | undefined;
  #frame = 0;

  constructor() {
    // 換回看盤頁的那一刻畫面還沒把看盤區顯示出來：等下一個畫面再去。
    window.addEventListener('hashchange', () => this.#flush());
  }

  /** 版面建好了（null 是拿掉了）。 */
  attach(layout: BoardLayoutView | null): void {
    this.#layout = layout ?? undefined;
    this.#flush();
  }

  /** 換到那一頁：不在看盤頁就先回看盤頁。 */
  request(view: BoardView): void {
    this.#pending = view;
    // 不在看盤頁：先回看盤頁，等 hashchange（畫面把看盤區顯示出來）再換（再審 1）
    if ((location.hash || '#/') !== '#/') { location.hash = '#/'; return; }
    this.#flush();
  }

  #flush(): void {
    if (!this.#pending || !this.#layout || this.#frame || (location.hash || '#/') !== '#/') return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = 0;
      const view = this.#pending;
      const layout = this.#layout;
      if (!view || !layout || (location.hash || '#/') !== '#/') return;
      this.#pending = undefined;
      if (view === 'list') layout.showList(); else if (view === 'stock') layout.showStock(); else layout.showAlerts();
    });
  }
}
