// 第 8 段的量測與 check-secrets 在 Linux（雲端與 CI）上的做法：讀 /proc。
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { MeasurePlatform, ProcessSample, Sampler } from '../types.ts';

/** /proc/<pid>/status 的 RssAnon（私人的常駐記憶體）、/proc/<pid>/stat 的 utime＋stime。 */
function linuxSampler(): Sampler {
  const tick = 100; // CLK_TCK：Linux 幾乎都是 100
  const read = (pid: number): { ppid: number; sample: ProcessSample } | undefined => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const anon = /RssAnon:\s+(\d+) kB/.exec(status)?.[1];
      return { ppid: Number(f[1]), sample: { pid, privateBytes: Number(anon ?? 0) * 1024, cpuMs: ((Number(f[11]) + Number(f[12])) * 1000) / tick } };
    } catch {
      return undefined;
    }
  };
  return {
    async sample(root) {
      const all = new Map<number, { ppid: number; sample: ProcessSample }>();
      for (const name of readdirSync('/proc')) {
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
  sampler: linuxSampler,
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
