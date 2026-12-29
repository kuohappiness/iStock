// 開關伺服器的那一層（docs/tasks/linux-host.md 3.3）：一次做一件、記得要開還是關、有程序清不掉就結束自己讓整個容器重開。
import { readFileSync } from 'node:fs';
import { parseObject, writeAtomic } from './files.ts';
import { createSupervisor } from './supervisor.ts';
import type { Supervisor, SupervisorOptions } from './supervisor.ts';

export interface SwitchOptions extends Omit<SupervisorOptions, 'onStuck'> {
  /** 記「要開還是關」的檔。 */
  wantFile: string;
  /** 這一版裝好了沒：沒裝好時按開始只記下來。 */
  ready(): boolean;
  /** 結束管家（整個容器跟著結束）。 */
  exit(code: number): void;
}

export interface Switch {
  readonly want: 'on' | 'off';
  readonly server: Supervisor;
  /** 使用者按開始。 */
  start(): Promise<void>;
  /** 使用者按停止；停乾淨了才回來。 */
  stop(): Promise<void>;
  /** 照記下來的做：要開就開。裝好之後叫一次。 */
  resume(): Promise<void>;
  /** 容器要停了：停乾淨、結束，不改「要開還是關」。之後不再開。 */
  end(): Promise<void>;
}

export function createSwitch(options: SwitchOptions): Switch {
  const { wantFile, log, exit } = options;
  let saved: string | undefined;
  try { saved = readFileSync(wantFile, 'utf8'); } catch { /* 第一次 */ }
  let want: 'on' | 'off' = parseObject(saved)?.want === 'off' ? 'off' : 'on';
  let ending = false;
  // 要開還是關已經記好了，重開之後照那個做。
  const stuck = () => { log('有程序清不掉，重開整個容器'); exit(1); };
  const server = createSupervisor({ ...options, onStuck: stuck });

  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = (work: () => Promise<void> | void): Promise<void> => {
    const turn = queue.then(work);
    queue = turn.catch(() => undefined);
    return turn;
  };
  const setWant = (value: 'on' | 'off') => { want = value; writeAtomic(wantFile, JSON.stringify({ want })); };
  const open = () => { if (options.ready() && !ending) server.start(); };
  /** 停乾淨了才是 true；清不掉的話已經在結束了。 */
  const close = async () => {
    if ((await server.stop()) === 'stopped') return true;
    stuck();
    return false;
  };

  return {
    get want() { return want; },
    server,
    start: () => inTurn(() => { setWant('on'); open(); }),
    stop: () => inTurn(async () => {
      setWant('off');
      if (!(await close())) throw new Error('有程序清不掉，整個容器會重開；重開後維持關著');
    }),
    resume: () => inTurn(() => { if (want === 'on') open(); else log('上次是關著的，先不開伺服器'); }),
    end: () => {
      ending = true;
      return inTurn(async () => { if (await close()) exit(0); });
    },
  };
}
