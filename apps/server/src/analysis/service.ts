// 交易分析在伺服器這一端（docs/tasks/trade-analysis.md 第 3 段）：叫帳務讀、交給背景執行緒算（worker.ts）。
// 現在只有核對的指令 analysis-status：問一次算一次，算完就放掉。帳務資料庫只在讀的那一下打開，算的時候已經關了。
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { AdminError } from '../admin/channel.ts';
import type { AdminCommand } from '../admin/channel.ts';
import type { AccountingCollector } from '../accounting/collector.ts';
import type { Logger } from '../core/log.ts';
import { dailyThrough, eventsMissing, eventsSeen } from '../sources/exchange.ts';
import type { Storage } from '../storage/storage.ts';
import type { AnalysisStatus } from './status.ts';
import type { AnalysisJob, AnalysisReply } from './worker.ts';

export interface AnalysisOptions {
  source: Pick<AccountingCollector, 'facts'>;
  storage: Pick<Storage, 'getSetting'>;
  dataDir: string;
  /** 伺服器收的大盤指數：拿來認交易日。 */
  indexes(): string[];
  log: Logger;
  timeoutMs?: number | undefined;
}
export interface AnalysisService { commands: Record<string, AdminCommand>; close(): Promise<void> }

/** 💡 目標 3 秒；過了這麼久還沒算完就放棄。 */
const TIMEOUT_MS = 120_000;
const MEMORY_EVERY_MS = 50;
const BUSY_TIMEOUT_MS = 5_000;

export function createAnalysis(options: AnalysisOptions): AnalysisService {
  let running: Promise<AnalysisStatus> | undefined;
  let worker: Worker | undefined;
  let closed = false;

  const compute = (job: AnalysisJob) => new Promise<AnalysisReply>((resolve) => {
    const w = worker = new Worker(new URL('./worker.ts', import.meta.url), { workerData: job, transferList: [job.facts] });
    const done = (reply: AnalysisReply) => { clearTimeout(timer); void w.terminate(); resolve(reply); };
    const timer = setTimeout(() => done({ ok: false, code: 'timeout' }), options.timeoutMs ?? TIMEOUT_MS);
    w.once('message', done);
    w.once('error', (error: Error) => done({ ok: false, code: error.name }));
    w.once('exit', () => done({ ok: false, code: 'exited' }));
  });
  const status = async (): Promise<AnalysisStatus> => {
    const [prices = null, { through: actions = null }, missing] = await Promise.all([dailyThrough(options.storage), eventsSeen(options.storage), eventsMissing(options.storage)]);
    const sources = { prices, actions };
    const rss = process.memoryUsage.rss;
    const before = rss();
    let most = before;
    const memory = setInterval(() => { most = Math.max(most, rss()); }, MEMORY_EVERY_MS);
    const pauses = monitorEventLoopDelay({ resolution: 10 });
    pauses.enable();
    const started = performance.now();
    const since = () => Math.round((performance.now() - started) / 10) / 100;
    let reply;
    let readSeconds;
    try {
      const facts = await options.source.facts();
      readSeconds = since();
      if (!facts) return { state: 'noAccounts', sources };
      if (closed) throw new AdminError('伺服器正在停');
      reply = await compute({ facts, market: join(options.dataDir, 'market.sqlite'), indexes: options.indexes(), sources, missing, busyTimeoutMs: BUSY_TIMEOUT_MS });
      most = Math.max(most, rss());
    } finally { clearInterval(memory); pauses.disable(); }
    const seconds = since();
    if (!reply.ok) {
      options.log.warn('analysis.failed', { code: reply.code });
      throw new AdminError(`沒有算成（${reply.code}）`);
    }
    options.log.info('analysis.done', { state: reply.status.state, seconds });
    // 沒有停頓時還沒有樣本，max 是 0；resolution 本身的 10 毫秒扣掉。
    return { ...reply.status, cost: { seconds, readSeconds, memoryMB: Math.round((most - before) / 1024 / 1024), pauseMs: Math.max(0, Math.round(pauses.max / 1e6) - 10) } };
  };
  return {
    commands: { 'analysis-status': () => (running ??= status().finally(() => { running = undefined; })) },
    async close() { closed = true; await worker?.terminate(); await running?.catch(() => {}); },
  };
}
