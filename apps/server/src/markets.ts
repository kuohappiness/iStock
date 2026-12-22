// 裝上市場規則（docs/plans/core-formats.md 4.1）：讀 modules/*/manifest.json 裡的 provides.markets，交給 @istock/model。
// 每個程式的進入點（伺服器、管理用的小工具、儲存的背景執行緒、測試）都要在別的 import 之前引用這一支：
// 背景執行緒有自己的一份記憶體，主程式裝過的不算。沒裝就用到時，@istock/model 會丟出錯誤。
// 說明書的格式由 pnpm check 在 CI 擋（用到 Zod），這裡只讀，不再查一次。
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { installMarkets } from '@istock/model';
import type { MarketRules } from '@istock/model';

const MODULES = new URL('../../../modules/', import.meta.url);

for (const name of readdirSync(MODULES).sort()) {
  const file = new URL(`${name}/manifest.json`, MODULES);
  if (!existsSync(file)) continue;
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as { provides?: { markets?: MarketRules[] } };
  installMarkets(manifest.provides?.markets ?? []);
}
