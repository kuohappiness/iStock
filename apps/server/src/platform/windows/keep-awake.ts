// 保持清醒（docs/tasks/skeleton.md 6b；D-004 第 1 點）：向 Windows 要求不睡眠。
// - SetThreadExecutionState 的要求跟著呼叫它的執行緒：執行緒結束就失效。所以開一個常駐的 PowerShell（Windows 內建的 5.1），
//   它要求之後就等標準輸入；伺服器關掉標準輸入（放掉、或伺服器自己結束）時它讀到結尾、結束，要求跟著失效。伺服器當掉也不會留著。
// - 只要求「系統不睡」（ES_SYSTEM_REQUIRED），不要求螢幕不關。要求會出現在 `powercfg /requests` 的 SYSTEM 一欄（6-6 在執行機上驗）。
import { spawn } from 'node:child_process';
import type { KeepAwakeHold } from '../types.ts';
import { powershellExe } from './system.ts';

const SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace IStock -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'
# ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x1)
if ([IStock.Power]::SetThreadExecutionState([uint32]2147483649) -eq 0) { exit 3 }
[Console]::Out.WriteLine('held')
[void][Console]::In.ReadToEnd()
`;

export function keepAwake(): KeepAwakeHold {
  const child = spawn(powershellExe(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')], {
    windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
  });
  let released = false;
  const listeners: (() => void)[] = [];
  // 起不來（找不到 PowerShell、權限）時只有 error 與 close、沒有 exit：兩種都當成結束，只通知一次（補審 126①；
  // 不然核心以為還握著，整天不再要求）。
  let ended = false;
  const end = () => { if (ended) return; ended = true; if (!released) for (const fn of listeners) fn(); };
  child.once('exit', end);
  child.once('error', end);
  child.stdin?.on('error', () => { /* 它先結束了 */ });
  return {
    release() {
      if (released) return;
      released = true;
      child.stdin?.end();
      // 正常是讀到結尾就結束；過 5 秒還在就直接結束它。
      const timer = setTimeout(() => { if (child.exitCode === null) child.kill(); }, 5_000);
      timer.unref();
    },
    onExit(listener) { listeners.push(listener); },
  };
}
