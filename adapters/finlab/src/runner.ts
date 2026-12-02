// 啟動 FinLab 的子程序、送工作、收結果（docs/tasks/finlab-adapter.md 3.4）：
// - 憑證與工作從標準輸入送一行 JSON；啟動參數只有程式的路徑，環境變數一個一個列出來給（不繼承伺服器的，也不放憑證）。
//   不用 -I：它連測試要的 PYTHONPATH 也不讀；環境變數本來就是我們自己列的，-s 不讀使用者的 site-packages。
// - 標準輸出一則一行 JSON，一行一行交給 onMessage，等它做完才讀下一行：處理時暫停讀輸出，寫資料庫比較慢時子程序那邊會等，
//   不會把整份輸出堆在伺服器的記憶體裡。
// - 標準錯誤（套件自己印的東西）讀掉、只算位元組數，不寫進 log、不交給任何人。
// - 逾時就結束子程序：結果是 timeout，之後收到的都不算（onMessage 不再被呼叫）。
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { spawn as nodeSpawn } from 'node:child_process';

/** 一行最長多少字（一檔的十幾年日 K 約 0.3 MB）：超過就當成子程序壞掉。 */
export const LINE_MAX = 8_000_000;

export type HelperOutcome =
  | { kind: 'done'; stderrBytes: number }
  | { kind: 'error'; error: string; stderrBytes: number }
  | { kind: 'timeout' | 'crashed' | 'protocol' | 'spawn'; stderrBytes: number };

export interface RunHelperOptions {
  python: string;
  script: string;
  env: Record<string, string>;
  input: Record<string, unknown>;
  timeoutMs: number;
  /** 收到一則訊息；回傳 'stop' 表示到此為止（例如收到結束或錯誤）。 */
  onMessage(message: Record<string, unknown>): void | 'stop' | Promise<void | 'stop'>;
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export async function runHelper(options: RunHelperOptions): Promise<HelperOutcome> {
  const spawn = options.spawn ?? nodeSpawn;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let child: ChildProcess;
  try {
    child = spawn(options.python, ['-s', '-X', 'utf8', options.script], { env: options.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch {
    return { kind: 'spawn', stderrBytes: 0 };
  }
  let stderrBytes = 0;
  child.stderr?.on('data', (chunk: Buffer) => { stderrBytes += chunk.length; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null } | undefined>((resolve) => {
    child.on('error', () => resolve(undefined));
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  let timedOut = false;
  const timer = setTimer(() => { timedOut = true; child.kill(); }, options.timeoutMs);
  child.stdin?.on('error', () => undefined);
  child.stdin?.end(`${JSON.stringify(options.input)}\n`);

  /** 處理一行；回傳結果表示到此為止（'stop' 是不帶結果的停）。 */
  const handle = async (line: string): Promise<HelperOutcome | 'stop' | undefined> => {
    if (timedOut) return 'stop';
    if (!line.trim()) return undefined;
    if (line.length > LINE_MAX) return { kind: 'protocol', stderrBytes };
    let message: unknown;
    try { message = JSON.parse(line); } catch { return { kind: 'protocol', stderrBytes }; }
    if (!message || typeof message !== 'object' || Array.isArray(message) || typeof (message as { type?: unknown }).type !== 'string') return { kind: 'protocol', stderrBytes };
    const m = message as Record<string, unknown>;
    if (m.type === 'error') return { kind: 'error', error: typeof m.kind === 'string' && /^[a-z]{1,20}$/.test(m.kind) ? m.kind : 'other', stderrBytes };
    let answer: void | 'stop';
    try { answer = await options.onMessage(m); } catch { return { kind: 'protocol', stderrBytes }; }
    if (m.type === 'done') return { kind: 'done', stderrBytes };
    return answer === 'stop' ? 'stop' : undefined;
  };

  // 自己切行：處理一行的時候暫停讀子程序的輸出（管線滿了子程序那邊就會等），記憶體裡最多留一塊還沒處理的。
  const stdout = child.stdout;
  const outcome = stdout ? await new Promise<HelperOutcome | 'stop' | undefined>((resolve) => {
    let pending = '';
    const queue: string[] = [];
    let busy = false;
    let ended = false;
    let finished = false;
    const finish = (r: HelperOutcome | 'stop' | undefined) => {
      if (finished) return;
      finished = true;
      stdout.removeAllListeners('data');
      stdout.resume(); // 剩下的讀掉丟棄，子程序才不會卡在寫
      resolve(r);
    };
    const pump = async () => {
      if (busy || finished) return;
      busy = true;
      while (queue.length && !finished) {
        const r = await handle(queue.shift() as string);
        if (r) { finish(r); break; }
      }
      busy = false;
      if (finished) return;
      if (ended) finish(undefined);
      else stdout.resume();
    };
    stdout.setEncoding('utf8');
    stdout.on('data', (chunk: string) => {
      pending += chunk;
      let at: number;
      while ((at = pending.indexOf('\n')) >= 0) {
        queue.push(pending.slice(0, at).replace(/\r$/, ''));
        pending = pending.slice(at + 1);
      }
      if (pending.length > LINE_MAX) { finish({ kind: 'protocol', stderrBytes }); return; }
      if (queue.length) { stdout.pause(); void pump(); }
    });
    stdout.on('end', () => {
      ended = true;
      if (pending.trim()) queue.push(pending);
      pending = '';
      void pump();
    });
    stdout.on('error', () => { ended = true; void pump(); });
  }) : undefined;
  const result = outcome === 'stop' ? undefined : outcome;
  // 收到結束的那一則之後子程序應該自己結束；沒有的話 💡 10 秒後結束它（結果照樣算 done）。其他情況馬上結束它。
  const grace = result?.kind === 'done' ? setTimer(() => child.kill(), 10_000) : (child.kill(), undefined);
  const exit = await exited;
  clearTimer(timer);
  if (grace !== undefined) clearTimer(grace);
  if (result && !(timedOut && result.kind !== 'done')) return { ...result, stderrBytes };
  if (timedOut) return { kind: 'timeout', stderrBytes };
  // 啟動不了（error 事件）是 spawn；被訊號結束或結束代碼不是 0 都是 crashed。
  return { kind: exit === undefined ? 'spawn' : 'crashed', stderrBytes };
}
