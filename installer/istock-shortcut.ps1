# 在桌面建一個「iStock」捷徑，點兩下打開控制面板（installer\istock-panel.ps1）；安裝說明第 16 步。
# 捷徑直接開沒有主控台的 PowerShell（不經過 cmd，不會閃一下黑色視窗），圖示是 assets\icons\istock-mark.ico。
# 已經有同名的捷徑就蓋過去（重跑一次就是更新）。-Desktop <資料夾>：建在別的資料夾（CI 用）。
# 也替控制面板登記 Windows 的身分（AppUserModelID）：右下角跳的通知寫「iStock」、用 iStock 的圖示，不寫「Windows PowerShell」。
# 登記在目前這個使用者的 HKCU\Software\Classes\AppUserModelId\<身分>（名稱 DisplayName、圖示 IconUri），不用系統管理員。
# -AppId：身分，預設 iStock.ControlPanel（CI 用別的，不動到真的那一個）。
[CmdletBinding()]
param(
  [string]$Desktop,
  [ValidatePattern('^iStock\.[A-Za-z0-9.]{1,60}$')][string]$AppId = 'iStock.ControlPanel'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

$Here = $PSScriptRoot
$Repo = Split-Path -Parent $Here
if (-not $Desktop) { $Desktop = [Environment]::GetFolderPath('Desktop') }
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$panel = Join-Path $Here 'istock-panel.ps1'
$icon = Join-Path $Repo 'assets\icons\istock-mark.ico'
$notifyIcon = Join-Path $Repo 'assets\icons\icon-192.png'
foreach ($file in @($powershell, $panel, $icon, $notifyIcon)) { if (-not (Test-Path -LiteralPath $file)) { throw "找不到 $file" } }

$key = "HKCU:\Software\Classes\AppUserModelId\$AppId"
if (-not (Test-Path -LiteralPath $key)) { [void](New-Item -Path $key -Force) }
Set-ItemProperty -LiteralPath $key -Name DisplayName -Value 'iStock'
Set-ItemProperty -LiteralPath $key -Name IconUri -Value $notifyIcon

$path = Join-Path $Desktop 'iStock.lnk'
$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut($path)
$link.TargetPath = $powershell
$link.Arguments = "-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$panel`" -AppId $AppId"
$link.WorkingDirectory = $Here
$link.IconLocation = "$icon,0"
$link.WindowStyle = 7
$link.Description = 'iStock 伺服器的控制面板'
$link.Save()
Write-Host '桌面多了一個「iStock」捷徑：點兩下打開控制面板。'
Write-Host '之前自己建的 istock.cmd、istock-start.cmd、istock-update.cmd 捷徑可以刪掉。'
