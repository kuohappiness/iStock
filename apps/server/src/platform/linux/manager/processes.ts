// 容器裡還有哪些程序（docs/tasks/linux-host.md 3.3〈停止要停乾淨〉）：伺服器被強制結束時，它開的 shioaji 會變成孤兒，可能還登入著。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Entry { parent: number; state: string }

function entries(proc: string): Map<number, Entry> {
  const found = new Map<number, Entry>();
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name)) continue;
    try {
      // 名稱在括號裡、可以有空白與括號：從最後一個右括號之後讀。
      const [state, parent] = readFileSync(join(proc, name, 'stat'), 'utf8').split(') ').at(-1)!.split(' ');
      found.set(Number(name), { state: state!, parent: Number(parent) });
    } catch { /* 剛結束 */ }
  }
  return found;
}

/**
 * 第一個程序底下的全部程序，扣掉第一個程序自己、管家與管家要留的（keep）。
 * 從外面開的終端機（docker exec）是另一棵樹，父程序是 0，不算：使用者正在用它下指令。已經結束、等人收的（Z）也不算。
 */
export function strayProcesses(keep: ReadonlySet<number>, self = process.pid, proc = '/proc'): number[] {
  const all = entries(proc);
  const underInit = (pid: number) => {
    for (let current = pid, i = 0; i < 100; i++) {
      if (current === 1) return true;
      const parent = all.get(current)?.parent;
      if (!parent) return false;
      current = parent;
    }
    return false;
  };
  return [...all].filter(([pid, entry]) => pid !== 1 && pid !== self && !keep.has(pid) && entry.state !== 'Z' && underInit(pid)).map(([pid]) => pid);
}
