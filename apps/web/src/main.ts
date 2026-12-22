// 網頁 App 的進入點（docs/tasks/skeleton.md 第 5 段）。白畫面保護（guard.ts）要第一個執行，所以排在最前面。
import { showFailure } from './guard.ts';
import './markets.ts';
import './styles/tokens.css';
import './styles/app.css';
import { boot } from './app.ts';
import { startAppearance } from './theme.ts';

// 外觀出錯（例如存檔、主題都讀不懂）不擋開機：畫面照 tokens.css 的預設。
try { startAppearance(); } catch (error) { console.error('外觀套用失敗', error); }

boot(document.getElementById('app')!).catch((error: unknown) => {
  console.error('開機失敗', error);
  showFailure('error');
});
