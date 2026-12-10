# W1 探針用別的帳號跑的那一半（tools/probes/pipe/pipe.ps1 叫）。結果只寫一個短字串到 -Out。
#   connect：當用戶端連 -Pipe（讀寫），讀第一行。
#   create：用同一個名稱建一個管道實例；建得起來就等 -Hold 秒，有人連上就送一行 "other"。
#   admin：用 istock-admin 的 status 連真的伺服器（-Node、-Cli、-Data），寫結束代碼。
param([string]$Action, [string]$Pipe, [string]$Out, [int]$Hold = 0, [string]$Node = '', [string]$Cli = '', [string]$Data = '')
$ErrorActionPreference = 'Stop'
$short = $Pipe -replace '^\\\\\.\\pipe\\', ''
function Put([string]$Text) { Set-Content -LiteralPath $Out -Value $Text -Encoding ASCII }
function Why($e) { $x = $e.Exception; while ($x.InnerException) { $x = $x.InnerException }; '{0}:0x{1:x8}' -f $x.GetType().Name, $x.HResult }
if ($Action -eq 'admin') {
  # PowerShell 5.1 在 Stop 下把原生程式的標準錯誤當成終止錯誤：這一步改成 Continue，才拿得到結束代碼。
  $ErrorActionPreference = 'Continue'
  & $Node $Cli status --data-dir $Data *> $null
  Put ('exit:' + $LASTEXITCODE)
  exit 0
}
if ($Action -eq 'connect') {
  try {
    $c = New-Object IO.Pipes.NamedPipeClientStream('.', $short, [IO.Pipes.PipeDirection]::InOut)
    $c.Connect(3000)
    $r = New-Object IO.StreamReader($c)
    Put ('connected:' + $r.ReadLine())
    $c.Dispose()
  } catch { Put ('no:' + (Why $_)) }
  exit 0
}
try {
  $s = New-Object IO.Pipes.NamedPipeServerStream($short, [IO.Pipes.PipeDirection]::InOut, -1, [IO.Pipes.PipeTransmissionMode]::Byte, [IO.Pipes.PipeOptions]::Asynchronous)
} catch { Put ('no:' + (Why $_)); exit 0 }
Put 'created'
if ($Hold -gt 0) {
  $wait = $s.BeginWaitForConnection($null, $null)
  if ($wait.AsyncWaitHandle.WaitOne($Hold * 1000)) {
    $s.EndWaitForConnection($wait)
    $bytes = [Text.Encoding]::ASCII.GetBytes("other`n")
    $s.Write($bytes, 0, $bytes.Length)
    $s.Flush()
    Start-Sleep -Milliseconds 300
    Put 'created:client-landed'
  } else { Put 'created:no-client' }
}
$s.Dispose()
