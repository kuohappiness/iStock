# iStock 伺服器的控制面板（開發期間）：一個小視窗，顯示伺服器現在是開著還是關著，三個按鈕「開始」「更新」「關閉」。
# 點兩下 installer\istock.cmd（可以放成桌面捷徑）打開；安裝說明第 16 步。
# 按鈕只是打開同一個資料夾裡的 istock-start.cmd、istock-update.cmd、istock-stop.cmd（新的視窗顯示過程，看完按任意鍵關掉），
# 判斷與權限都在那三支（tools\start-server.mjs、update-server.mjs、stop-server.mjs）；這裡只用 Get-Service 讀狀態，不改任何設定。
# -Check：不顯示視窗，印出狀態與三個按鈕能不能按就結束（CI 用）。
[CmdletBinding()]
param(
  [ValidatePattern('^istock[a-z0-9-]{0,30}$')][string]$Name = 'istock',
  [switch]$Check
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
# 視窗是從沒有主控台的 PowerShell 開的：出錯時跳一個訊息框，不會什麼都沒發生（-Check 照常丟錯給 CI 看）。
trap {
  if ($Check) { break }
  [void][System.Windows.Forms.MessageBox]::Show("iStock 控制面板出錯：$($_.Exception.Message)", 'iStock')
  exit 1
}

$Here = $PSScriptRoot
$script:busy = $null
$script:busyLabel = ''

$font = New-Object System.Drawing.Font('Microsoft JhengHei UI', 11)
$form = New-Object System.Windows.Forms.Form
$form.Text = 'iStock 伺服器'
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.ClientSize = New-Object System.Drawing.Size(372, 178)
$form.Font = $font

$status = New-Object System.Windows.Forms.Label
$status.Location = New-Object System.Drawing.Point(20, 18)
$status.Size = New-Object System.Drawing.Size(332, 30)
$status.Font = New-Object System.Drawing.Font('Microsoft JhengHei UI', 14, [System.Drawing.FontStyle]::Bold)
$form.Controls.Add($status)

$hint = New-Object System.Windows.Forms.Label
$hint.Location = New-Object System.Drawing.Point(20, 52)
$hint.Size = New-Object System.Drawing.Size(332, 40)
$hint.ForeColor = [System.Drawing.Color]::DimGray
$hint.Font = New-Object System.Drawing.Font('Microsoft JhengHei UI', 9)
$form.Controls.Add($hint)

function New-Button([string]$Text, [int]$X) {
  $b = New-Object System.Windows.Forms.Button
  $b.Text = $Text
  $b.Location = New-Object System.Drawing.Point($X, 104)
  $b.Size = New-Object System.Drawing.Size(104, 50)
  $form.Controls.Add($b)
  return $b
}
$startButton = New-Button '開始' 20
$updateButton = New-Button '更新' 134
$stopButton = New-Button '關閉' 248

# 讀服務的狀態，決定字與按鈕。另一個按鈕開的視窗還沒關之前，三個按鈕都不能按（不會同時開兩件事）。
function Update-Panel {
  if ($script:busy -and -not $script:busy.HasExited) {
    $status.Text = "正在$($script:busyLabel)…"
    $status.ForeColor = [System.Drawing.Color]::DarkOrange
    $hint.Text = '過程在另一個視窗；看完按任意鍵關掉它，這裡就能再按。'
    foreach ($b in @($startButton, $updateButton, $stopButton)) { $b.Enabled = $false }
    return
  }
  $script:busy = $null
  $service = Get-Service -Name $Name -ErrorAction SilentlyContinue
  if (-not $service) {
    $status.Text = '找不到 iStock 的服務'
    $status.ForeColor = [System.Drawing.Color]::Firebrick
    $hint.Text = '先照安裝說明（installer\README.md）第 11 步註冊服務。'
    foreach ($b in @($startButton, $updateButton, $stopButton)) { $b.Enabled = $false }
    return
  }
  $state = "$($service.Status)"
  switch ($state) {
    'Running' { $status.Text = '● 伺服器開著'; $status.ForeColor = [System.Drawing.Color]::ForestGreen; $hint.Text = '手機、平板連得上。' }
    'Stopped' { $status.Text = '● 伺服器關著'; $status.ForeColor = [System.Drawing.Color]::Gray; $hint.Text = '手機、平板連不上；按「開始」啟動。' }
    'StartPending' { $status.Text = '● 伺服器啟動中'; $status.ForeColor = [System.Drawing.Color]::DarkOrange; $hint.Text = '' }
    'StopPending' { $status.Text = '● 伺服器關閉中'; $status.ForeColor = [System.Drawing.Color]::DarkOrange; $hint.Text = '' }
    default { $status.Text = "● 伺服器：$state"; $status.ForeColor = [System.Drawing.Color]::DarkOrange; $hint.Text = '' }
  }
  $startButton.Enabled = ($state -eq 'Stopped')
  $updateButton.Enabled = $true
  $stopButton.Enabled = ($state -eq 'Running')
}

# 在新的視窗跑同一個資料夾裡的 .cmd（帶服務名稱）。
# 檔不在（例如還沒更新到有這支的版本）或打不開時跳訊息框，面板不關。
function Invoke-Step([string]$File, [string]$Label) {
  try {
    $path = Join-Path $Here $File
    if (-not (Test-Path -LiteralPath $path)) { throw "找不到 $File：先按「更新」拿到新版。" }
    $script:busy = Start-Process -FilePath $path -ArgumentList @('--service', $Name) -WorkingDirectory $Here -PassThru
    $script:busyLabel = $Label
  } catch {
    [void][System.Windows.Forms.MessageBox]::Show("沒有$($Label)：$($_.Exception.Message)", 'iStock')
  }
  Update-Panel
}
$startButton.Add_Click({ Invoke-Step 'istock-start.cmd' '開始' })
$updateButton.Add_Click({ Invoke-Step 'istock-update.cmd' '更新' })
$stopButton.Add_Click({ Invoke-Step 'istock-stop.cmd' '關閉' })

Update-Panel
if ($Check) {
  Write-Output "$($status.Text)|start=$($startButton.Enabled)|update=$($updateButton.Enabled)|stop=$($stopButton.Enabled)"
  $form.Dispose()
  return
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1500
$timer.Add_Tick({ Update-Panel })
$timer.Start()
[void]$form.ShowDialog()
$timer.Stop()
$form.Dispose()
