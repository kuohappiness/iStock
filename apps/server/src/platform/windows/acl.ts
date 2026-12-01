// Windows 的檔案權限：用 Windows 內建的 icacls 與 whoami，一律用 SID 寫（帳號的顯示名稱會照語系翻譯）。
import { execFileSync } from 'node:child_process';
import { powershellExe, system32 } from './system.ts';

const SYSTEM = 'S-1-5-18';
const ADMINISTRATORS = 'S-1-5-32-544';

let cachedSid: string | undefined;
/** 執行這個程式的帳號的 SID（服務帳號跑時就是服務帳號的）。 */
export function currentSid(): string {
  if (cachedSid) return cachedSid;
  const out = execFileSync(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  const match = /"(S-1-[0-9-]+)"/.exec(out);
  if (!match) throw new Error('查不到目前帳號的 SID');
  cachedSid = match[1]!;
  return cachedSid;
}

/** 只收 SID 的寫法（S-1-5-21-…）：icacls 的參數不會被當成別的東西。 */
export const isSid = (value: string): boolean => /^S-1-\d+(-\d+){1,14}$/.test(value);

/** 拿掉繼承的權限，只給自己、SYSTEM、Administrators 完全控制（資料夾的話，裡面新建的檔也照這樣繼承）；readers 只給讀。 */
export function restrict(path: string, dir: boolean, readers: readonly string[] = []): void {
  for (const sid of readers) if (!isSid(sid)) throw new Error('讀的帳號要寫成 SID');
  const inherit = dir ? '(OI)(CI)' : '';
  const grants = [
    ...[currentSid(), SYSTEM, ADMINISTRATORS].flatMap((sid) => ['/grant:r', `*${sid}:${inherit}F`]),
    ...readers.flatMap((sid) => ['/grant:r', `*${sid}:${inherit}R`]),
  ];
  execFileSync(system32('icacls.exe'), [path, '/inheritance:r', ...grants], { windowsHide: true, stdio: 'ignore' });
}

/** 有哪些 SID 能存取這個檔（用 PowerShell 讀 ACL，照 SID 列出）。 */
export function accessSids(path: string): string[] {
  const script = `$ErrorActionPreference='Stop'; (Get-Acl -LiteralPath $env:ISTOCK_ACL_PATH).Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }`;
  const out = execFileSync(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, ISTOCK_ACL_PATH: path },
  });
  return [...new Set(out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean))];
}

/** 只有自己、SYSTEM、Administrators（與給了的 readers）：多出來的帳號有幾個。 */
export function extraSids(path: string, readers: readonly string[] = []): number {
  const allowed = new Set([currentSid(), SYSTEM, ADMINISTRATORS, ...readers]);
  return accessSids(path).filter((sid) => !allowed.has(sid)).length;
}
