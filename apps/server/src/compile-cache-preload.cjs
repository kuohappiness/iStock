'use strict';
// 服務的啟動參數用 --require 在 main.ts 之前載入：檢查參數 --compile-cache-dir 給的資料夾，能用就開 Node 的 compile cache
// （規則與理由在 compile-cache-rules.cjs）。一般的 JS，不必經過 Node 去掉型別的工具。
require('./compile-cache-rules.cjs').enable(process.argv.slice(2), process.env);
