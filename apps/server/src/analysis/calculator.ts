// 一份算好的交易分析：開一個背景執行緒算（worker.ts），算成了就留著它回答，換了新的一份才關掉。
import { Worker } from 'node:worker_threads';
import { refused } from './refused.ts';
import type { AnalysisAnswer, AnalysisAsk, AnalysisJob, AnalysisReply } from './worker.ts';

export interface Calculator {
  /** 算完的結果；算不出來（還沒齊、出錯、太久）的執行緒已經關了。 */
  ready: Promise<AnalysisReply>;
  /** 問畫面的一則查詢，回 AnalysisReply 的 JSON。換掉了回 stale，壞了、太久回 failed。 */
  query(query: unknown): Promise<string>;
  /** 那個帳戶的那一檔、那天有沒有除息；換掉了、壞了是 undefined。 */
  hasDividend(account: string, instrument: string, day: string): Promise<boolean | undefined>;
  stop(): Promise<void>;
}
type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never;

/** onDead：算好之後自己壞掉（例如記憶體不夠），或一則算太久被關掉；在等著的那幾則回 failed 以前先叫。 */
export function startCalculator(job: AnalysisJob, timeouts: { compute: number; query: number }, onDead: (code: string) => void): Calculator {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { workerData: job });
  /** gone：之後問的一律回這個。 */
  let gone: 'stale' | 'failed' | undefined;
  let last = 0;
  const waiting = new Map<number, (answer: AnalysisAnswer['answer'] | undefined) => void>();
  const end = (why: 'stale' | 'failed') => {
    if (gone) return;
    gone = why;
    for (const done of waiting.values()) done(undefined);
    waiting.clear();
  };
  let finish: ((reply: AnalysisReply) => void) | undefined;
  const ready = new Promise<AnalysisReply>((resolve) => {
    const timer = setTimeout(() => finish?.({ ok: false, code: 'timeout' }), timeouts.compute);
    finish = (reply) => {
      finish = undefined;
      clearTimeout(timer);
      if (!reply.ok || reply.status.state !== 'ok') { end('failed'); void worker.terminate(); }
      resolve(reply);
    };
  });
  const dead = (code: string) => {
    if (finish) { finish({ ok: false, code }); return; }
    if (gone) return;
    onDead(code);
    end('failed');
    void worker.terminate();
  };
  worker.on('message', (message: AnalysisReply | AnalysisAnswer) => {
    if ('ok' in message) { finish?.(message); return; }
    const done = waiting.get(message.id);
    waiting.delete(message.id);
    done?.(message.answer);
  });
  worker.once('error', (error: Error) => dead(error.name));
  worker.once('exit', () => dead('exited'));
  const ask = (what: WithoutId<AnalysisAsk>) => new Promise<AnalysisAnswer['answer'] | undefined>((resolve) => {
    if (gone) { resolve(undefined); return; }
    const id = ++last;
    const timer = setTimeout(() => dead('timeout'), timeouts.query);
    waiting.set(id, (answer) => { clearTimeout(timer); resolve(answer); });
    worker.postMessage({ id, ...what } as AnalysisAsk);
  });
  return {
    ready,
    query: async (query) => { const answer = await ask({ query }); return typeof answer === 'string' ? answer : refused(gone ?? 'failed'); },
    hasDividend: async (account, instrument, day) => { const answer = await ask({ dividend: { account, instrument, day } }); return typeof answer === 'boolean' ? answer : undefined; },
    async stop() { end('stale'); await worker.terminate(); },
  };
}
