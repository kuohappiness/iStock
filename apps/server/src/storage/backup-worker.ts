// 備份的背景執行緒（docs/tasks/skeleton.md 3a 第 6 點「邊寫邊備份」）：每次備份開一個，做完就結束。
// 另開一條唯讀的連線做 VACUUM INTO：在一個讀取的交易裡複製，得到備份開始那一刻的一致的檔；WAL 模式下不擋寫入的背景執行緒，
// 也不和寫入的連線共用（兩個執行緒同時用同一條連線，SQLite 會出錯）。
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { errorInfo } from './protocol.ts';
import type { BackupInit, BackupResponse } from './protocol.ts';

const init = workerData as BackupInit;
const post = (message: BackupResponse) => parentPort!.postMessage(message);
let db: DatabaseSync | undefined;
try {
  db = new DatabaseSync(init.path, { readOnly: true });
  db.exec(`PRAGMA busy_timeout = ${Math.trunc(init.busyTimeoutMs)}`);
  db.prepare('VACUUM INTO ?').run(init.dest);
  post({ type: 'backup-done' });
} catch (error) {
  post({ type: 'backup-error', error: errorInfo(error) });
} finally {
  try { db?.close(); } catch { /* 已經關了 */ }
}
