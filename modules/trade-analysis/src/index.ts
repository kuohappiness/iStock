// 交易分析（docs/tasks/trade-analysis.md 第 4 段）：頂端「看盤｜交易分析」點了換成的那一整頁。數字都是伺服器算好的（context.account.analysis），
// 這裡只排版、畫圖、寫說明；查到的只放在記憶體，不寫 log、不存裝置。這個檔在 Node 也要載得了：最上層不碰 DOM。
import type { PageFactory } from '@istock/sdk';
import { createPage } from './page.ts';

export const pages: Record<string, PageFactory<HTMLElement>> = { 'trade-analysis': createPage };
