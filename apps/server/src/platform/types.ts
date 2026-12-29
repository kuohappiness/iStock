// 平台的介面（docs/tasks/skeleton.md〈共同規則〉「只有某個作業系統才有的程式集中在一處」）。
// 實作在 platform/windows/（第一階段的 Windows 服務）與 platform/linux/（雲端開發與 CI）；「Linux 部署」在 platform/linux/container.ts，要明確的設定（--deployment container）才打開。
// 其他程式只引用這裡的介面，pnpm check 擋住 platform/ 以外直接判斷作業系統（tools/boundary.mjs 的 checkPlatform）。
import type { ServeQuery } from '../net/funnel.ts';
import type { Logger } from '../core/log.ts';
import type { Vault } from '../vault/vault.ts';

export interface PrivateCheck {
  ok: boolean;
  /** 給 doctor 印的說明：不帶路徑、使用者名稱、電腦名稱。 */
  detail: string;
}

/** 真的券商金鑰現在准不准用：closed 不准（unlocked：是因為看到下單鎖沒開才關上的，到下次准許為止，只拿來告訴使用者）；trial 准許驗一次（看盤的），到 until 為止；open 下單鎖驗過了，帳務的也准。 */
export type KeyGateState = { kind: 'closed'; unlocked?: true } | { kind: 'trial'; until: number } | { kind: 'open' };
export interface KeyGate {
  state(): KeyGateState;
  /** check-source 全部通過：正在驗的變成准許。回現在是不是准許了。 */
  pass(): boolean;
  /** unlocked：因為看到下單鎖沒開。 */
  close(unlocked?: boolean): void;
}

export interface Platform {
  readonly name: 'windows' | 'linux';
  /**
   * 這個程序是什麼時候開始的，只拿來比是不是同一個：編號會被作業系統給別的程式再用一次（容器裡每次重開都差不多）。
   * 裡面沒有空白。查不到、這個平台沒有便宜的做法（Windows）時是 undefined。
   */
  processStart(pid: number): string | undefined;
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
  /**
   * 聽了之後：Linux 把 socket 設成 0600；Windows 有 readers 時把具名管道的權限換成只給自己、SYSTEM、Administrators 與 readers
   * （別的帳號什麼都不能做；W1 探針 tools/probes/pipe/）。沒設好就丟出錯誤，伺服器不啟動。
   */
  secureEndpoint(endpoint: string, readers?: readonly string[]): Promise<void> | void;
  /** doctor 用：這個檔或資料夾是不是只有自己（與 SYSTEM、Administrators，和給了的 readers）讀寫得到。 */
  checkPrivate(path: string, kind: 'file' | 'dir' | 'socket', readers?: readonly string[]): PrivateCheck;
  /** 在使用者的瀏覽器打開一個 https 網址（istock-admin finlab-login 用）；打不開回 false，呼叫的人改請使用者自己複製。 */
  openUrl(url: string): boolean;

  // ── Funnel 的檢查（4a 第 2 點）──
  /**
   * 跑一次 `tailscale serve status --json`；command 給了就用它（測試用的假指令，可以是「程式＋前面的參數」）。輸出不交給 log。
   * dataDir 給了時（Windows）先讀系統排程寫在那裡的結果，沒有才自己跑。伺服器給的是 --serve-status-dir，沒有才是伺服器的資料夾。
   */
  queryServe(options: { command?: string | readonly string[] | undefined; timeoutMs: number; dataDir?: string | undefined }): Promise<ServeQuery>;

  // ── 帳密保管處（4b 第 3 點）──
  /** 保管處的檔放在資料夾的哪裡。 */
  vaultFile(dataDir: string): string;
  /** 使用者自己帳號的保管處放哪裡（帳務備份的鑰匙，不給伺服器）；這個平台沒有是 undefined。 */
  userVaultFile(): string | undefined;
  /** 這個平台的保管處：Windows 是 DPAPI，Linux 一律拒絕存真的帳密（Linux 部署除外）。file 是保管處的檔（vaultFile 給的）。 */
  createVault(file: string, log: Pick<Logger, 'info' | 'warn'>): Vault;

  /**
   * 真的券商金鑰准不准用（Linux 部署才有：下單鎖在那台主機驗過之前先擋著，docs/tasks/linux-host.md 第 4 段）；沒有就是不用管。
   * 伺服器只能讀與關上；打開要在主機的終端機。
   */
  readonly keyGate?: KeyGate;
  /** Linux 部署才有：帳務的檔一律加密（不收沒加密的）；帳務那支 shioaji 自己寫的檔放 scratchDir（在記憶體，容器重開就沒有）。 */
  readonly accountingHost?: { readonly scratchDir: string };
  /** check-source 另外看的保管處的檢查（Linux 部署：終端機用的就是伺服器的帳號，「讀不讀得到」沒有意義，改查權限與放的地方）。 */
  vaultChecks?(): { name: string; ok: boolean; detail: string }[];
  /** check-secrets 掃不到、要另外說明的 log（Linux 部署：容器的記錄在容器外面）。 */
  readonly outsideLog?: string;

  // ── 保持清醒（6b；D-004 第 1 點）──
  /** 向作業系統要求不睡眠，回傳放掉的函式。Windows 是一個常駐的 PowerShell 程序；Linux 什麼都不做。 */
  keepAwake(): KeepAwakeHold;
  /** 第 8 段的量測與 check-secrets。 */
  readonly measure: MeasurePlatform;
}

/** 對裝置的連線開在 Unix socket 上、不聽 TCP 埠（Linux 部署，docs/tasks/linux-host.md 3.1；實作在 platform/linux/container.ts）。 */
export interface DeviceSocket {
  readonly path: string;
  /** `tailscale serve` 只准轉到這幾個目標（照狀態裡的寫法：unix:<路徑>）。 */
  readonly forwards: readonly string[];
  /** 聽之前：資料夾的權限不對、路徑太長、已經有人在聽就丟出錯誤；前一次留下的檔刪掉。 */
  prepare(): Promise<void>;
  /** 聽了之後：只給自己和共用的群組。 */
  secure(): void;
  /** doctor 用：資料夾與 socket 的權限、這個程序有沒有聽任何 TCP 埠。 */
  check(): PrivateCheck;
  noTcp(): PrivateCheck;
}

export interface KeepAwakeHold {
  /** 放掉（重複呼叫沒關係）。 */
  release(): void;
  /** 要求的程序自己結束了（例如被結束）：交給呼叫的人決定要不要再要一次。 */
  onExit(listener: () => void): void;
}

/** 一個程序的私人工作集與累計的 CPU 時間（第 8 段的量測）。 */
export interface ProcessSample {
  pid: number;
  /** 私人工作集（位元組；工作管理員「記憶體」那一欄） */
  privateBytes: number;
  /** 用掉的 CPU 時間（毫秒，累計） */
  cpuMs: number;
}

export interface Sampler {
  /** root 與它往下所有的子程序（不含取樣器自己）；samplerBytes 是取樣器自己的私人工作集（有的話）。 */
  sample(root: number): Promise<{ list: ProcessSample[]; samplerBytes?: number } | undefined>;
  close(): void;
}

/** 第 8 段的量測與 check-secrets 要用的、只有某個作業系統才有的東西。 */
export interface MeasurePlatform {
  sampler(): Sampler;
  /** PowerShell（PSReadLine）的指令歷史檔所在的資料夾。 */
  historyDirs(): string[];
  /** 程式預設放 log 與設定的資料夾（check-source 看 shioaji 有沒有在那裡留下新檔）。 */
  appDataDirs(): string[];
  /** 所有程序的命令列（讀不到的程序不算）；整個讀不到回 undefined。 */
  commandLines(): Promise<string[] | undefined>;
}
