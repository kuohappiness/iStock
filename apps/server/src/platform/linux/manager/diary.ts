// 主機上跑得好不好的紀錄（docs/tasks/linux-host.md 第 2 段的試跑、驗收）：每分鐘看一次伺服器的記憶體、CPU、回答要多久，
// K 線多快，
// 一小時收成一行存起來（/app/diary.ndjson，留 14 天）。每天過了午夜在記錄裡印到前一天為止的摘要：看容器的記錄就有。
// 只有數字，沒有內容、位址。伺服器關著的時候不算。
import { readFileSync } from 'node:fs';
import type { ProcessSample, Sampler } from '../../types.ts';
import { BAR_TIME_EDGES, within95 } from '../../../net/bar-times.ts';
import { parseObject, writeAtomic } from './files.ts';
import type { Supervisor } from './supervisor.ts';

const MB = 1024 * 1024;
const HOUR = 3_600_000;
/** 留幾行（14 天）。數行數、不看時鐘：開機時時鐘還不準，照時鐘刪會把好的全刪掉。 */
const KEEP = 14 * 24;
/** 台灣沒有日光節約時間。 */
const TAIPEI = 8 * HOUR;
const dayOf = (at: number) => new Date(at + TAIPEI).toISOString().slice(0, 10);
/** 這一天是不是平日的休市日。 */
export type Holiday = (day: string) => boolean;
/** 標星期與平日的休市日：不開盤的那幾天記憶體比較低，前後比較要拿開盤的日子比。 */
const weekday = (day: string) => '日一二三四五六'[new Date(day).getUTCDay()]!;

/** 一小時。 */
export interface HourRow {
  /** 這一小時從什麼時候開始（epoch 毫秒）。 */
  at: number;
  /** 看了幾次、其中幾次伺服器沒有回答。 */
  samples: number;
  silent: number;
  /** 記憶體（MB）的總和與最大。 */
  memorySum: number;
  memoryMax: number;
  /** 用掉的 CPU 時間與經過的時間。 */
  cpuMs: number;
  wallMs: number;
  /** 回答最久的一次（毫秒）。 */
  slowest: number;
  /** 伺服器自己結束、容器（管家）開起來的次數。 */
  crashes: number;
  boots: number;
  /** 問到幾次 K 線多快；準備好一整包要多久，每一段幾筆（net/bar-times.ts）。 */
  asked: number;
  bars: number[];
}

export interface Diary {
  /** 看一次。sample 是伺服器與它的子程序加起來；answerMs 是回答花多久，沒有回答是 undefined。 */
  look(sample: { pid: number; processes: readonly ProcessSample[]; answerMs: number | undefined; crashes: number }): void;
  /** 這個伺服器啟動到現在，K 線多久準備好的每一段各幾筆。 */
  bars(pid: number, counts: readonly number[]): void;
  /** 伺服器沒有在跑：不算，下一次的 CPU 從頭算。 */
  idle(crashes: number): void;
  /** 從頭記：之前的全部不要了。 */
  clear(): void;
  /** 管家要結束了：還沒存的存起來。 */
  close(crashes: number): void;
  /** 有紀錄的每一天一行；今天的寫「到現在」，平日的休市日標出來。 */
  summary(holiday?: Holiday): string[];
}

const empty = (at: number): HourRow => ({ at, samples: 0, silent: 0, memorySum: 0, memoryMax: 0, cpuMs: 0, wallMs: 0, slowest: 0, crashes: 0, boots: 0, asked: 0, bars: new Array<number>(BAR_TIME_EDGES.length + 1).fill(0) });
type NumberKey = Exclude<keyof HourRow, 'bars'>;
const NUMBERS = Object.keys(empty(0)).filter((key) => key !== 'bars') as NumberKey[];
const isRow = (row: HourRow | undefined): row is HourRow => row !== undefined && NUMBERS.every((key) => Number.isFinite(row[key]))
  && Array.isArray(row.bars) && row.bars.length === BAR_TIME_EDGES.length + 1 && row.bars.every(Number.isFinite);

/** tick 是只往前走的時間（毫秒），算經過多久用；now 只決定記在哪一小時：開機時系統的時鐘會被校正。 */
export function createDiary(file: string, now: () => number = Date.now, tick: () => number = () => performance.now()): Diary {
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { /* 第一次 */ }
  let rows = text.split('\n').map((line) => parseObject(line) as unknown as HourRow | undefined).filter(isRow);
  let last: { pid: number; at: number; cpuMs: number } | undefined;
  let lastBars: { pid: number; counts: readonly number[] } | undefined;
  let crashes = 0;
  let savedAt = tick();

  const save = () => {
    rows = rows.slice(-KEEP);
    // 少一段紀錄沒關係，不影響伺服器。
    try { writeAtomic(file, rows.map((row) => `${JSON.stringify(row)}\n`).join('')); } catch { /* 空間滿了 */ }
    savedAt = tick();
  };
  const current = () => {
    const at = Math.floor(now() / HOUR) * HOUR;
    let row = rows.find((one) => one.at === at);
    if (!row) rows.push(row = empty(at));
    return row;
  };
  const count = (total: number) => {
    const row = current();
    const more = Math.max(0, total - crashes);
    row.crashes += more;
    crashes = total;
    // 自己結束過馬上存：接下來管家自己也可能結束。
    if (more || tick() - savedAt >= 10 * 60_000) save();
    return row;
  };
  current().boots++;
  save();

  return {
    look({ pid, processes, answerMs, crashes: total }) {
      const row = count(total);
      const memory = processes.reduce((sum, one) => sum + one.privateBytes, 0) / MB;
      const cpuMs = processes.reduce((sum, one) => sum + one.cpuMs, 0);
      row.samples++;
      row.memorySum += memory;
      row.memoryMax = Math.max(row.memoryMax, memory);
      if (answerMs === undefined) row.silent++; else row.slowest = Math.max(row.slowest, answerMs);
      // 子程序結束會少掉它用過的；重開是另一個程序。那一段不算。
      const at = tick();
      if (last?.pid === pid && cpuMs >= last.cpuMs) { row.cpuMs += cpuMs - last.cpuMs; row.wallMs += at - last.at; }
      last = { pid, at, cpuMs };
    },
    bars(pid, counts) {
      const row = current();
      // 容器裡的程序編號很小，換一個伺服器可能剛好同號：有一段變少就是換過了。
      const before = lastBars;
      const same = before?.pid === pid && counts.every((n, i) => n >= before.counts[i]!);
      row.asked++;
      row.bars = row.bars.map((n, i) => n + counts[i]! - (same ? before.counts[i]! : 0));
      lastBars = { pid, counts };
    },
    idle(total) { count(total); last = undefined; },
    clear() { rows = []; last = lastBars = undefined; current().boots++; save(); },
    close(total) { count(total); save(); },
    summary(holiday = () => false) {
      const days = Map.groupBy(rows, (row) => dayOf(row.at));
      return [...days].map(([day, list]) => {
        const sum = (key: NumberKey) => list.reduce((total, row) => total + row[key], 0);
        const max = (key: NumberKey) => Math.max(...list.map((row) => row[key]));
        const samples = sum('samples');
        const head = `${day}（${weekday(day)}${holiday(day) ? '，休市' : ''}）${day === dayOf(now()) ? '（到現在）' : ''}`;
        const tail = `自己結束 ${sum('crashes')} 次、容器開過 ${sum('boots')} 次`;
        if (!samples) return `${head}：伺服器沒有在跑；${tail}`;
        const bars = empty(0).bars.map((_, i) => list.reduce((total, row) => total + row.bars[i]!, 0));
        const ms = within95(bars);
        const speed = !sum('asked') ? 'K 線多快沒有問到' : ms === undefined ? '沒有人打開 K 線' : `打開 K 線 ${bars.reduce((total, n) => total + n, 0)} 筆，95% 在 ${Number.isFinite(ms) ? `${ms} 毫秒內` : `${BAR_TIME_EDGES.at(-1)} 毫秒以上`}準備好`;
        const busiest = Math.max(...list.map((row) => (row.wallMs ? row.cpuMs / row.wallMs : 0)));
        return `${head}：開著約 ${(samples / 60).toFixed(1)} 小時；記憶體平均 ${Math.round(sum('memorySum') / samples)}、最高 ${Math.round(max('memoryMax'))} MB；`
          + `CPU 平均 ${(sum('wallMs') ? (sum('cpuMs') / sum('wallMs')) * 100 : 0).toFixed(1)}%、最忙的一小時 ${(busiest * 100).toFixed(1)}%（一個核心）；回答最久 ${Math.round(max('slowest'))} 毫秒、沒回答 ${sum('silent')} 次；${speed}；${tail}`;
      });
    },
  };
}

export interface KeepOptions {
  diary: Diary;
  server: Pick<Supervisor, 'state' | 'pid' | 'crashes'>;
  sampler: Sampler;
  /** 真的問伺服器一次，有沒有回答。 */
  answers(): Promise<boolean>;
  /** 問伺服器 K 線多快（net/bar-times.ts）。伺服器每問一次記一行，所以每看 10 次才問。 */
  barTimes(): Promise<readonly number[] | undefined>;
  /** 哪幾天是平日的休市日；要用才算。 */
  holidays(): Promise<Holiday>;
  log(text: string): void;
  everyMs: number;
  now?: () => number;
}

/** 每 everyMs 看一次；過了午夜印一次摘要。stop：不再看，還沒存的存起來；refresh：馬上問一次 K 線多快。 */
export function keepDiary({ diary, server, sampler, answers, barTimes, holidays, log, everyMs, now = Date.now }: KeepOptions): { stop(): void; refresh(): Promise<void> } {
  let day = dayOf(now());
  let busy = false;
  let looks = 0;
  const refresh = async () => {
    const { pid } = server;
    if (server.state !== 'running' || pid === undefined) return;
    const counts = await barTimes();
    if (counts && server.pid === pid) diary.bars(pid, counts);
  };
  const look = async () => {
    const { pid } = server;
    if (server.state !== 'running' || pid === undefined) { diary.idle(server.crashes); return; }
    const processes = await sampler.sample(pid);
    const asked = performance.now();
    const answered = await answers();
    const answerMs = answered ? performance.now() - asked : undefined;
    // 看到一半伺服器停了、換了一個：不算。
    if (server.state !== 'running' || server.pid !== pid || !processes) { diary.idle(server.crashes); return; }
    diary.look({ pid, processes: processes.list, answerMs, crashes: server.crashes });
    if (++looks % 10 === 0) await refresh();
  };
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void look().catch(() => undefined).then(async () => {
      busy = false;
      if (dayOf(now()) === day) return;
      day = dayOf(now());
      for (const line of diary.summary(await holidays())) if (!line.includes('（到現在）')) log(`摘要 ${line}`);
    }).catch(() => undefined);
  }, everyMs);
  timer.unref();
  return { stop() { clearInterval(timer); diary.close(server.crashes); }, refresh };
}
