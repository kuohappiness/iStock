// 帳密保管處（docs/tasks/skeleton.md 4b 第 3 點；D-004 第 6 點）：一個介面、四個實作。
// - Windows：DPAPI，範圍是「目前的帳號」（platform/windows/vault.ts）。用服務帳號跑時就綁那個服務帳號，別的帳號解不開。
// - 測試用的假實作（這裡的 createMemoryVault）：只放在記憶體，只開模擬行情時才准用。
// - Linux：一律拒絕存真的帳密（platform/linux/）；明確設成 Linux 部署時才是加密的檔（platform/linux/vault.ts、container.ts）。
// 保管處是另外的檔，不放進資料庫；檔的權限只有伺服器的帳號、SYSTEM 與 Administrators。
// 值只從管理通道進來（istock-admin 從鍵盤讀），不接受命令列參數或環境變數；log 模組照 values() 遮蔽。

export class VaultRefusedError extends Error {
  readonly code = 'VAULT_REFUSED';
  constructor(message: string) {
    super(message);
    this.name = 'VaultRefusedError';
  }
}

export interface Vault {
  readonly kind: 'protected' | 'memory' | 'refuse';
  /** 讀保管處的檔、解開到記憶體（啟動時一次）。 */
  load(): Promise<void>;
  set(name: string, value: string): Promise<void>;
  get(name: string): string | undefined;
  names(): string[];
  /** 現在的每一個值（log 遮蔽用）。 */
  values(): string[];
}

/** 名稱：英數字、點、連字號，💡 最多 40 字（例如 sinopac.api-key）。 */
export const isVaultName = (name: unknown): name is string => typeof name === 'string' && /^[a-z][a-z0-9.-]{0,39}$/.test(name);
/** 值：💡 1～4,096 個字，不准換行與控制字元。 */
export const isVaultValue = (value: unknown): value is string => typeof value === 'string' && value.length >= 1 && value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value);

/** 測試用：只放在記憶體。 */
export function createMemoryVault(): Vault {
  const entries = new Map<string, string>();
  return {
    kind: 'memory',
    async load() { /* 沒有檔 */ },
    async set(name, value) {
      if (!isVaultName(name) || !isVaultValue(value)) throw new VaultRefusedError('名稱或值的格式不對');
      entries.set(name, value);
    },
    get: (name) => entries.get(name),
    names: () => [...entries.keys()].sort(),
    values: () => [...entries.values()],
  };
}

/** Linux（雲端開發與 CI）：一律拒絕存真的帳密。 */
export function createRefusingVault(): Vault {
  return {
    kind: 'refuse',
    async load() { /* 沒有檔 */ },
    async set() { throw new VaultRefusedError('這個平台不存真的帳密（只有 Windows 的保管處可以存）'); },
    get: () => undefined,
    names: () => [],
    values: () => [],
  };
}
