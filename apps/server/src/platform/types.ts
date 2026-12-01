// 平台的介面（docs/tasks/skeleton.md〈共同規則〉「只有某個作業系統才有的程式集中在一處」）。
// 實作在 platform/windows/（第一階段的 Windows 服務）與 platform/linux/（雲端開發與 CI）；之後的「Linux 部署」要明確的設定才打開，現在不寫。
// 其他程式只引用這裡的介面，pnpm check 擋住 platform/ 以外直接判斷作業系統（tools/boundary.mjs 的 checkPlatform）。
import type { ServeQuery } from '../net/funnel.ts';
import type { Vault } from '../vault/vault.ts';

export interface PrivateCheck {
  ok: boolean;
  /** 給 doctor 印的說明：不帶路徑、使用者名稱、電腦名稱。 */
  detail: string;
}

export interface Platform {
  readonly name: 'windows' | 'linux';
  /**
   * 沒用設定改時的資料夾（docs/tasks/skeleton.md 3a 第 6 點）：Windows 是 %LOCALAPPDATA%\iStock，
   * Linux 是 $XDG_DATA_HOME/istock（沒設或不是完整路徑時用 ~/.local/share/istock）。找不到時丟出錯誤，訊息不帶路徑。
   */
  defaultDataDir(env: Readonly<Record<string, string | undefined>>, home: string): string;
  /** 比對兩個路徑是不是同一個用的寫法：Windows 的檔案系統不分大小寫，Linux 分。 */
  pathKey(path: string): string;

  // ── 管理通道（4b 第 2 點）──
  /** 管理通道的位置：Linux 是資料夾 admin/ 底下的 Unix socket；Windows 是具名管道（名稱由資料夾的路徑算出來）。 */
  adminEndpoint(dataDir: string): string;
  /** 建只有自己讀寫得到的資料夾（Linux 0700；Windows 拿掉繼承，只給自己、SYSTEM、Administrators）。 */
  preparePrivateDir(dir: string): void;
  /**
   * 檔案只有自己（與 SYSTEM、Administrators）讀寫得到。readers 是另外只給「讀」的帳號（Windows 的 SID）：
   * 伺服器用服務帳號跑時，使用者自己的帳號要讀得到管理通道的通行碼（6b）。Linux 不支援，給了就丟出錯誤。
   */
  restrictFile(path: string, readers?: readonly string[]): void;
  /** 聽之前：前一次留下、已經沒人在聽的 socket 檔刪掉（Linux）；有人在聽是 busy。 */
  clearStaleEndpoint(endpoint: string): Promise<'clear' | 'busy'>;
  /** 聽了之後（Linux 把 socket 設成 0600）。 */
  secureEndpoint(endpoint: string): void;
  /** doctor 用：這個檔或資料夾是不是只有自己（與 SYSTEM、Administrators，和給了的 readers）讀寫得到。 */
  checkPrivate(path: string, kind: 'file' | 'dir' | 'socket', readers?: readonly string[]): PrivateCheck;

  // ── Funnel 的檢查（4a 第 2 點）──
  /** 跑一次 `tailscale serve status --json`；command 給了就用它（測試用的假指令，可以是「程式＋前面的參數」）。輸出不交給 log。 */
  queryServe(options: { command?: string | readonly string[] | undefined; timeoutMs: number }): Promise<ServeQuery>;

  // ── 帳密保管處（4b 第 3 點）──
  /** 這個平台的保管處：Windows 是 DPAPI，Linux 一律拒絕存真的帳密。file 是保管處的檔。 */
  createVault(file: string): Vault;

  // ── 保持清醒（6b；D-004 第 1 點）──
  /** 向作業系統要求不睡眠，回傳放掉的函式。Windows 是一個常駐的 PowerShell 程序；Linux 什麼都不做。 */
  keepAwake(): KeepAwakeHold;
}

export interface KeepAwakeHold {
  /** 放掉（重複呼叫沒關係）。 */
  release(): void;
  /** 要求的程序自己結束了（例如被結束）：交給呼叫的人決定要不要再要一次。 */
  onExit(listener: () => void): void;
}
