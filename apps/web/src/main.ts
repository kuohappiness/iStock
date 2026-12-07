// 網頁 App 的進入點（docs/tasks/skeleton.md 第 5 段）。白畫面保護（guard.ts）要第一個執行，所以排在最前面。
import { showFailure } from './guard.ts';
import './styles/tokens.css';
import './styles/app.css';
import './styles/themes/proposals.css';
import { boot } from './app.ts';
import { applySavedTheme } from './theme.ts';

applySavedTheme();

boot(document.getElementById('app')!).catch((error: unknown) => {
  console.error('開機失敗', error);
  showFailure('error');
});
