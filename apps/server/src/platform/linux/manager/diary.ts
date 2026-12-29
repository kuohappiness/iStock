// 主機上跑得好不好的紀錄（docs/tasks/linux-host.md 第 2 段的試跑、驗收）：每分鐘看一次伺服器的記憶體、CPU、回答要多久，
// 一小時收成一行存起來（/app/diary.ndjson，留 14 天）。每天過了午夜在記錄裡印到前一天為止的摘要：看容器的記錄就有。
// 只有數字，沒有內容、位址。伺服器關著的時候不算。
import { readFileSync } from 'node:fs';
import type { ProcessSample, Sampler } from '../../types.ts';
import { parseObject, writeAtomic } from './files.ts';
import type { Supervisor } from './supervisor.ts';

const MB = 1024 * 1024;
const HOUR = 3_600_000;
const KEEP_MS = 14 * 24 * HOUR;
/** 台灣沒有日光節約時間。 */
const TAIPEI = 8 * HOUR;
const dayOf = (at: number) => new Date(at + TAIPEI).toISOString().slice(0, 10);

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
}

export interface Diary {
  /** 看一次。sample 是伺服器與它的子程序加起來；answerMs 是回答花多久，沒有回答是 undefined。 */
  look(sample: { pid: number; processes: readonly ProcessSample[]; answerMs: number | undefined; crashes: number }): void;
  /** 伺服器關著：不算，下一次的 CPU 從頭算。 */
  idle(crashes: number): void;
  /** 有紀錄的每一天一行；今天的寫「到現在」。 */
  summary(): string[];
}

const empty = (at: number): HourRow => ({ at, samples: 0, silent: 0, memorySum: 0, memoryMax: 0, cpuMs: 0, wallMs: 0, slowest: 0, crashes: 0, boots: 0 });
const KEYS = Object.keys(empty(0)) as (keyof HourRow)[];

export function createDiary(file: string, now: () => number = Date.now): Diary {
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { /* 第一次 */ }
  let rows = text.split('\n').map((line) => parseObject(line) as unknown as HourRow | undefined).filter((row): row is HourRow => row !== undefined && KEYS.every((key) => Number.isFinite(row[key])));
  let last: { pid: number; at: number; cpuMs: number } | undefined;
  let crashes = 0;
  let savedAt = 0;

  const save = () => {
    rows = rows.filter((row) => row.at > now() - KEEP_MS);
    // 少一段紀錄沒關係，不影響伺服器。
    try { writeAtomic(file, rows.map((row) => `${JSON.stringify(row)}\n`).join('')); } catch { /* 空間滿了 */ }
    savedAt = now();
  };
  const current = () => {
    const at = Math.floor(now() / HOUR) * HOUR;
    let row = rows.find((one) => one.at === at);
    if (!row) rows.push(row = empty(at));
    return row;
  };
  const count = (total: number) => {
    const row = current();
    row.crashes += Math.max(0, total - crashes);
    crashes = total;
    if (now() - savedAt >= 10 * 60_000) save();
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
      if (last?.pid === pid && cpuMs >= last.cpuMs && now() > last.at) { row.cpuMs += cpuMs - last.cpuMs; row.wallMs += now() - last.at; }
      last = { pid, at: now(), cpuMs };
    },
    idle(total) { count(total); last = undefined; },
    summary() {
      const days = Map.groupBy(rows, (row) => dayOf(row.at));
      return [...days].map(([day, list]) => {
        const sum = (key: keyof HourRow) => list.reduce((total, row) => total + row[key], 0);
        const max = (key: keyof HourRow) => Math.max(...list.map((row) => row[key]));
        const samples = sum('samples');
        const head = `${day}${day === dayOf(now()) ? '（到現在）' : ''}`;
        const tail = `自己結束 ${sum('crashes')} 次、容器開過 ${sum('boots')} 次`;
        if (!samples) return `${head}：伺服器沒有開；${tail}`;
        const busiest = Math.max(...list.map((row) => (row.wallMs ? row.cpuMs / row.wallMs : 0)));
        return `${head}：開著約 ${(samples / 60).toFixed(1)} 小時；記憶體平均 ${Math.round(sum('memorySum') / samples)}、最高 ${Math.round(max('memoryMax'))} MB；`
          + `CPU 平均 ${(sum('wallMs') ? (sum('cpuMs') / sum('wallMs')) * 100 : 0).toFixed(1)}%、最忙的一小時 ${(busiest * 100).toFixed(1)}%（一個核心）；回答最久 ${Math.round(max('slowest'))} 毫秒、沒回答 ${sum('silent')} 次；${tail}`;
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
  log(text: string): void;
  everyMs: number;
  now?: () => number;
}

/** 每 everyMs 看一次；過了午夜印一次摘要。回停掉的函式。 */
export function keepDiary({ diary, server, sampler, answers, log, everyMs, now = Date.now }: KeepOptions): () => void {
  let day = dayOf(now());
  let busy = false;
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
  };
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void look().catch(() => undefined).finally(() => {
      busy = false;
      if (dayOf(now()) === day) return;
      day = dayOf(now());
      for (const line of diary.summary()) if (!line.includes('（到現在）')) log(`摘要 ${line}`);
    });
  }, everyMs);
  timer.unref();
  return () => { clearInterval(timer); };
}
