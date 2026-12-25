// 第 8 段的量測與 check-secrets 在 Linux（雲端與 CI）上的做法：讀 /proc。
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { MeasurePlatform, ProcessSample, Sampler } from '../types.ts';

/** 一頁幾個位元組：ARM 的主機可能是 16K 或 64K。讀 /proc/self/auxv 的 AT_PAGESZ（6）；讀不到回 undefined。 */
function readPageSize(proc: string): number | undefined {
  try {
    const words = new BigUint64Array(new Uint8Array(readFileSync(`${proc}/self/auxv`)).buffer);
    for (let i = 0; i + 1 < words.length; i += 2) if (words[i] === 6n) return Number(words[i + 1]) || undefined;
  } catch { /* 讀不到、或長度不對 */ }
  return undefined;
}

/**
 * /proc/<pid>/statm 的常駐減共用（私人的常駐記憶體；每一版核心都有，status 的 RssAnon 要 4.5 以上）、/proc/<pid>/stat 的 utime＋stime。
 * proc 給測試換成假的 /proc。
 */
export function linuxSampler(proc = '/proc'): Sampler {
  const tick = 100; // CLK_TCK：Linux 幾乎都是 100
  const pageSize = readPageSize(proc) ?? 0; // 不知道頁大小時記憶體寫 0，和讀不到數字時一樣
  const read = (pid: number): { ppid: number; sample: ProcessSample } | undefined => {
    try {
      const stat = readFileSync(`${proc}/${pid}/stat`, 'utf8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const pages = /^\d+ (\d+) (\d+) /.exec(readFileSync(`${proc}/${pid}/statm`, 'utf8'));
      // 兩個數字不是同一刻的，剛啟動的程序可能算出負的。
      const privatePages = pages ? Math.max(0, Number(pages[1]) - Number(pages[2])) : 0;
      return { ppid: Number(f[1]), sample: { pid, privateBytes: privatePages * pageSize, cpuMs: ((Number(f[11]) + Number(f[12])) * 1000) / tick } };
    } catch {
      return undefined;
    }
  };
  return {
    async sample(root) {
      const all = new Map<number, { ppid: number; sample: ProcessSample }>();
      for (const name of readdirSync(proc)) {
        if (!/^\d+$/.test(name)) continue;
        const r = read(Number(name));
        if (r) all.set(Number(name), r);
      }
      if (!all.has(root)) return undefined;
      const keep = new Set([root]);
      for (let changed = true; changed;) {
        changed = false;
        for (const [pid, r] of all) if (!keep.has(pid) && keep.has(r.ppid)) { keep.add(pid); changed = true; }
      }
      return { list: [...keep].map((pid) => all.get(pid)!.sample) };
    },
    close() {},
  };
}

export const linuxMeasure: MeasurePlatform = {
  sampler: () => linuxSampler(),
  historyDirs: () => [join(homedir(), '.local', 'share', 'powershell', 'PSReadLine')],
  appDataDirs: () => [join(homedir(), '.cache'), join(homedir(), '.config')],
  async commandLines() {
    try {
      const out: string[] = [];
      for (const name of readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) continue;
        try { out.push(readFileSync(`/proc/${name}/cmdline`, 'utf8').replaceAll('\0', ' ')); } catch { /* 程序已經結束 */ }
      }
      return out;
    } catch {
      return undefined;
    }
  },
};
