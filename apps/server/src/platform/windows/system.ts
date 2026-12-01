// Windows 內建的工具一律用完整路徑叫：照 PATH 找的話，排在前面的同名程式（例如 Git for Windows 的 whoami）會先被找到，
// 結果看不懂、權限沒設好；有人在 PATH 前面放一個假的，也能拿到要加密的值。
import { win32 } from 'node:path';

const root = () => process.env['SystemRoot'] || 'C:\\Windows';

/** System32 底下的工具（whoami.exe、icacls.exe）。 */
export const system32 = (exe: string): string => win32.join(root(), 'System32', exe);

/** Windows PowerShell 5.1（每台 Windows 都有）。 */
export const powershellExe = (): string => win32.join(root(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
