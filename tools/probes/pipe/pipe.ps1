# W1 探針：管理通道的具名管道，別的帳號能做什麼。只在 GitHub 的 Windows 執行機上跑（用完就丟），不在使用者的電腦上跑。
# 執行機的帳號（管理員）用 Node 聽三種權限的管道：open（帶 --operator-sid 時現在的做法）、default（libuv 預設）、
# narrowed（apps/server/src/platform/windows/pipe-acl.ts 只給 operator）。建兩個一般帳號：operator（代表使用者自己）、other（第三個帳號），看：
# - 連不連得上（讀寫）；
# - 建不建得起同名的實例；建得起來的話，執行機的帳號去連時會不會連到它。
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

$result = [ordered]@{}
function Step([string]$Name, $Value) { $result[$Name] = $Value; Write-Host ("{0}: {1}" -f $Name, $Value) }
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
function Start-As($User, [string]$Action, [string]$Pipe, [string]$File, [int]$Hold = 0) {
  Remove-Item -LiteralPath $File -Force -ErrorAction SilentlyContinue
  Start-Process -FilePath $Ps -Credential $User.cred -LoadUserProfile -WorkingDirectory $Work -PassThru -WindowStyle Hidden `
    -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $Here 'as-user.ps1')`"", '-Action', $Action, '-Pipe', "`"$Pipe`"", '-Out', "`"$File`"", '-Hold', $Hold)
}
function Run-As($User, [string]$Action, [string]$Pipe) {
  $file = Join-Path $Work "$Action-$([guid]::NewGuid().ToString('n')).txt"
  $p = Start-As $User $Action $Pipe $file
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
    if (-not (Wait-For { Test-Path -LiteralPath $ready } 90)) { Step "$mode server" 'not ready'; continue }
    Step "$mode server" (Get-Content -LiteralPath $ready -Raw).Trim()
    Step "$mode operator connects" (Run-As $op 'connect' $pipe)
    Step "$mode other connects" (Run-As $other 'connect' $pipe)
    $file = Join-Path $Work "create-$mode.txt"
    $p = Start-As $other 'create' $pipe $file 20
    [void](Wait-For { (Test-Path -LiteralPath $file) -or $p.HasExited } 60)
    $created = if (Test-Path -LiteralPath $file) { (Get-Content -LiteralPath $file -Raw).Trim() } else { "no-result (exit $($p.ExitCode))" }
    Step "$mode other creates an instance" $created
    if ($created -eq 'created') {
      Step "$mode runner connects 10 times" ((& $Node (Join-Path $Here 'client.mjs') $pipe 10) -join '')
    }
    $p.WaitForExit()
    if (Test-Path -LiteralPath $file) { Step "$mode other instance after" (Get-Content -LiteralPath $file -Raw).Trim() }
    # libuv 每收一個連線再建一個實例：收過好幾個連線之後，新建的實例照樣用同一份權限。
    Step "$mode runner connects 10 more times" ((& $Node (Join-Path $Here 'client.mjs') $pipe 10) -join '')
    Step "$mode other creates an instance (later)" (Run-As $other 'create' $pipe)
    Step "$mode other connects (later)" (Run-As $other 'connect' $pipe)
    Step "$mode operator connects (later)" (Run-As $op 'connect' $pipe)
  }
} finally {
  foreach ($s in $servers) { if (-not $s.HasExited) { Stop-Process -Id $s.Id -Force -ErrorAction SilentlyContinue } }
  Remove-LocalUser -Name 'istockpipeop' -ErrorAction SilentlyContinue
  Remove-LocalUser -Name 'istockpipeother' -ErrorAction SilentlyContinue
}
$result | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $Out 'result.json') -Encoding UTF8
