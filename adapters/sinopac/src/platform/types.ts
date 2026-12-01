// 永豐轉接器要用的、只有某個作業系統才有的東西（docs/tasks/skeleton.md〈共同規則〉）：其他程式只引用 platform/index.ts。
import type { ShioajiTarget } from '../pins.ts';

export interface SinopacPlatform {
  /** 要用哪一個平台的 `shioaji` 程式。 */
  readonly target: ShioajiTarget;
  /** 解開的程式設成只有自己能讀寫執行（Windows 靠資料夾的權限，這裡不用做）。 */
  makeExecutable(path: string): void;
}
