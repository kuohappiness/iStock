# 開發用：把 iStock 的伺服器註冊成 Windows 服務，用虛擬服務帳號（NT SERVICE\<名稱>，沒有密碼）跑（docs/tasks/skeleton.md 6b）。
# 正式的安裝檔在開放給別人之前做；這支給骨架的第 8 段與執行機上的探針用。
#
# 用法（要用「以系統管理員身分執行」的 PowerShell）：
#   powershell -ExecutionPolicy Bypass -File installer\dev-service.ps1 -Name istock
#   powershell -ExecutionPolicy Bypass -File installer\dev-service.ps1 -Name istock -Uninstall
#
# 做的事：
# 1. 下載固定版本的 WinSW（把一般程式包成 Windows 服務的工具），核對寫死的 SHA-256，對不上就停。
# 2. 用 WinSW 註冊服務，再把服務的帳號換成虛擬服務帳號（Windows 自己管的帳號，沒有密碼可以外洩）。
# 3. 資料夾（保管處、行情的資料庫、shioaji 的登入暫存都在這裡）只有這個服務帳號、SYSTEM、Administrators 進得去。
#    服務的 log 資料夾也一樣。repo 與 node 給服務帳號讀與執行。
# 4. 伺服器帶 --operator-sid：執行這支腳本的帳號讀得到管理通道的通行碼，可以用 istock-admin 管它。
#
# 不做：不設開機自動啟動（加 -AutoStart 才設）、不改防火牆、不存任何帳密。移除時不刪資料夾（裡面有保管處），要刪自己刪。
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][ValidatePattern('^istock[a-z0-9-]{0,30}$')][string]$Name,
  [string]$DataDir,
  [ValidateRange(1024, 65535)][int]$Port = 8700,
  [string]$OperatorSid,
  [switch]$NoOperator,
  [string[]]$ServerArgs = @(),
  [switch]$NoRestart,
  [switch]$AutoStart,
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

# WinSW 2.12.0（https://github.com/winsw/winsw/releases/tag/v2.12.0 的 WinSW-x64.exe；2026-12-01 下載時記下的雜湊）。
$WinswVersion = '2.12.0'
$WinswUrl = "https://github.com/winsw/winsw/releases/download/v$WinswVersion/WinSW-x64.exe"
$WinswSha256 = '05b82d46ad331cc16bdc00de5c6332c1ef818df8ceefcd49c726553209b3a0da'

$System32 = Join-Path $env:SystemRoot 'System32'
$Icacls = Join-Path $System32 'icacls.exe'
$Sc = Join-Path $System32 'sc.exe'
$SYSTEM = '*S-1-5-18'
$ADMINS = '*S-1-5-32-544'

function Assert-Admin {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw '要用「以系統管理員身分執行」的 PowerShell 跑這支腳本' }
}

function Invoke-Checked([string]$File, [string[]]$Arguments) {
  & $File @Arguments | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "$([IO.Path]::GetFileName($File)) 失敗（結束代碼 $LASTEXITCODE）" }
}

function Get-Sha256([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }

function Get-Winsw([string]$Dir) {
  $cached = Join-Path $Dir "WinSW-$WinswVersion-x64.exe"
  if (-not (Test-Path -LiteralPath $cached) -or (Get-Sha256 $cached) -ne $WinswSha256) {
    New-Item -ItemType Directory -Force -Path $Dir | Out-Null
    $tmp = "$cached.download"
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -UseBasicParsing -Uri $WinswUrl -OutFile $tmp
    if ((Get-Sha256 $tmp) -ne $WinswSha256) { Remove-Item -LiteralPath $tmp -Force; throw 'WinSW 的雜湊對不上：不使用（可能被換掉了）' }
    Move-Item -LiteralPath $tmp -Destination $cached -Force
  }
  return $cached
}

# 只有服務帳號、SYSTEM、Administrators（拿掉繼承）。
function Set-Private([string]$Path, [string]$Account) {
  New-Item -ItemType Directory -Force -Path $Path | Out-Null
  Invoke-Checked $Icacls @($Path, '/inheritance:r', '/grant:r', "${SYSTEM}:(OI)(CI)F", '/grant:r', "${ADMINS}:(OI)(CI)F", '/grant:r', "${Account}:(OI)(CI)M")
}

Assert-Admin
$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Base = Join-Path $env:ProgramData 'iStock'
$ServiceDir = Join-Path (Join-Path $Base 'service') $Name
$Exe = Join-Path $ServiceDir "$Name.exe"
$Account = "NT SERVICE\$Name"
if (-not $DataDir) { $DataDir = Join-Path (Join-Path $Base 'data') $Name }
$Node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$NodeDir = Split-Path -Parent $Node

if ($Uninstall) {
  if (Test-Path -LiteralPath $Exe) {
    & $Exe stop | Out-Null
    & $Exe uninstall | Out-Null
  }
  foreach ($path in @($Repo, $NodeDir)) { & $Icacls $path '/remove:g' $Account '/C' '/Q' | Out-Null }
  if (Test-Path -LiteralPath $ServiceDir) { Remove-Item -LiteralPath $ServiceDir -Recurse -Force }
  Write-Host "已移除服務 $Name。資料夾沒有刪（裡面有保管處）：不要了的話自己刪 $DataDir"
  return
}

if (Get-Service -Name $Name -ErrorAction SilentlyContinue) { throw "已經有叫 $Name 的服務：先用 -Uninstall 移除" }
if ($NoOperator) { $OperatorSid = '' }
elseif (-not $OperatorSid) { $OperatorSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
if ($OperatorSid -and $OperatorSid -notmatch '^S-1-5-21(-\d{1,10}){4}$') { throw '-OperatorSid 要寫成本機或網域帳號的 SID（S-1-5-21-…）' }

New-Item -ItemType Directory -Force -Path $ServiceDir | Out-Null
$winsw = Get-Winsw (Join-Path $Base 'tools')
Copy-Item -LiteralPath $winsw -Destination $Exe -Force
if ((Get-Sha256 $Exe) -ne $WinswSha256) { throw 'WinSW 的雜湊對不上：不使用' }

$esc = { param($s) [Security.SecurityElement]::Escape($s) }
$main = Join-Path $Repo 'apps\server\src\main.ts'
$arguments = @("`"$main`"", '--data-dir', "`"$DataDir`"", '--port', "$Port")
if ($OperatorSid) { $arguments += @('--operator-sid', $OperatorSid) }
foreach ($a in $ServerArgs) {
  if ($a -notmatch '^[A-Za-z0-9:._/-]+$') { throw "伺服器的參數只收英數字與 :._/-：$a" }
  $arguments += $a
}
$failure = if ($NoRestart) { 'none' } else { 'restart' }
$startMode = if ($AutoStart) { 'Automatic' } else { 'Manual' }
$xml = @"
<service>
  <id>$(& $esc $Name)</id>
  <name>iStock ($(& $esc $Name))</name>
  <description>iStock server (development)</description>
  <executable>$(& $esc $Node)</executable>
  <arguments>$(& $esc ($arguments -join ' '))</arguments>
  <workingdirectory>$(& $esc $DataDir)</workingdirectory>
  <startmode>$startMode</startmode>
  <stoptimeout>15 sec</stoptimeout>
  <onfailure action="$failure" delay="10 sec"/>
  <logpath>$(& $esc (Join-Path $ServiceDir 'logs'))</logpath>
  <log mode="roll-by-size"><sizeThreshold>1024</sizeThreshold><keepFiles>3</keepFiles></log>
</service>
"@
[IO.File]::WriteAllText((Join-Path $ServiceDir "$Name.xml"), $xml, (New-Object Text.UTF8Encoding($false)))

Invoke-Checked $Exe @('install')
# 虛擬服務帳號：不給密碼（Windows 自己管）。
Invoke-Checked $Sc @('config', $Name, 'obj=', $Account)

Set-Private $DataDir $Account
Set-Private (Join-Path $ServiceDir 'logs') $Account
foreach ($path in @($Repo, $NodeDir)) { Invoke-Checked $Icacls @($path, '/grant', "${Account}:(OI)(CI)RX", '/C', '/Q') }

Write-Host "已註冊服務 $Name（帳號 $Account，埠 $Port）。"
Write-Host "啟動：Start-Service $Name；停止：Stop-Service $Name"
if ($OperatorSid) { Write-Host "管它：pnpm istock-admin status --data-dir `"$DataDir`"" }
