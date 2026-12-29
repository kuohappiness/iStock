// 開關伺服器的那一層（docs/tasks/linux-host.md 3.3）：一次做一件、記得要開還是關、有程序清不掉就結束自己讓整個容器重開。
import { readFileSync } from 'node:fs';
import { ActionError } from './action-error.ts';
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
  /** 等到時鐘準了（clock.ts）；被叫停也要回來。 */
  clockReady?(signal: AbortSignal): Promise<void>;
  /** 真的要開伺服器之前。 */
  beforeStart?(): void;
}

/** 記著的：開、關、待命（另一台在用，這一台先不開）。 */
export type Want = 'on' | 'off' | 'standby';
/** 要開、但還在等什麼：剛開機的那一段時間、時鐘。 */
export type Hold = 'boot' | 'clock';

export interface Switch {
  readonly want: Want;
  readonly hold: Hold | undefined;
  readonly server: Supervisor;
  /** 加一個開之前要先過的檢查，不能開就丟出原因。按的時候問一次，輪到它的時候再問一次：排隊的時候情況會變。重開之後要自己開時也問，沒過就待命。 */
  guard(check: () => void): void;
  /** 伺服器關著時做 work，做完之前不會開起來；開著就丟出錯誤。 */
  whileOff<T>(work: () => Promise<T>): Promise<T>;
  /** 使用者按開始。 */
  start(): Promise<void>;
  /** 使用者按停止；停乾淨了才回來。 */
  stop(): Promise<void>;
  /** 待命：停好，重開之後也維持。 */
  standby(): Promise<void>;
  /** 照記下來的做：要開就開。裝好之後叫一次。waitMs 是先等多久；trusted 是剛才還在跑、只是換版，不用等時鐘。 */
  resume(options?: { waitMs?: number; trusted?: boolean }): Promise<void>;
  /** 容器要停了：停乾淨、結束，不改「要開還是關」。之後不再開。 */
  end(): Promise<void>;
  /** 停乾淨、做 work（知道剛才伺服器有沒有開著）、結束讓容器重開（換版用），不改「要開還是關」。work 失敗就照原本的開回來，丟出錯誤。 */
  swap(work: (wasOn: boolean) => void): Promise<void>;
  /** 新版開不好：停乾淨、以失敗結束。 */
  giveUp(): Promise<void>;
}

export function createSwitch(options: SwitchOptions): Switch {
  const { wantFile, log, exit } = options;
  let saved: string | undefined;
  try { saved = readFileSync(wantFile, 'utf8'); } catch { /* 第一次 */ }
  const was = parseObject(saved)?.want;
  let want: Want = was === 'off' || was === 'standby' ? was : 'on';
  let ending = false;
  // 要開還是關已經記好了，重開之後照那個做。
  const stuck = () => { log('有程序清不掉，重開整個容器'); exit(1); };
  const server = createSupervisor({ ...options, onStuck: stuck });

  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T> | T): Promise<T> => {
    const turn = queue.then(work);
    queue = turn.catch(() => undefined);
    return turn;
  };
  const setWant = (value: Want) => { want = value; writeAtomic(wantFile, JSON.stringify({ want })); };

  const checks: (() => void)[] = [];
  const guard = () => { for (const check of checks) check(); };

  let opening: AbortController | undefined;
  let hold: Hold | undefined;
  const cancel = () => { opening?.abort(); opening = undefined; hold = undefined; };
  /** 不能開就待命。等著要開的時候情況會變（另一台說它在用、它的資料比較新），真的要開時再問一次。 */
  const allowed = () => {
    try { guard(); return true; } catch (error) {
      log(`待命，不開伺服器：${error instanceof Error ? error.message : '不明的錯誤'}`);
      try { setWant('standby'); } catch { /* 記不進去：下次重開再問一次 */ }
      return false;
    }
  };
  const begin = () => { if (!allowed()) return; options.beforeStart?.(); server.start(); };
  /** 開伺服器；要先等的話在背景等，期間按停止、待命就不開了。 */
  const open = ({ waitMs = 0, trusted = false } = {}) => {
    cancel();
    if (!options.ready() || ending || server.state !== 'off' || !allowed()) return;
    const { clockReady } = options;
    if (!waitMs && (trusted || !clockReady)) { begin(); return; }
    const mine = opening = new AbortController();
    const { signal } = mine;
    void (async () => {
      if (waitMs) {
        hold = 'boot';
        log(`${Math.round(waitMs / 1000)} 秒後開伺服器`);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, waitMs);
          signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
        });
      }
      if (!signal.aborted && !trusted && clockReady) { hold = 'clock'; await clockReady(signal); }
      if (signal.aborted) return;
      cancel();
      begin();
    })().catch((error: unknown) => { cancel(); log(`開不了伺服器：${error instanceof Error ? error.message : '不明的錯誤'}`); exit(1); });
  };
  /** 停乾淨了才是 true；清不掉的話已經在結束了。 */
  const close = async () => {
    cancel();
    if ((await server.stop()) === 'stopped') return true;
    stuck();
    return false;
  };

  const rest = (value: 'off' | 'standby') => {
    // 馬上記，不等前面的做完：前面是換版的話會直接結束，重開之後要照這個。
    try { setWant(value); } catch { /* 下面再記一次 */ }
    return inTurn(async () => {
      let saved = true;
      try { setWant(value); } catch { saved = false; }
      // 記不進去也要停。
      if (!(await close())) throw new Error(`有程序清不掉，整個容器會重開；重開後${saved ? '維持關著' : '可能又會開起來'}`);
      if (!saved) throw new Error('停好了，但是記不進去（可能空間滿了）：主機重開之後會自己開起來');
    });
  };
  return {
    get want() { return want; },
    get hold() { return hold; },
    server,
    guard: (check) => { checks.push(check); },
    whileOff: (work) => inTurn(() => {
      if (server.state !== 'off' || opening) throw new ActionError('server-on', '伺服器開著或正要開：先待命');
      return work();
    }),
    start: async () => {
      guard();
      // 和停止、待命一樣馬上記：換版結束時照最後按的那一個。
      try { setWant('on'); } catch { /* 輪到時再記一次，記不進去就說 */ }
      await inTurn(() => { guard(); setWant('on'); open(); });
    },
    stop: () => rest('off'),
    standby: () => rest('standby'),
    resume: (how) => inTurn(() => {
      if (want === 'on') open(how); else log(`上次是${want === 'off' ? '關著' : '待命'}的，先不開伺服器`);
    }),
    swap: (work) => inTurn(async () => {
      const wasOn = server.state !== 'off';
      if (ending || !(await close())) return;
      try { work(wasOn); } catch (error) {
        if (want === 'on') open({ trusted: wasOn });
        throw error;
      }
      ending = true;
      exit(0);
    }),
    giveUp: () => {
      ending = true;
      return inTurn(async () => { if (await close()) exit(1); });
    },
    end: () => {
      ending = true;
      return inTurn(async () => { if (await close()) exit(0); });
    },
  };
}
