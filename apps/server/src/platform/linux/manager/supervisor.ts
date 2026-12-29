// 管家開關伺服器（docs/tasks/linux-host.md 3.3）：開起來、看它好了沒、自己結束了就再開（間隔慢慢拉長），停的時候停乾淨。
// 「停乾淨」是指伺服器底下的程序（shioaji）也都不在了：還有東西清不掉時不說「已停止」，回 'stuck'，由外面結束整個容器。
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

export type ServerState = 'off' | 'starting' | 'running' | 'stopping' | 'waiting';

/** 真的跑的時候用的時間（測試給短的）。stopMs 加兩次 strayMs 要在容器停止的時限內：compose 檔的 stop_grace_period。 */
export const TIMES = {
  stopMs: 60_000, strayMs: 10_000, backoffMs: [2_000, 5_000, 15_000, 30_000, 60_000] as readonly number[], steadyMs: 10 * 60_000, pollMs: 500,
  watchMs: 30_000, silentMax: 5,
};

export interface SupervisorOptions {
  file: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** 伺服器能不能服務了。 */
  healthy(): Promise<boolean>;
  /** 伺服器以外還有哪些程序（processes.ts）。 */
  strays(): number[];
  kill?(pid: number, signal: NodeJS.Signals): void;
  log(text: string): void;
  /** 清不掉的程序：外面要結束整個容器。 */
  onStuck(): void;
  /** 停止時等伺服器寫完資料庫多久，再來才強制結束。 */
  stopMs: number;
  /** 孤兒程序：先請它結束等多久、強制結束後再等多久。 */
  strayMs: number;
  /** 自己結束之後隔多久再開，一次比一次久。 */
  backoffMs: readonly number[];
  /** 跑超過這麼久才結束的，間隔從頭算。 */
  steadyMs: number;
  pollMs: number;
  /** 開好之後隔多久真的問一次，連續幾次沒回答就當成卡住、重開。盤中忙的時候會慢，但不會每一次都沒回答。 */
  watchMs: number;
  silentMax: number;
}

export interface Supervisor {
  readonly state: ServerState;
  readonly pid: number | undefined;
  /** 自己結束（不是我們叫它停）的次數。 */
  readonly crashes: number;
  /** 這次開起來是什麼時候（epoch 毫秒）。 */
  readonly since: number | undefined;
  start(): void;
  /** 停好了是 'stopped'；還有清不掉的程序是 'stuck'。同時叫好幾次是同一次。 */
  stop(): Promise<'stopped' | 'stuck'>;
}

const nap = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

export function createSupervisor(options: SupervisorOptions): Supervisor {
  const { log, stopMs, strayMs, backoffMs, steadyMs, pollMs, watchMs, silentMax } = options;
  const kill = options.kill ?? ((pid, signal) => { try { process.kill(pid, signal); } catch { /* 剛結束 */ } });
  let state: ServerState = 'off';
  let child: ChildProcess | undefined;
  /** 已經請它結束的那一個。 */
  let ending: ChildProcess | undefined;
  let exited: Promise<void> = Promise.resolve();
  let since: number | undefined;
  let crashes = 0;
  let inRow = 0;
  let retry: NodeJS.Timeout | undefined;
  let stopping: Promise<'stopped' | 'stuck'> | undefined;

  /** 伺服器結束之後，它留下的程序也要清掉；清完才回 true。 */
  async function clearStrays(): Promise<boolean> {
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      const left = options.strays();
      if (!left.length) return true;
      log(`伺服器結束了，還有 ${left.length} 個程序，${signal === 'SIGTERM' ? '請它們結束' : '強制結束'}`);
      for (const pid of left) kill(pid, signal);
      for (const end = performance.now() + strayMs; performance.now() < end;) {
        await nap(Math.min(pollMs, 100));
        if (!options.strays().length) return true;
      }
    }
    return !options.strays().length;
  }

  function launch(): void {
    state = 'starting';
    since = Date.now();
    const started = performance.now();
    const running = spawn(options.file, options.args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ['ignore', 'inherit', 'inherit'] });
    child = running;
    exited = new Promise((resolve) => {
      let over = false;
      const end = (how: string) => {
        if (over) return;
        over = true;
        child = undefined;
        since = undefined;
        resolve();
        if (stopping) return;
        void crashed(how, performance.now() - started);
      };
      running.once('error', (error) => end(`開不起來：${(error as NodeJS.ErrnoException).code ?? '不明的錯誤'}`));
      running.once('exit', (code, signal) => end(signal ? `被 ${signal} 結束` : `結束代碼 ${code}`));
    });
    void (async () => {
      while (child === running && state === 'starting') {
        if (await options.healthy().catch(() => false)) {
          if (child !== running || state !== 'starting') return;
          state = 'running';
          log(`伺服器好了，花 ${Math.round((performance.now() - started) / 1000)} 秒`);
          watch(running);
          return;
        }
        await nap(pollMs);
      }
    })();
  }

  /** 卡住的伺服器不會自己結束（例如主執行緒停住）：連續幾次沒回答就結束它，接著照自己結束的處理（清掉留下的程序、再開）。 */
  function watch(running: ChildProcess): void {
    let silent = 0;
    const timer = setInterval(() => {
      void options.healthy().catch(() => false).then((answered) => {
        if (child !== running || state !== 'running') { clearInterval(timer); return; }
        silent = answered ? 0 : silent + 1;
        if (silent < silentMax) return;
        clearInterval(timer);
        log(`伺服器連續 ${silent} 次沒有回答，當成卡住了：結束它再開`);
        terminate(running);
      });
    }, watchMs);
    timer.unref();
  }

  /** 請它結束，等太久就強制。同一個只請一次：伺服器收到第二次會丟下收尾、馬上結束。 */
  function terminate(running: ChildProcess): void {
    if (ending === running) return;
    ending = running;
    running.kill('SIGTERM');
    const timer = setTimeout(() => { log(`等了 ${Math.round(stopMs / 1000)} 秒還沒停，強制結束`); running.kill('SIGKILL'); }, stopMs);
    running.once('exit', () => { clearTimeout(timer); });
  }

  async function crashed(how: string, ranMs: number): Promise<void> {
    crashes++;
    inRow = ranMs > steadyMs ? 1 : inRow + 1;
    state = 'waiting';
    const wait = backoffMs[Math.min(inRow, backoffMs.length) - 1]!;
    log(`伺服器自己結束了（${how}），${Math.round(wait / 1000)} 秒後再開`);
    if (!(await clearStrays())) { if (!stopping) options.onStuck(); return; }
    if (stopping || state !== 'waiting') return;
    retry = setTimeout(() => { retry = undefined; launch(); }, wait);
  }

  return {
    get state() { return state; },
    get pid() { return child?.pid; },
    get crashes() { return crashes; },
    get since() { return since; },
    start() {
      if (state !== 'off') return;
      inRow = 0;
      launch();
    },
    stop() {
      stopping ??= (async () => {
        const wasOff = state === 'off';
        state = 'stopping';
        if (retry) { clearTimeout(retry); retry = undefined; }
        if (child) {
          log('請伺服器停止');
          terminate(child);
          await exited;
        }
        if (!(await clearStrays())) return 'stuck';
        state = 'off';
        if (!wasOff) log('伺服器已停止');
        return 'stopped';
      })().finally(() => { stopping = undefined; });
      return stopping;
    },
  };
}
