// 永豐轉接器要用的、只有某個作業系統才有的東西（docs/tasks/skeleton.md〈共同規則〉）：其他程式只引用 platform/index.ts。
import type { ShioajiTarget } from '../pins.ts';

/** 一個程序現在的啟動時間（作業系統給的原樣文字）與程式的路徑；用來確認狀態檔記的編號還是同一個程序。 */
export interface ProcessInfo {
  startedAt: string;
  path: string;
}

/** 聽某個 TCP 埠的一個 socket：誰（程序編號）聽在哪個位址。 */
export interface Listener {
  pid: number;
  address: string;
}

export interface SinopacPlatform {
  /** 要用哪一個平台的 `shioaji` 程式。 */
  readonly target: ShioajiTarget;
  /** 帳務那支的下單鎖在這個平台用真的 `shioaji` 驗過了沒。沒驗過的不每天自動收集帳務（docs/tasks/accounting.md 第 2 段）。 */
  readonly accountingVerified: boolean;
  /** 解開的程式設成只有自己能讀寫執行（Windows 靠資料夾的權限，這裡不用做）。 */
  makeExecutable(path: string): void;
  /** 這個編號的程序還在的話，它的啟動時間與路徑；不在或讀不到是 undefined。Windows 上要開 PowerShell，約 1 秒：不能擋住主執行緒。 */
  processInfo(pid: number): Promise<ProcessInfo | undefined>;
  /** 結束這個程序（連同它開的子程序）。 */
  kill(pid: number): void;
  /** 子程序執行需要的最少幾個環境變數（暫存資料夾放在 homeDir 裡）。 */
  baseEnv(homeDir: string): Record<string, string>;
  /** 登入暫存的資料夾（SJ_HOME_PATH）改成只有自己進得去。沒有這個的平台不用另外改：權限跟著上層的資料夾。 */
  privateDir?(dir: string): void;
  /**
   * 把一小段文字放進一個 FIFO，回讀的那一端給子程序當標準輸入：讀得到這段，接著就是 EOF（shioaji 的 Linux 版只收 FIFO，Node 的管道在 Linux 是 socket）。
   * dir 是只有伺服器帳號進得去的資料夾。子程序開好（或沒開成）就要 close()。做不成丟出錯誤，不留檔。沒有這個的平台用一般的管道。
   */
  oneShotStdin?(text: string, dir: string): { fd: number; close(): void };
  /** 正在聽這個 TCP 埠的 socket（8-1：聽那個埠的是不是自己啟動的那一個、是不是只聽 127.0.0.1）。查不到是 undefined。 */
  listeners(port: number): Promise<Listener[] | undefined>;
}
