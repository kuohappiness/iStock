# W1 探針：管理通道的具名管道，別的帳號能做什麼。只在 GitHub 的 Windows 執行機上跑（用完就丟），不在使用者的電腦上跑。
# 執行機的帳號（管理員）用 Node 聽三種權限的管道：open（帶 --operator-sid 時現在的做法）、default（libuv 預設）、
# narrowed（apps/server/src/platform/windows/pipe-acl.ts 只給 operator）。建兩個一般帳號：operator（代表使用者自己）、other（第三個帳號），看：
# - 連不連得上（讀寫）；
# - 建不建得起同名的實例；建得起來的話，執行機的帳號去連時會不會連到它。
# 最後用真的伺服器（apps/server/src/main.ts --operator-sid）再看一次：operator 用 istock-admin 管得了，other 連不上、建不起。
# open、default 只印出來（記錄 Windows 的行為）；narrowed 與真的伺服器和預期不同就失敗（回歸測試）。
# 印出來的只有結果字串；兩個帳號的密碼是當場產生的亂數，不印、用完就刪帳號。
param([Parameter(Mandatory = $true)][string]$Out)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

$Here = $PSScriptRoot
$Node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$Ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$Icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
$Work = Join-Path $env:SystemDrive 'istock-pipe-probe'
New-Item -ItemType Directory -Force -Path $Out, $Work | Out-Null
& $Icacls $Work '/grant' '*S-1-5-32-545:(OI)(CI)M' | Out-Null

$Repo = (Resolve-Path (Join-Path $Here '..\..\..')).Path
$result = [ordered]@{}
$expect = [ordered]@{}
function Step([string]$Name, $Value, $Expected = $null) {
  $result[$Name] = $Value
  if ($null -ne $Expected) { $expect[$Name] = $Expected }
  Write-Host ("{0}: {1}" -f $Name, $Value)
}
$Denied = 'no:UnauthorizedAccessException:0x80070005'
function Wait-For([scriptblock]$Check, [int]$Seconds) {
  $end = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $end) { if (& $Check) { return $true }; Start-Sleep -Milliseconds 200 }
  return [bool](& $Check)
}
function New-ProbeUser([string]$Name) {
  $bytes = New-Object byte[] 24
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $secure = ConvertTo-SecureString ([Convert]::ToBase64String($bytes) + 'aA1!') -AsPlainText -Force
  $user = New-LocalUser -Name $Name -Password $secure -PasswordNeverExpires -AccountNeverExpires
  Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $Name
  & $Icacls (Split-Path -Parent $Node) '/grant' "*$($user.SID.Value):(OI)(CI)RX" '/C' '/Q' | Out-Null
  return @{ cred = New-Object Management.Automation.PSCredential($Name, $secure); sid = $user.SID.Value }
}
function Start-As($User, [string]$Action, [string]$Pipe, [string]$File, [int]$Hold = 0, [string[]]$More = @()) {
  Remove-Item -LiteralPath $File -Force -ErrorAction SilentlyContinue
  Start-Process -FilePath $Ps -Credential $User.cred -LoadUserProfile -WorkingDirectory $Work -PassThru -WindowStyle Hidden `
    -ArgumentList (@('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $Here 'as-user.ps1')`"", '-Action', $Action, '-Pipe', "`"$Pipe`"", '-Out', "`"$File`"", '-Hold', "$Hold") + $More)
}
function Run-As($User, [string]$Action, [string]$Pipe, [string[]]$More = @()) {
  $file = Join-Path $Work "$Action-$([guid]::NewGuid().ToString('n')).txt"
  $p = Start-As $User $Action $Pipe $file 0 $More
  $p.WaitForExit()
  if (Test-Path -LiteralPath $file) { return (Get-Content -LiteralPath $file -Raw).Trim() }
  return "no-result (exit $($p.ExitCode))"
}

$op = New-ProbeUser 'istockpipeop'
$other = New-ProbeUser 'istockpipeother'
$servers = @()
try {
  foreach ($mode in @('open', 'default', 'narrowed')) {
    $pipe = "\\.\pipe\istock-probe-$mode-$([guid]::NewGuid().ToString('n').Substring(0, 8))"
    $ready = Join-Path $Work "ready-$mode.txt"
    $server = Start-Process -FilePath $Node -PassThru -WindowStyle Hidden -ArgumentList @("`"$(Join-Path $Here 'server.mjs')`"", "`"$pipe`"", $mode, "`"$ready`"", $op.sid)
    $servers += $server
    $n = $mode -eq 'narrowed'
    $d = $mode -eq 'default'
    # 沒就緒也要算不符（R1-3）：不然 narrowed 之後帶預期值的步驟全被跳過，照樣 0 項不符。
    if (-not (Wait-For { Test-Path -LiteralPath $ready } 90)) { Step "$mode server" 'not ready' $(if ($n) { 'ready' }); continue }
    Step "$mode server" (Get-Content -LiteralPath $ready -Raw).Trim() $(if ($n) { 'ready' })
    Step "$mode operator connects" (Run-As $op 'connect' $pipe) $(if ($n) { 'connected:server' } elseif ($d) { $Denied })
    Step "$mode other connects" (Run-As $other 'connect' $pipe) $(if ($n -or $d) { $Denied })
    $file = Join-Path $Work "create-$mode.txt"
    $p = Start-As $other 'create' $pipe $file 20
    [void](Wait-For { (Test-Path -LiteralPath $file) -or $p.HasExited } 60)
    $created = if (Test-Path -LiteralPath $file) { (Get-Content -LiteralPath $file -Raw).Trim() } else { "no-result (exit $($p.ExitCode))" }
    Step "$mode other creates an instance" $created $(if ($n -or $d) { $Denied })
    if ($created -eq 'created') {
      Step "$mode runner connects 10 times" ((& $Node (Join-Path $Here 'client.mjs') $pipe 10) -join '')
    }
    $p.WaitForExit()
    if (Test-Path -LiteralPath $file) { Step "$mode other instance after" (Get-Content -LiteralPath $file -Raw).Trim() }
    # libuv 每收一個連線再建一個實例：收過好幾個連線之後，新建的實例照樣用同一份權限。
    Step "$mode runner connects 10 more times" ((& $Node (Join-Path $Here 'client.mjs') $pipe 10) -join '')
    Step "$mode other creates an instance (later)" (Run-As $other 'create' $pipe) $(if ($n -or $d) { $Denied })
    Step "$mode other connects (later)" (Run-As $other 'connect' $pipe) $(if ($n -or $d) { $Denied })
    Step "$mode operator connects (later)" (Run-As $op 'connect' $pipe) $(if ($n) { 'connected:server' } elseif ($d) { $Denied })
    # 對照組（R1-4）：同一個建實例的做法，operator（讀寫的權利裡含建實例）建得起來；open 時 other 也建得起來。
    # 這兩個不是 created 的話，上面 other 的「拒絕」可能是建法本身壞了，不是權限擋下的。
    Step "$mode operator creates an instance" (Run-As $op 'create' $pipe) $(if ($n) { 'created' } elseif ($d) { $Denied })
    if ($mode -eq 'open') { $expect["$mode other creates an instance"] = 'created' }
  }

  # ── 真的伺服器 ──
  $data = Join-Path $Work 'server-data'
  $main = Join-Path $Repo 'apps\server\src\main.ts'
  $cli = Join-Path $Repo 'apps\server\src\admin-cli.ts'
  $started = Get-Date
  $server = Start-Process -FilePath $Node -PassThru -WindowStyle Hidden -WorkingDirectory $Repo `
    -ArgumentList @("`"$main`"", '--data-dir', "`"$data`"", '--port', '8795', '--operator-sid', $op.sid, '--day', '2026-12-01', '--start-at', '09:00')
  $servers += $server
  # 通行碼的檔在設好管道的權限之後才寫：檔出現、執行機的帳號（Administrators）用 istock-admin 連得上，就算好了。
  $ready = Wait-For { (Test-Path -LiteralPath (Join-Path $data 'admin\admin.key')) -and $(& $Node $cli status --data-dir $data *> $null; $LASTEXITCODE -eq 0) } 120
  Step 'server admin channel ready' $ready $true
  Write-Host ("server admin channel ready after {0:n1} s" -f ((Get-Date) - $started).TotalSeconds)
  $pipe = (& $Node --input-type=module -e "const { windows } = await import(process.argv[1]); console.log(windows.adminEndpoint(process.argv[2]));" `
    ([Uri](Join-Path $Repo 'apps\server\src\platform\windows\index.ts')).AbsoluteUri $data).Trim()
  $adminArgs = @('-Node', "`"$Node`"", '-Cli', "`"$cli`"", '-Data', "`"$data`"")
  Step 'server: operator istock-admin status' (Run-As $op 'admin' $pipe $adminArgs) 'exit:0'
  # other 讀不到通行碼的檔，istock-admin 在連管道之前就停了：這一步驗的是通行碼檔的權限，管道由下兩步驗。
  Step 'server: other istock-admin status (cannot read the pass-code)' (Run-As $other 'admin' $pipe $adminArgs) 'exit:1'
  Step 'server: other connects' (Run-As $other 'connect' $pipe) $Denied
  Step 'server: other creates an instance' (Run-As $other 'create' $pipe) $Denied
  Step 'server: operator istock-admin status (later)' (Run-As $op 'admin' $pipe $adminArgs) 'exit:0'
} finally {
  foreach ($s in $servers) { if (-not $s.HasExited) { Stop-Process -Id $s.Id -Force -ErrorAction SilentlyContinue } }
  Remove-LocalUser -Name 'istockpipeop' -ErrorAction SilentlyContinue
  Remove-LocalUser -Name 'istockpipeother' -ErrorAction SilentlyContinue
}
$result | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $Out 'result.json') -Encoding UTF8
$mismatch = @($expect.Keys | Where-Object { "$($result[$_])" -ne "$($expect[$_])" })
Write-Host "--- differs from the expectation: $($mismatch.Count) ---"
foreach ($k in $mismatch) { Write-Host "$k : got $($result[$k]), expected $($expect[$k])" }
if ($mismatch.Count -gt 0) { exit 1 }
