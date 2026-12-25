// 打字時要問伺服器的（清單留在伺服器的市場，DeviceData.serverList）：停一下才問、又打了字舊的就不算。
// 代號搜尋（外殼）與自選股的輸入框共用。純計算，不碰 DOM。
import { marketTag } from './display.ts';
import type { InstrumentId, ServerList } from './index.ts';

/** 💡 打字停多久才問（毫秒）。 */
export const LATE_ASK_MS = 150;

export interface LateAsk {
  /** 停一下之後叫 run；問完叫 done（answer 是 undefined 表示沒問到）。又叫了 ask 或 cancel，之前的那一次不再叫 done。 */
  ask<T>(run: () => Promise<T>, done: (answer: T | undefined) => void): void;
  cancel(): void;
  /** 還在等（停一下的那段也算）。 */
  readonly pending: boolean;
  /** 不等那一下、馬上問；問完、done 叫過之後 resolve（中途被換掉、取消也會）。沒有在等的馬上 resolve。 */
  settle(): Promise<void>;
}

export function createLateAsk(delayMs = LATE_ASK_MS): LateAsk {
  let current: { start(): void; finished: Promise<void>; finish(): void } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
    const old = current;
    current = undefined;
    old?.finish();
  };
  return {
    ask(run, done) {
      cancel();
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      let started = false;
      const mine = {
        finished, finish,
        start: () => {
          if (started) return;
          started = true;
          void run().then((answer) => ({ answer }), () => ({ answer: undefined })).then(({ answer }) => {
            if (current !== mine) return;
            current = undefined;
            finish(); // 等著的人下一輪才醒，那時 done 已經叫過了
            done(answer);
          });
        },
      };
      current = mine;
      timer = setTimeout(mine.start, delayMs);
    },
    cancel,
    get pending() { return current !== undefined; },
    settle() {
      const mine = current;
      mine?.start();
      return mine?.finished ?? Promise.resolve();
    },
  };
}

/** 沒問到時寫的那一句（代號搜尋、自選股、加進自選股共用）。 */
export const missedText = (list: ServerList): string => `連不上伺服器，沒有找${list.markets().join('、')}`;

/**
 * 按 Enter 時伺服器還沒回：手上列出來的沒有代號完全一樣的（exact 是打的代號認得的那一檔），打的又像代號（英文字母開頭），
 * 伺服器可能有，要等它，不直接用手上的第一筆（打 F 會選到名稱裡有 f 的別檔）。中文、數字開頭的不等。
 */
export const exactMayCome = (query: string, exact: string | undefined, shown: readonly { instrument: string }[]): boolean =>
  /^[a-z]/i.test(query.normalize('NFKC').trim()) && !shown.some((i) => i.instrument === exact);

/** 代號完全一樣的那一檔晚到、接在後面（可能要捲下去才看得到），反白移過去時寫的那一句。 */
export const exactText = (info: { instrument: InstrumentId; symbol: string }): string => `代號一樣的是 ${info.symbol}（${marketTag(info.instrument)}），按 Enter 就是它`;

/** 伺服器的結果接在裝置上找到的後面：已經列出來的不動、不重複。 */
export function appendFound<T extends { instrument: string }>(shown: readonly T[], more: readonly T[]): T[] {
  const has = new Set(shown.map((i) => i.instrument));
  return [...shown, ...more.filter((i) => !has.has(i.instrument))];
}
