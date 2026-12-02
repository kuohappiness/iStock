// FinLab 轉接器要用的、只有某個作業系統才有的東西（docs/tasks/skeleton.md〈共同規則〉）：其他程式只引用 platform/index.ts。
import type { UvTarget } from '../pins.ts';

export interface FinlabPlatform {
  /** 要用哪一個平台的 uv。 */
  readonly target: UvTarget;
  /** 解開的程式設成只有自己能讀寫執行（Windows 靠資料夾的權限，這裡不用做）。 */
  makeExecutable(path: string): void;
  /** 虛擬環境裡的 python 在哪裡。 */
  venvPython(venvDir: string): string;
  /** 子程序執行需要的最少幾個環境變數（家目錄與暫存都放在 homeDir 裡），不繼承伺服器的。 */
  baseEnv(homeDir: string): Record<string, string>;
}
