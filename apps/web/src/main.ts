// 網頁 App 的進入點（docs/tasks/skeleton.md 第 5 段）。
import './styles/tokens.css';
import './styles/app.css';
import { boot } from './app.ts';

void boot(document.getElementById('app')!);
