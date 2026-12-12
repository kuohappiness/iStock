# 在桌面建一個「iStock」捷徑，點兩下打開控制面板（installer\istock-panel.ps1）；安裝說明第 16 步。
# 捷徑直接開沒有主控台的 PowerShell（不經過 cmd，不會閃一下黑色視窗），圖示是 assets\icons\istock-mark.ico。
# 已經有同名的捷徑就蓋過去（重跑一次就是更新）。-Desktop <資料夾>：建在別的資料夾（CI 用）。
[CmdletBinding()]
param([string]$Desktop)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

$Here = $PSScriptRoot
$Repo = Split-Path -Parent $Here
if (-not $Desktop) { $Desktop = [Environment]::GetFolderPath('Desktop') }
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$panel = Join-Path $Here 'istock-panel.ps1'
$icon = Join-Path $Repo 'assets\icons\istock-mark.ico'
foreach ($file in @($powershell, $panel, $icon)) { if (-not (Test-Path -LiteralPath $file)) { throw "找不到 $file" } }

$path = Join-Path $Desktop 'iStock.lnk'
$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut($path)
$link.TargetPath = $powershell
$link.Arguments = "-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$panel`""
$link.WorkingDirectory = $Here
$link.IconLocation = "$icon,0"
$link.WindowStyle = 7
$link.Description = 'iStock 伺服器的控制面板'
$link.Save()
Write-Host '桌面多了一個「iStock」捷徑：點兩下打開控制面板。'
Write-Host '之前自己建的 istock.cmd、istock-start.cmd、istock-update.cmd 捷徑可以刪掉。'
