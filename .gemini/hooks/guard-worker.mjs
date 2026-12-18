// guard.mjs 在另一個執行緒跑的規則：收到 hook 的輸入，回傳要給 Gemini 的訊息（空字串是放行）。出錯時 guard.mjs 會收到 error 事件並擋下。
import { parentPort, workerData } from 'node:worker_threads';
import { hookMessage } from './gemini-rules.mjs';

parentPort.postMessage(hookMessage(String(workerData ?? '')));
