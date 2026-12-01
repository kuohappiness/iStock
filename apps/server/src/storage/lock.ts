// 資料夾的鎖（docs/tasks/skeleton.md 3a 第 6 點）：同一個資料夾同時只讓一個伺服器用。兩個伺服器寫同一份檔會互相鎖住、
// 各自記一份查詢的帳（來源那邊會多查），所以第二個直接拒絕啟動。
// - 鎖是資料夾裡的 server.lock，內容只有程序的編號。開的時候用「不存在才建立」，已經有了就看那個程序還在不在：
//   不在了（例如被強制結束、斷電）就接手。
// - 同一個程序裡（測試）用記憶體記著哪幾個鎖是自己還拿著的：模擬被強制結束（kill）時放掉記錄、留下檔，和真的當掉一樣。
// - 已知的漏洞（都記在 backlog）：兩個伺服器同時發現同一個沒人用的舊鎖、同時接手時，可能兩個都啟動（機率很低）；
//   不正常結束之後，鎖檔裡的編號被作業系統給了別的程式，會被當成還有伺服器在用而拒絕啟動。拒絕的訊息寫出怎麼辦。
import { closeSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { StorageError } from './protocol.ts';

const LOCK_FILE = 'server.lock';
const held = new Set<string>();

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // 沒有權限送訊號：程序還在。
    return (error as { code?: string }).code === 'EPERM';
  }
}

export interface DirLock {
  /** 正常關機時放掉（刪掉鎖檔）。 */
  release(): void;
  /** 模擬被強制結束：放掉記錄、留下鎖檔。 */
  abandon(): void;
}

/** 拿資料夾的鎖；別的伺服器正在用時丟出 StorageError（code 是 LOCKED）。 */
export function lockDir(dir: string): DirLock {
  const path = join(dir, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      try { writeSync(fd, String(process.pid)); } finally { closeSync(fd); }
      held.add(path);
      let done = false;
      return {
        release() { if (done) return; done = true; held.delete(path); rmSync(path, { force: true }); },
        abandon() { done = true; held.delete(path); },
      };
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') throw error;
    }
    let pid = Number.NaN;
    try { pid = Number(readFileSync(path, 'utf8').trim()); } catch { /* 讀不到當成沒人用 */ }
    const inUse = pid === process.pid ? held.has(path) : alive(pid);
    if (inUse) {
      throw new StorageError({
        name: 'StorageError', code: 'LOCKED',
        message: `這個資料夾已經有一個伺服器在用（程序 ${pid}）；確定沒有別的伺服器在跑的話（例如上次斷電或被強制結束），刪掉資料夾裡的 ${LOCK_FILE} 再啟動`,
      });
    }
    rmSync(path, { force: true });
  }
  throw new StorageError({ name: 'StorageError', code: 'LOCKED', message: '拿不到資料夾的鎖' });
}
