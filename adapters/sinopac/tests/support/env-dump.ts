// 測試用的「shioaji」：把自己的環境變數與參數寫進 ISTOCK_TEST_DUMP 指的檔，之後一直跑到被結束。
// 測試不經過這個環境變數給檔名（子程序的環境變數就是要測的東西）：檔名放在最後一個參數。
import { renameSync, writeFileSync } from 'node:fs';

const file = process.argv.at(-1)!;
// 先寫到旁邊再改名：測試看到檔就讀，直接寫的話可能讀到寫一半的（CI 上讀到空的 JSON）。
writeFileSync(`${file}.tmp`, JSON.stringify({ env: process.env, args: process.argv.slice(2, -1), cwd: process.cwd() }));
renameSync(`${file}.tmp`, file);
setInterval(() => {}, 1_000);
