// 白畫面保護（docs/tasks/first-release-batch1.md 第 2 段第 3 點、Shioaji Pro 優化計畫 A6）。
// 外殼的程式載不起來時，畫面要看得到一段看得懂的錯誤與「重新載入」，不是一片白：
// 1. 主程式根本沒跑（瀏覽器太舊看不懂、主程式的檔下載失敗）：index.html 裡本來就有一塊錯誤畫面（#boot-error），
//    樣式讓它等 💡 8 秒才出現；主程式一跑起來（這個檔是主程式第一個執行的）就把它藏起來。
// 2. 主程式跑了，但畫面還沒掛上去（#app 還是空的）就出錯：載入失敗、丟出沒接住的錯誤、開機的 Promise 失敗，馬上把那塊秀出來。
//    畫面已經掛上去之後的錯誤不蓋掉畫面（例如某個面板的模組下載失敗，那個面板自己寫出來，apps/web/src/layout/host.ts）。
// 顯示的一律是自己的說法：瀏覽器的錯誤訊息常帶完整的網址（伺服器位址），也可能帶鑰匙，不顯示、也不放進畫面的任何地方。

const box = () => document.getElementById('boot-error');
const appEmpty = () => (document.getElementById('app')?.childElementCount ?? 0) === 0;

export type Failure = 'download' | 'error';

const TEXT: Record<Failure, string> = {
  download: '有一部分程式下載失敗。可能是網路不穩，或伺服器剛更新過。',
  error: '程式出了錯，畫面沒辦法顯示。',
};

/** 畫面還沒掛上去時出錯：秀出錯誤畫面（自己的說法，不帶瀏覽器的錯誤訊息）。 */
export function showFailure(kind: Failure): void {
  if (!appEmpty()) return;
  const el = box();
  if (!el) return;
  const text = el.querySelector('.boot-error-text');
  if (text) text.textContent = TEXT[kind];
  el.hidden = false;
  el.classList.add('boot-error-now');
}

box()?.setAttribute('hidden', '');

// 資源載入失敗（<script>、<link> 的 error 不會往上傳，要在捕獲階段接）與執行時沒接住的錯誤。
window.addEventListener('error', (event) => {
  const target = event.target;
  if (target instanceof HTMLScriptElement || target instanceof HTMLLinkElement) showFailure('download');
  else if (target === window || target === null) showFailure('error');
}, true);
window.addEventListener('unhandledrejection', () => showFailure('error'));
