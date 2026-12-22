/// <reference types="vite/client" />
// 裝上市場規則（docs/plans/core-formats.md 4.1）：模組的說明書打包時收進主程式，有 provides.markets 的都裝（和伺服器一樣，不看資料夾的名稱）。
// 要在別的程式之前執行（main.ts 裡排在 guard.ts 後面）：沒裝就用到時，標準資料模型（packages/model）會丟出錯誤。
import { installMarkets } from '@istock/sdk';
import type { MarketRules } from '@istock/sdk';

const manifests = import.meta.glob<{ provides: { markets?: MarketRules[] } }>('../../../modules/*/manifest.json', { eager: true, import: 'default' });
for (const manifest of Object.values(manifests)) installMarkets(manifest.provides.markets ?? []);
