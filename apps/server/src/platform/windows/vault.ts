// Windows 的帳密保管處：DPAPI，範圍是「目前的帳號」（docs/tasks/skeleton.md 4b 第 3 點；D-004 第 6 點）。
// - 💡 用 Windows 內建的 PowerShell 5.1 呼叫 ProtectedData，不另外附程式。程式本身經 -EncodedCommand 給（命令列裡只有程式，
//   沒有任何值）；要加密或解開的值一行一個、先轉 base64，從標準輸入交給它。帳密不放在命令列與環境變數：
//   同一台電腦上的其他程式看得到命令列（4-13 在 Windows 的執行機驗）。
// - 保管處的檔（JSON）只存加密過的 base64，權限只有伺服器的帳號、SYSTEM、Administrators。
// - 太慢或被防毒軟體擋，改用小輔助程式（D-004 第 1 點），介面不變。
import { spawn } from 'node:child_process';
import { powershellExe } from './system.ts';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isVaultName, isVaultValue, VaultRefusedError } from '../../vault/vault.ts';
import type { Vault } from '../../vault/vault.ts';
import { restrict } from './acl.ts';

const SCRIPT = (mode: 'Protect' | 'Unprotect') => `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
$text = [Console]::In.ReadToEnd()
foreach ($line in ($text -split "\`n")) {
  $line = $line.Trim()
  if ($line.Length -eq 0) { continue }
  $bytes = [Convert]::FromBase64String($line)
  $out = [System.Security.Cryptography.ProtectedData]::${mode}($bytes, $null, $scope)
  [Console]::Out.WriteLine([Convert]::ToBase64String($out))
}
`;

const encoded = (script: string) => Buffer.from(script, 'utf16le').toString('base64');

export interface DpapiHooks {
  /** 測試用（4-13）：PowerShell 已經啟動、值還沒送進去時呼叫。 */
  beforeInput?: (pid: number | undefined) => Promise<void>;
}

/** 一次加密或解開好幾個值（base64 進、base64 出，順序一樣）。 */
export async function runDpapi(mode: 'Protect' | 'Unprotect', inputs: readonly string[], hooks: DpapiHooks = {}): Promise<string[]> {
  if (!inputs.length) return [];
  const child = spawn(powershellExe(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded(SCRIPT(mode))], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const out: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
  // 錯誤輸出可能帶路徑：讀掉、不轉交。
  child.stderr.resume();
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  if (hooks.beforeInput) await hooks.beforeInput(child.pid);
  child.stdin.end(`${inputs.join('\n')}\n`);
  const code = await exited;
  if (code !== 0) throw new Error(`DPAPI 的 PowerShell 結束代碼 ${code}`);
  const lines = Buffer.concat(out).toString('utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines.length !== inputs.length) throw new Error('DPAPI 回來的個數不對');
  return lines;
}

interface VaultFile { format: 1; entries: Record<string, string> }

export function createDpapiVault(file: string): Vault {
  const values = new Map<string, string>();
  let stored: Record<string, string> = {};

  const save = () => {
    const tmp = `${file}.tmp`;
    // 真的寫到硬碟才換名：斷電留下空的檔的話，裡面帳務檔的鑰匙就沒了，加密的帳務再也打不開。
    writeFileSync(tmp, JSON.stringify({ format: 1, entries: stored } satisfies VaultFile), { flush: true });
    restrict(tmp, false);
    renameSync(tmp, file);
  };

  return {
    kind: 'protected',
    async load() {
      values.clear();
      stored = {};
      if (!existsSync(file)) return;
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<VaultFile>;
      if (parsed.format !== 1 || typeof parsed.entries !== 'object' || parsed.entries === null) throw new Error('保管處的檔看不懂');
      const names = Object.keys(parsed.entries).filter(isVaultName).sort();
      stored = Object.fromEntries(names.map((n) => [n, String(parsed.entries![n])]));
      const plain = await runDpapi('Unprotect', names.map((n) => stored[n]!));
      names.forEach((name, i) => values.set(name, Buffer.from(plain[i]!, 'base64').toString('utf8')));
    },
    async set(name, value) {
      if (!isVaultName(name) || !isVaultValue(value)) throw new VaultRefusedError('名稱或值的格式不對');
      const [protectedValue] = await runDpapi('Protect', [Buffer.from(value, 'utf8').toString('base64')]);
      stored[name] = protectedValue!;
      save();
      values.set(name, value);
    },
    get: (name) => values.get(name),
    names: () => [...values.keys()].sort(),
    values: () => [...values.values()],
  };
}
