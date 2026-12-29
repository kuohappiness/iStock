// 測試用的「shioaji」：把自己的環境變數、參數與標準輸入收到的內容（讀到 EOF 為止）寫進最後一個參數指的檔，之後一直跑到被結束。
// 測試不經過環境變數給檔名（子程序的環境變數就是要測的東西）：檔名放在最後一個參數。
// 標準輸入沒有接管道（'ignore'）時馬上就是 EOF，stdin 記成空字串；fifo 是標準輸入是不是真的 FIFO。
import { fstatSync, renameSync, writeFileSync } from 'node:fs';

const file = process.argv.at(-1)!;
const fifo = fstatSync(0).isFIFO();
const chunks: Buffer[] = [];
process.stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
process.stdin.on('end', () => {
  // 先寫到旁邊再改名：測試看到檔就讀，直接寫的話可能讀到寫一半的（CI 上讀到空的 JSON）。
  writeFileSync(`${file}.tmp`, JSON.stringify({ env: process.env, args: process.argv.slice(2, -1), cwd: process.cwd(), stdin: Buffer.concat(chunks).toString('utf8'), fifo }));
  renameSync(`${file}.tmp`, file);
});
setInterval(() => {}, 1_000);
