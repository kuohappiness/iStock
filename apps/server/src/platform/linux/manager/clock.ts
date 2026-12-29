// 時鐘準不準（docs/tasks/linux-host.md 3.3〈開機〉）：剛開機時間可能還沒校正，這時開伺服器會把資料記到錯的日子。
// 和幾個網站的 HTTPS 回應裡的時間比，差 5 秒以內才算準；一個都問不到就當成還不知道、繼續等（那時候也收不到行情）。
import { statSync } from 'node:fs';
import { join } from 'node:path';

/** 本來就連得到的地方。api.github.com 放最後：沒登入的一小時只能問 60 次，留給查新版。 */
export const TIME_URLS: readonly string[] = ['https://registry.npmjs.org/', 'https://nodejs.org/', 'https://api.github.com/'];
/** HTTPS 的時間只到秒，加上來回的時間；規格是 5 秒。 */
export const TOLERANCE_MS = 5000;
const RETRY_MS = 15_000;

export interface ClockOptions {
  dataDir: string;
  /** 問一個網站現在幾點：epoch 毫秒，問不到是 undefined。 */
  ask?(url: string, signal: AbortSignal): Promise<number | undefined>;
  now?(): number;
}

/** 問一個網站現在幾點：看回應的 Date 標頭。 */
export async function askWeb(url: string, signal: AbortSignal): Promise<number | undefined> {
  try {
    const answer = await fetch(url, { method: 'HEAD', redirect: 'manual', headers: { 'User-Agent': 'istock-host' }, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
    const at = Date.parse(answer.headers.get('date') ?? '');
    return Number.isNaN(at) ? undefined : at;
  } catch { return undefined; }
}

/** 資料庫最後一次寫入是什麼時候。 */
function lastWrite(dataDir: string): number {
  return Math.max(0, ...['market.sqlite', 'market.sqlite-wal', 'userdata.sqlite', 'userdata.sqlite-wal'].map((file) => { try { return statSync(join(dataDir, file)).mtimeMs; } catch { return 0; } }));
}

/** 準的話是 undefined，不然是原因。 */
export async function clockProblem(options: ClockOptions, signal: AbortSignal): Promise<string | undefined> {
  const { ask = askWeb, now = Date.now } = options;
  for (const url of TIME_URLS) {
    const before = now();
    const real = await ask(url, signal);
    if (real === undefined) continue;
    // 回應的那一刻在送出與收到之間；標頭把秒以下捨掉，取中間。
    const middle = (before + now()) / 2;
    const off = middle - (real + 500);
    return Math.abs(off) <= TOLERANCE_MS ? undefined : `主機的時鐘${off > 0 ? '快' : '慢'}了約 ${Math.round(Math.abs(off) / 1000)} 秒`;
  }
  return lastWrite(options.dataDir) > now() + TOLERANCE_MS ? '主機的時鐘比上次存資料的時間還早' : '連不到網路，不知道主機的時鐘準不準';
}

/** 等到時鐘準了才回來；被叫停也會回來。原因變了才寫一次記錄。 */
export async function waitForClock(options: ClockOptions & { log(text: string): void; retryMs?: number }, signal: AbortSignal): Promise<void> {
  let said: string | undefined;
  while (!signal.aborted) {
    const problem = await clockProblem(options, signal);
    if (signal.aborted) return;
    if (problem === undefined) { if (said) options.log('主機的時鐘準了'); return; }
    const kind = problem.replace(/\d+/, '');
    if (kind !== said) options.log(`${problem}：先不開伺服器，準了就自己開`);
    said = kind;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, options.retryMs ?? RETRY_MS);
      function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
      signal.addEventListener('abort', done, { once: true });
    });
  }
}
