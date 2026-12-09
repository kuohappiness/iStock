// 關於頁的頂端檢查在實機上量的數字（判斷在 top-check.ts，那邊不碰 DOM、單元測試讀得到）。
import type { TopFacts, TopHit } from './top-check.ts';

/** 頂端正中間往下 4 像素那一點，往上找第一個 fixed 或 sticky 的元素（WebKit 拿來補狀態列顏色的那一個）。 */
function topHit(): TopHit | null {
  let el = document.elementFromPoint(document.documentElement.clientWidth / 2, 4);
  while (el) {
    const s = getComputedStyle(el);
    if (s.position === 'fixed' || s.position === 'sticky') {
      const cls = [...el.classList].map((c) => `.${c}`).join('');
      return { strip: el.classList.contains('top-edge'), label: `${el.tagName.toLowerCase()}${cls}`, position: s.position, color: s.backgroundColor };
    }
    el = el.parentElement;
  }
  return null;
}

/** probe：高度是 env(safe-area-inset-top) 的元素（app.css 的 .sa-probe）。 */
export function readTopFacts(probe: HTMLElement): TopFacts {
  const nav = navigator as Navigator & { standalone?: boolean };
  return {
    standalone: matchMedia('(display-mode: standalone)').matches || nav.standalone === true,
    insetTop: Math.round(probe.getBoundingClientRect().height),
    innerHeight: window.innerHeight,
    screenHeight: screen.height,
    portrait: matchMedia('(orientation: portrait)').matches,
    statusBarStyle: document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.getAttribute('content') ?? null,
    hit: topHit(),
  };
}
