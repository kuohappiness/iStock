// guard.mjs 在另一個程序跑的規則：從標準輸入讀 hook 的輸入，把要給 Gemini 的訊息（空字串是放行）寫成一個 JSON 字串印到標準輸出。
// 出錯時以非 0 結束，guard.mjs 會擋下。
import { hookMessage } from './gemini-rules.mjs';

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => { process.stdout.write(JSON.stringify(hookMessage(raw))); });
