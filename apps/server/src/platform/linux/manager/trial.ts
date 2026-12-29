// 換了新版之後，看它開不開得好（docs/tasks/linux-host.md 3.3〈更新〉第 3 步）。launch.json 的 trial 是開過幾次：
// 開好了就拿掉；不好就結束，由寫死的挑版本程式加一、再試，開過兩次還在就換回上一版。
import { bootId } from './launch.ts';
import type { Launch } from './launch.ts';
import type { Supervisor } from './supervisor.ts';
import { proveServer } from './update.ts';
import type { ProveOptions } from './update.ts';

/** 最多等多久開好、開好之後要這麼久沒有自己結束。低功耗的主機第一次開一版約要 1 分鐘（還沒有轉好的程式可以用）。加起來要比 pid1.sh 等的 10 分鐘短。 */
export const PROVE = { startMs: 3 * 60_000, steadyMs: 60_000, pollMs: 1000 };

export interface TrialOptions extends Omit<ProveOptions, 'server'> {
  launch(): Launch | undefined;
  save(next: Launch): void;
  server: Pick<Supervisor, 'state' | 'crashes'>;
  /** 停好、以失敗結束整個容器。 */
  giveUp(): Promise<void>;
  log(text: string): void;
}

/** 還在試的時候容器被停掉：這一次不算它開不好。 */
export const notCounted = (launch: Launch): Launch => (launch.trial ? { ...launch, trial: launch.trial - 1 } : launch);

/** 看到有結論為止。 */
export async function watchTrial({ launch, save, server, giveUp, log, ...times }: TrialOptions): Promise<void> {
  for (;;) {
    const now = launch();
    if (times.signal.aborted || !now?.unproven) return;
    if (server.state === 'off' || server.state === 'stopping') {
      // 伺服器關著（或在等時鐘）：管家開得起來就先算數，等開伺服器時再看。不然會被當成停住了。
      if (now.trial !== undefined) { const { trial: _, ...rest } = now; save(rest); }
      await new Promise((resolve) => { setTimeout(resolve, times.pollMs); });
      continue;
    }
    const good = await proveServer({ server, ...times });
    if (good === undefined) continue;
    if (good) {
      save({ current: now.current, ...(now.previous ? { previous: now.previous } : {}) });
      log('新版開好了');
      return;
    }
    log('新版的伺服器沒有開好');
    // 後來才開伺服器的，從這裡開始算第一次。伺服器開過了，重開不用再等。
    const boot = bootId();
    save({ ...now, trial: now.trial ?? 1, ...(boot ? { boot } : {}) });
    await giveUp();
    return;
  }
}
