// 第 8 段的量測與 check-secrets 在 Windows 上的做法。PowerShell 用 System32 底下的完整路徑（system.ts 的理由）。
// - 取樣：常駐一個 PowerShell（每 10 秒另開一個會讓 CPU 的數字失真），每次給它根的程序編號，回所有子孫的
//   私人工作集（Win32_PerfRawData_PerfProc_Process 的 WorkingSetPrivate）與 CPU 時間；它自己的私人工作集另外回。
//   一次沒在時間內回就結束它，下一次重開（不然晚到的那一行會被當成下一次的）。
// - 指令歷史：APPDATA 底下的 Microsoft\Windows\PowerShell\PSReadLine。
// - 命令列：Get-CimInstance Win32_Process（一般帳號讀不到別的帳號的程序的命令列，那幾個是空的）。
import { execFile, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { win32 } from 'node:path';
import { createInterface } from 'node:readline';
import type { MeasurePlatform, Sampler } from '../types.ts';

const systemRoot = () => process.env['SystemRoot'] || 'C:\\Windows';
const powershell = () => win32.join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const SAMPLER_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  'while ($null -ne ($line = [Console]::In.ReadLine())) {',
  '  $root = [int]$line',
  '  $procs = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId)',
  '  $keep = New-Object System.Collections.Generic.HashSet[int]; [void]$keep.Add($root)',
  '  do { $n = $keep.Count; foreach ($p in $procs) { if ($keep.Contains([int]$p.ParentProcessId) -and $p.ProcessId -ne $PID) { [void]$keep.Add([int]$p.ProcessId) } } } while ($keep.Count -ne $n)',
  '  $perf = @{}; foreach ($q in @(Get-CimInstance Win32_PerfRawData_PerfProc_Process -Property IDProcess,WorkingSetPrivate)) { $perf[[int]$q.IDProcess] = [int64]$q.WorkingSetPrivate }',
  '  $out = foreach ($id in $keep) { $g = Get-Process -Id $id; if ($g) { @{ i = $id; w = $perf[$id]; c = [int64]$g.TotalProcessorTime.TotalMilliseconds } } }',
  '  $me = $perf[$PID]',
  '  [Console]::Out.WriteLine((@{ l = @($out); s = $me } | ConvertTo-Json -Compress -Depth 4)); [Console]::Out.Flush()',
  '}',
].join('\n');

function windowsSampler(): Sampler {
  let child: ChildProcessWithoutNullStreams | undefined;
  let waiting: ((line: string | undefined) => void) | undefined;
  const ensure = () => {
    if (child && child.exitCode === null) return child;
    const c = spawn(powershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SAMPLER_SCRIPT], { windowsHide: true });
    child = c;
    // 沒接 error 的話，PowerShell 起不來或寫進已經結束的程序時，整個伺服器會結束。
    c.on('error', () => { if (child === c) child = undefined; const w = waiting; waiting = undefined; w?.(undefined); });
    c.stdin.on('error', () => {});
    createInterface({ input: c.stdout }).on('line', (line) => { const w = waiting; waiting = undefined; w?.(line); });
    c.once('exit', () => { if (child === c) child = undefined; const w = waiting; waiting = undefined; w?.(undefined); });
    c.stderr.resume();
    return c;
  };
  return {
    sample(rootPid) {
      return new Promise((resolve) => {
        if (waiting) { resolve(undefined); return; }
        const c = ensure();
        const timer = setTimeout(() => { waiting = undefined; c.kill(); resolve(undefined); }, 30_000);
        timer.unref?.();
        waiting = (line) => {
          clearTimeout(timer);
          if (line === undefined) { resolve(undefined); return; }
          try {
            const value = JSON.parse(line) as { l?: { i: number; w?: number | null; c?: number }[]; s?: number | null };
            // 讀不到私人工作集（效能計數器的權限）時當成取樣失敗，不寫成 0。
            if (!value.l?.length || value.l.some((p) => typeof p.w !== 'number' || typeof p.c !== 'number')) { resolve(undefined); return; }
            resolve({ list: (value.l ?? []).map((p) => ({ pid: p.i, privateBytes: p.w ?? 0, cpuMs: p.c ?? 0 })), ...(typeof value.s === 'number' ? { samplerBytes: value.s } : {}) });
          } catch { resolve(undefined); }
        };
        c.stdin.write(`${rootPid}\n`);
      });
    },
    close() { child?.stdin.end(); child = undefined; },
  };
}

export const windowsMeasure: MeasurePlatform = {
  sampler: windowsSampler,
  historyDirs() {
    const appData = process.env['APPDATA'];
    return appData ? [win32.join(appData, 'Microsoft', 'Windows', 'PowerShell', 'PSReadLine')] : [];
  },
  appDataDirs: () => [process.env['APPDATA'], process.env['LOCALAPPDATA']].filter((d): d is string => Boolean(d)),
  commandLines() {
    const script = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }';
    return new Promise((resolve) => {
      execFile(powershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }, (error, out) => resolve(error ? undefined : out.split(/\r?\n/)));
    });
  },
};
