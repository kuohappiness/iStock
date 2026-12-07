// 畫面掛上去之後，某一塊的程式載不起來（白畫面保護，docs/tasks/first-release-batch1.md 第 2 段第 3 點）：
// 在那一塊寫出錯誤與「重新載入」，不蓋掉其他的畫面。用自己的說法：瀏覽器的錯誤訊息帶完整的網址，不顯示。
export type LoadFailure = 'download' | 'start';

const TEXT: Record<LoadFailure, (what: string) => string> = {
  download: (what) => `${what}的程式下載失敗，可能是網路不穩或伺服器剛更新過。`,
  start: (what) => `${what}出了錯，沒辦法顯示。`,
};

/** 把 target 的內容換成錯誤與重新載入的按鈕。what 是給人看的名字，例如「這個面板」「看盤的版面」。 */
export function showLoadError(target: HTMLElement, kind: LoadFailure, what: string): void {
  const box = document.createElement('div');
  box.className = 'panel-error';
  box.setAttribute('role', 'alert');
  box.dataset.failure = kind;
  const text = document.createElement('p');
  text.textContent = TEXT[kind](what);
  const reload = document.createElement('button');
  reload.type = 'button';
  reload.textContent = '重新載入';
  reload.addEventListener('click', () => location.reload());
  box.append(text, reload);
  target.replaceChildren(box);
}
