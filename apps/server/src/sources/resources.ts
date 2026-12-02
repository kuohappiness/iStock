// 第 8 段的資源量測（docs/tasks/skeleton.md 第 8 段〈量測〉、8-8）：每 10 秒取樣一次伺服器與它啟動的所有子程序
// （`shioaji`、保持清醒的 PowerShell）的私人工作集（工作管理員「記憶體」那一欄）與用掉的 CPU 時間，一行一筆附加到
// 資料夾的 measure/resources-<台北日期>.ndjson；istock-admin resources 讀它算最大值、平均、一個核心的百分比、p95，
// 閒著（沒有裝置連著）與有裝置在用分開算；盤中（08:30～13:45）兩筆之間超過 30 秒的空白就是電腦睡著了（8-8）。
// - Windows：開一個常駐的 PowerShell 取樣（每次另開一個會讓 CPU 的數字失真）；它自己是量測工具，不算進伺服器，
//   它的記憶體另外記一欄。Linux（雲端與 CI）：讀 /proc。
// - 只在給了 --measure 時開。
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const SAMPLE_MS = 10_000;
/** 盤中兩筆之間超過這麼久就算空白（8-8 的 💡 30 秒）。 */
export const GAP_MS = 30_000;

import type { ProcessSample, Sampler } from '../platform/index.ts';

export interface ResourceRow {
  /** 系統時鐘（epoch 毫秒） */
  t: number;
  /** 連著的裝置 */
  devices: number;
  server?: ProcessSample | undefined;
  shioaji?: ProcessSample | undefined;
  /** 其他子程序（保持清醒的 PowerShell 等）加總 */
  others: { count: number; privateBytes: number; cpuMs: number };
  /** 取樣用的 PowerShell 自己（Windows） */
  sampler?: number | undefined;
  /** 這一次取樣失敗（伺服器醒著，只是沒量到） */
  failed?: true;
}

export interface ResourceMonitorOptions {
  dir: string;
  /** 系統時鐘的台北日期（檔名）。 */
  today(): string;
  shioajiPid(): number | undefined;
  devices(): number;
  sampler: Sampler;
  intervalMs?: number;
}

/** 每 intervalMs 取樣一次，附加一行。回傳停掉的函式。 */
export function startResourceMonitor(options: ResourceMonitorOptions): { stop(): void; sampleNow(): Promise<void> } {
  const { sampler } = options;
  mkdirSync(options.dir, { recursive: true });
  let busy = false;
  const write = (row: ResourceRow) => {
    try { appendFileSync(join(options.dir, `resources-${options.today()}.ndjson`), `${JSON.stringify(row)}\n`); } catch { /* 磁碟滿之類：少一筆 */ }
  };
  const sampleNow = async () => {
    if (busy) return;
    busy = true;
    try {
      const got = await sampler.sample(process.pid);
      // 取樣失敗也寫一行：和睡著（沒有任何一行）分得開。
      if (!got) { write({ t: Date.now(), devices: options.devices(), others: { count: 0, privateBytes: 0, cpuMs: 0 }, failed: true }); return; }
      const shioaji = options.shioajiPid();
      const others = { count: 0, privateBytes: 0, cpuMs: 0 };
      let server: ProcessSample | undefined;
      let sj: ProcessSample | undefined;
      for (const p of got.list) {
        if (p.pid === process.pid) server = p;
        else if (p.pid === shioaji) sj = p;
        else { others.count++; others.privateBytes += p.privateBytes; others.cpuMs += p.cpuMs; }
      }
      write({ t: Date.now(), devices: options.devices(), server, shioaji: sj, others, sampler: got.samplerBytes });
    } catch {
      // 取樣器出錯不影響伺服器。
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => { void sampleNow(); }, options.intervalMs ?? SAMPLE_MS);
  timer.unref?.();
  void sampleNow();
  return { stop() { clearInterval(timer); sampler.close(); }, sampleNow };
}

export interface Stat { max: number; avg: number; n: number }
export interface ResourceSummary {
  samples: number;
  /** 取樣失敗的次數 */
  failed: number;
  /** 下面的記憶體與 CPU 只算盤中（08:30～13:45）；整天的另外記最大值（收盤後跑的工具會衝高） */
  allDayTotalMb: Stat | null;
  /** 閒著／有裝置在用 */
  periods: Record<'idle' | 'inUse', {
    samples: number;
    /** 伺服器＋shioaji＋其他子程序的私人工作集（MB） */
    totalMb: Stat | null;
    serverMb: Stat | null;
    shioajiMb: Stat | null;
    othersMb: Stat | null;
    /** 一個核心的百分比（兩筆之間用掉的 CPU 時間 ÷ 經過的時間）：平均與 p95 */
    cpuCorePct: { avg: number; p95: number } | null;
  }>;
  /** 整台電腦的百分比 = 一個核心的百分比 ÷ 核心數 */
  cores: number;
  samplerMb: Stat | null;
  /** 08:30～13:45（台北）之間超過 GAP_MS 的空白：個數與最長的秒數；那段時間的第一筆與最後一筆 */
  gaps: { count: number; longestSeconds: number; firstInSession: string | null; lastInSession: string | null };
}

const stat = (values: number[]): Stat | null => (values.length ? { max: Math.max(...values), avg: values.reduce((a, b) => a + b, 0) / values.length, n: values.length } : null);
const mb = (b: number) => b / 1024 / 1024;
const taipeiMinutes = (t: number) => { const d = new Date(t + 8 * 3_600_000); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const taipeiClock = (t: number) => new Date(t + 8 * 3_600_000).toISOString().slice(11, 19);

export function summarizeResources(rows: readonly ResourceRow[], cores: number): ResourceSummary {
  const empty = () => ({ samples: 0, totalMb: null, serverMb: null, shioajiMb: null, othersMb: null, cpuCorePct: null });
  const inSession = (r: ResourceRow) => { const m = taipeiMinutes(r.t); return m >= 8 * 60 + 30 && m <= 13 * 60 + 45; };
  const ok = rows.filter((r) => !r.failed);
  const out: ResourceSummary = { samples: rows.length, failed: rows.length - ok.length, allDayTotalMb: null, periods: { idle: empty(), inUse: empty() }, cores, samplerMb: stat(rows.flatMap((r) => (r.sampler ? [mb(r.sampler)] : []))), gaps: { count: 0, longestSeconds: 0, firstInSession: null, lastInSession: null } };
  const total = (r: ResourceRow) => (r.server?.privateBytes ?? 0) + (r.shioaji?.privateBytes ?? 0) + r.others.privateBytes;
  const cpu = (r: ResourceRow) => (r.server?.cpuMs ?? 0) + (r.shioaji?.cpuMs ?? 0) + r.others.cpuMs;
  out.allDayTotalMb = stat(ok.map((r) => mb(total(r))));
  const sessionOk = ok.filter(inSession);
  for (const key of ['idle', 'inUse'] as const) {
    const list = sessionOk.filter((r) => (key === 'idle' ? r.devices === 0 : r.devices > 0));
    const p = out.periods[key];
    p.samples = list.length;
    p.totalMb = stat(list.map((r) => mb(total(r))));
    p.serverMb = stat(list.flatMap((r) => (r.server ? [mb(r.server.privateBytes)] : [])));
    p.shioajiMb = stat(list.flatMap((r) => (r.shioaji ? [mb(r.shioaji.privateBytes)] : [])));
    p.othersMb = stat(list.flatMap((r) => (r.others.count ? [mb(r.others.privateBytes)] : [])));
  }
  // CPU：相鄰兩筆（同一種時段、CPU 時間沒有倒退：子程序重啟時會倒退，那一段不算）。
  const pcts: Record<'idle' | 'inUse', number[]> = { idle: [], inUse: [] };
  for (let i = 1; i < sessionOk.length; i++) {
    const a = sessionOk[i - 1]!;
    const b = sessionOk[i]!;
    const dt = b.t - a.t;
    const dc = cpu(b) - cpu(a);
    if (dt <= 0 || dc < 0 || dt > GAP_MS) continue;
    pcts[b.devices > 0 ? 'inUse' : 'idle'].push((dc / dt) * 100);
  }
  for (const key of ['idle', 'inUse'] as const) {
    const list = pcts[key].sort((x, y) => x - y);
    if (list.length) out.periods[key].cpuCorePct = { avg: list.reduce((x, y) => x + y, 0) / list.length, p95: list[Math.min(list.length - 1, Math.ceil(0.95 * list.length) - 1)]! };
  }
  const session = rows.filter(inSession);
  if (session.length) {
    out.gaps.firstInSession = taipeiClock(session[0]!.t);
    out.gaps.lastInSession = taipeiClock(session.at(-1)!.t);
  }
  for (let i = 1; i < session.length; i++) {
    const gap = session[i]!.t - session[i - 1]!.t;
    if (gap > GAP_MS) { out.gaps.count++; out.gaps.longestSeconds = Math.max(out.gaps.longestSeconds, Math.round(gap / 1000)); }
  }
  return out;
}
