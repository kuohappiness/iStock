// 白畫面保護（docs/tasks/first-release-batch1.md 第 2 段第 3 點、Shioaji Pro 優化計畫 A6）。
// 外殼的程式載不起來時，畫面要看得到一段看得懂的錯誤與「重新載入」，不是一片白：
// 1. index.html 裡本來就有一塊錯誤畫面（#boot-error），樣式讓它等 💡 8 秒才出現。畫面掛上去（#app 有了內容）就藏起來，
//    所以主程式根本沒跑（瀏覽器太舊、主程式的檔下載失敗）、或開機卡住（例如 IndexedDB 一直不回應）都會看到它。
// 2. 主程式跑了，但畫面還沒掛上去就出錯（丟出沒接住的錯誤、開機的 Promise 失敗）：馬上秀出來，不等 8 秒。
// 3. 畫面已經掛上去之後的錯誤不蓋掉畫面；之後才掛上去的（出錯之後開機照樣走完），錯誤畫面也收回去。
//    某一塊的程式載不起來由那一塊自己寫（apps/web/src/load-error.ts）。
// 顯示的一律是自己的說法：瀏覽器的錯誤訊息常帶完整的網址（伺服器位址），也可能帶鑰匙，不顯示、也不放進畫面的任何地方。

const box = () => document.getElementById('boot-error');
const app = () => document.getElementById('app');
const mounted = () => (app()?.childElementCount ?? 0) > 0;

export type Failure = 'download' | 'error';

const TEXT: Record<Failure, string> = {
  download: '有一部分程式下載失敗。可能是網路不穩，或伺服器剛更新過。',
  error: '程式出了錯，畫面沒辦法顯示。',
};

/** 畫面還沒掛上去時出錯：馬上秀出錯誤畫面（自己的說法，不帶瀏覽器的錯誤訊息）。 */
export function showFailure(kind: Failure): void {
  if (mounted()) return;
  const el = box();
  if (!el) return;
  const text = el.querySelector('.boot-error-text');
  if (text) text.textContent = TEXT[kind];
  el.hidden = false;
  el.classList.add('boot-error-now');
}

/** 畫面掛上去了：錯誤畫面（還在等的、已經秀出來的）都藏起來，不再出現。 */
function hide(): void {
  box()?.setAttribute('hidden', '');
}

const target = app();
if (target) {
  if (mounted()) hide();
  else {
    const watcher = new MutationObserver(() => { if (mounted()) { watcher.disconnect(); hide(); } });
    watcher.observe(target, { childList: true });
  }
}

// 資源載入失敗（<script>、<link> 的 error 不會往上傳，要在捕獲階段接）與執行時沒接住的錯誤。
window.addEventListener('error', (event) => {
  const t = event.target;
  if (t instanceof HTMLScriptElement || t instanceof HTMLLinkElement) showFailure('download');
  else if (t === window || t === null) showFailure('error');
}, true);
window.addEventListener('unhandledrejection', () => showFailure('error'));
