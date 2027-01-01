// 算好的放著要一百多 MB（伺服器盤中的目標是 150 MB 以下，docs/decisions/D-013.md）：一陣子沒人問就關掉那個執行緒，有人問再用同一份帳務算一次（不到 1 秒）。
import { refused } from './refused.ts';
import type { Calculator } from './calculator.ts';
import type { AnalysisReply } from './worker.ts';

export interface Resting extends Calculator {
  /** 現在放掉了：要問就得先再算一次。 */
  resting(): boolean;
}
export interface RestingEvents {
  /** 再算不成，或算好之後自己壞掉。先叫，等著的才回 failed。 */
  dead(code: string): void;
  /** 再算的時候行情已經不一樣了（例如往回補了舊的日 K）：這是新的一份，交出去；先叫，等著的才回 stale。 */
  moved(calculator: Calculator, reply: AnalysisReply & { ok: true }): void;
}
/** first：剛算好的那一份。again：同一份帳務再算一次。正在回答的時候不關；最後一則答完之後才開始數 idleMs。 */
export function restWhenIdle(first: Calculator, again: () => Calculator, idleMs: number, on: RestingEvents): Resting {
  const before = first.ready;
  let now: Calculator | undefined = first;
  /** 這一份還能不能用。 */
  let usable: Promise<boolean> = before.then(() => true);
  let asking = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = () => {
    clearTimeout(timer);
    if (stopped) return;
    timer = setTimeout(() => { const old = now; now = undefined; void old?.stop(); }, idleMs);
    timer.unref();
  };
  const wake = (): Calculator => {
    const calculator = now = again();
    usable = Promise.all([before, calculator.ready]).then(([old, reply]) => {
      if (stopped) return true;
      if (!reply.ok || reply.status.state !== 'ok') { on.dead(reply.ok ? reply.status.state : reply.code); return true; }
      if (old.ok && old.market === reply.market) return true;
      now = undefined;
      stopped = true;
      on.moved(calculator, reply);
      return false;
    });
    return calculator;
  };
  const use = async <T>(ask: (calculator: Calculator) => Promise<T>, moved: T): Promise<T> => {
    if (stopped && !now) return moved;
    clearTimeout(timer);
    asking++;
    try {
      const calculator = now ?? wake();
      return await usable ? await ask(calculator) : moved;
    } finally { if (--asking === 0) wait(); }
  };
  wait();
  return {
    ready: before,
    resting: () => now === undefined,
    query: (query) => use((c) => c.query(query), refused('stale')),
    hasDividend: (account, instrument, day) => use((c) => c.hasDividend(account, instrument, day), undefined),
    async stop() { stopped = true; clearTimeout(timer); await now?.stop(); },
  };
}
