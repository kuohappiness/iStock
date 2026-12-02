// 啟動 FinLab 的子程序、送工作、收結果（docs/tasks/finlab-adapter.md 3.4）：
// - 憑證與工作從標準輸入送一行 JSON；啟動參數只有程式的路徑，環境變數一個一個列出來給（不繼承伺服器的，也不放憑證）。
//   不用 -I：它連測試要的 PYTHONPATH 也不讀；環境變數本來就是我們自己列的，-s 不讀使用者的 site-packages。
// - 標準輸出一則一行 JSON，一行一行交給 onMessage，等它做完才讀下一行（寫資料庫比較慢時，子程序那邊自然會等）。
// - 標準錯誤（套件自己印的東西）讀掉、只算位元組數，不寫進 log、不交給任何人。
// - 逾時就結束子程序：結果是 timeout，之後收到的都不算（onMessage 不再被呼叫）。
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { spawn as nodeSpawn } from 'node:child_process';
import { createInterface } from 'node:readline';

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
  const exited = new Promise<number | null>((resolve) => {
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code));
  });
  let timedOut = false;
  const timer = setTimer(() => { timedOut = true; child.kill(); }, options.timeoutMs);
  child.stdin?.on('error', () => undefined);
  child.stdin?.end(`${JSON.stringify(options.input)}\n`);

  let result: HelperOutcome | undefined;
  if (child.stdout) {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (timedOut) break;
        if (!line.trim()) continue;
        let message: unknown;
        if (line.length > LINE_MAX) { result = { kind: 'protocol', stderrBytes }; break; }
        try { message = JSON.parse(line); } catch { result = { kind: 'protocol', stderrBytes }; break; }
        if (!message || typeof message !== 'object' || Array.isArray(message) || typeof (message as { type?: unknown }).type !== 'string') {
          result = { kind: 'protocol', stderrBytes }; break;
        }
        const m = message as Record<string, unknown>;
        if (m.type === 'error') {
          result = { kind: 'error', error: typeof m.kind === 'string' && /^[a-z]{1,20}$/.test(m.kind) ? m.kind : 'other', stderrBytes };
          break;
        }
        if (m.type === 'done') result = { kind: 'done', stderrBytes };
        let answer: void | 'stop';
        try { answer = await options.onMessage(m); } catch { result = { kind: 'protocol', stderrBytes }; break; }
        if (answer === 'stop' || result) break;
      }
    } finally {
      lines.close();
    }
  }
  // 收到結束的那一則之後子程序應該自己結束；沒有的話 💡 10 秒後結束它（結果照樣算 done）。其他情況馬上結束它。
  const grace = result?.kind === 'done' ? setTimer(() => child.kill(), 10_000) : (child.kill(), undefined);
  const code = await exited;
  clearTimer(timer);
  if (grace !== undefined) clearTimer(grace);
  if (result && !(timedOut && result.kind !== 'done')) return { ...result, stderrBytes };
  if (timedOut) return { kind: 'timeout', stderrBytes };
  return { kind: code === null ? 'spawn' : 'crashed', stderrBytes };
}
