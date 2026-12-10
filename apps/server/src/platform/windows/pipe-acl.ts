// 管理通道具名管道的權限（Windows）。Node 不能設具名管道的權限：不給 readableAll、writableAll 時 libuv 用預設的權限
// （SYSTEM、Administrators、建立的帳號完全控制，Everyone 只讀），給了就開給 Everyone 讀寫。這裡改成只給該給的帳號：
// 伺服器自己、SYSTEM、Administrators 完全控制；readers（使用者自己的帳號，--operator-sid）讀寫；其他帳號什麼都沒有。
// 做法：用 Windows 內建的 PowerShell 5.1，以伺服器自己的帳號打開管道（只要讀寫權限的權利，不讀寫內容），換掉整份 DACL。
// 具名管道的權限是整個名稱共用的（所有實例同一份），之後 libuv 再建的實例照樣適用（W1 探針在 Windows 執行機上驗）。
import { execFile } from 'node:child_process';
import { currentSid, isSid } from './acl.ts';
import { powershellExe } from './system.ts';

const SYSTEM = 'S-1-5-18';
const ADMINISTRATORS = 'S-1-5-32-544';
/** FILE_ALL_ACCESS。 */
const ALL = '0x1f01ff';
/** FILE_GENERIC_READ | FILE_GENERIC_WRITE：Node 的 net.connect 用 GENERIC_READ | GENERIC_WRITE 打開，少一樣就連不上。 */
const READ_WRITE = '0x12019f';

/** 管道的權限（SDDL，保護起來不繼承）。 */
export function pipeSddl(self: string, readers: readonly string[]): string {
  for (const sid of [self, ...readers]) if (!isSid(sid)) throw new Error('帳號要寫成 SID');
  const full = [SYSTEM, ADMINISTRATORS, self].map((sid) => `(A;;${ALL};;;${sid})`).join('');
  return `D:P${full}${readers.map((sid) => `(A;;${READ_WRITE};;;${sid})`).join('')}`;
}

// CreateFile 打開管道會佔一個在等的實例（伺服器那邊收到一個什麼都不送的連線，5 秒後自己斷）；實例都在忙就等一下再試。
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
namespace IStock {
  public static class PipeAcl {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool WaitNamedPipeW(string name, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")]
    static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out IntPtr sd, IntPtr size);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool SetKernelObjectSecurity(IntPtr handle, uint info, IntPtr sd);
    public static void Set(string name, string sddl) {
      IntPtr sd;
      if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, IntPtr.Zero)) throw new Win32Exception();
      try {
        IntPtr invalid = new IntPtr(-1);
        IntPtr handle = invalid;
        for (int i = 0; i < 20 && handle == invalid; i++) {
          // READ_CONTROL | WRITE_DAC；OPEN_EXISTING
          handle = CreateFileW(name, 0x60000, 0, IntPtr.Zero, 3, 0, IntPtr.Zero);
          if (handle != invalid) break;
          int error = Marshal.GetLastWin32Error();
          if (error != 231) throw new Win32Exception(error);
          WaitNamedPipeW(name, 500);
        }
        if (handle == invalid) throw new Win32Exception(231);
        try {
          // DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION
          if (!SetKernelObjectSecurity(handle, 0x80000004, sd)) throw new Win32Exception();
        } finally { CloseHandle(handle); }
      } finally { LocalFree(sd); }
    }
  }
}
'@
[IStock.PipeAcl]::Set($env:ISTOCK_PIPE, $env:ISTOCK_PIPE_SDDL)
`;

/** 把具名管道的權限換成 pipeSddl 那一份。失敗時丟出不帶路徑的錯誤。 */
export function restrictPipe(endpoint: string, readers: readonly string[]): Promise<void> {
  const sddl = pipeSddl(currentSid(), readers);
  return new Promise((resolve, reject) => {
    execFile(powershellExe(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')], {
      windowsHide: true, timeout: 60_000, env: { ...process.env, ISTOCK_PIPE: endpoint, ISTOCK_PIPE_SDDL: sddl },
    }, (error, _stdout, stderr) => (error ? reject(new Error('設不了管理通道的權限', { cause: String(stderr).trim().slice(-400) })) : resolve()));
  });
}
