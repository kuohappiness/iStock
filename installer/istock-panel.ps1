# iStock 伺服器的控制面板（開發期間）：一個小視窗，中間一顆大電源鈕（開著亮綠光，按了就關；關著是灰的，按了就開），
# 下面一顆「更新」。點兩下 installer\istock.cmd（可以放成桌面捷徑）打開；安裝說明第 16 步。
# 顏色跟 App 的深色主題（modules/theme-pro 的 dark：黑底、--ok 綠、--accent 金）；用 Windows 內建的 WPF 畫（圓角、陰影、發光），不用另外裝東西。
# 按 ✕ 不結束：收進右下角的通知區，iStock 圖示的顏色顯示伺服器的狀態（原色：開著；灰：關著；一閃一閃：正在處理），滑過去看文字；
# 點圖示再打開，右鍵可以開始或關閉、更新、結束控制面板。圖示在 assets/icons/（tools/make-icons.mjs 產生）。
# 按鈕只是打開同一個資料夾裡的 istock-start.cmd、istock-update.cmd、istock-stop.cmd（新的視窗顯示過程，看完按任意鍵關掉），
# 判斷與權限都在那三支（tools\start-server.mjs、update-server.mjs、stop-server.mjs）；這裡只用 Get-Service 讀狀態，不改任何設定。
# -Check：不顯示視窗，印出狀態、電源鈕按了會做什麼（start、stop、none）與更新能不能按就結束（CI 用）。
# -Preview Running|Stopped：不讀服務，假裝是這個狀態（看外觀、CI 用）。-Snapshot <檔名>：不顯示視窗，把畫面存成 PNG（2 倍解析度）就結束。
# -AppId：這個面板在 Windows 的身分（AppUserModelID），預設 iStock.ControlPanel；CI 用別的，不動到真的那一個。
[CmdletBinding()]
param(
  [ValidatePattern('^istock[a-z0-9-]{0,30}$')][string]$Name = 'istock',
  [switch]$Check,
  [ValidateSet('Running', 'Stopped')][string]$Preview,
  [string]$Snapshot,
  [ValidatePattern('^iStock\.[A-Za-z0-9.]{1,60}$')][string]$AppId = 'iStock.ControlPanel'
)
if ($Snapshot) { $Check = $true }
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
# 視窗是從沒有主控台的 PowerShell 開的：出錯時跳一個訊息框，不會什麼都沒發生（-Check 照常丟錯給 CI 看）。
trap {
  if ($Check) { break }
  [void][System.Windows.MessageBox]::Show("iStock 控制面板出錯：$($_.Exception.Message)", 'iStock')
  exit 1
}

# 自己的身分（AppUserModelID）：沒有的話，右下角跳的通知算 Windows PowerShell 的，標題寫「Windows PowerShell」，
# 圖示是 Windows 第一次看到時記下來的那個（2026-12-12 換了圖示，通知上還是舊的）。名稱與圖示登記在
# HKCU\Software\Classes\AppUserModelId\<身分>（istock-shortcut.ps1 建捷徑時寫）；沒登記就不設：沒登記的身分，通知會直接寫出這串代號。
# 要在開任何視窗之前設。這裡只讀登記，不寫。
Add-Type -Namespace IStock -Name Shell -MemberDefinition @'
[DllImport("shell32.dll", CharSet = CharSet.Unicode)] public static extern int SetCurrentProcessExplicitAppUserModelID(string appId);
[DllImport("shell32.dll")] public static extern int GetCurrentProcessExplicitAppUserModelID(out IntPtr appId);
'@
if (Test-Path -LiteralPath "HKCU:\Software\Classes\AppUserModelId\$AppId") {
  [void][IStock.Shell]::SetCurrentProcessExplicitAppUserModelID($AppId)
}

$Here = $PSScriptRoot
$Icons = Join-Path (Split-Path -Parent $Here) 'assets\icons'
$script:busy = $null
$script:tray = $null
$script:trayKey = 'off'
$script:exiting = $false
$script:toldTray = $false
$script:blink = $false

# 同一個服務只開一個面板：已經有一個在跑（可能收在右下角）時，請它出來，自己結束。
if (-not $Check) {
  $created = $false
  $script:mutex = [System.Threading.Mutex]::new($true, "Local\iStockPanel-$Name", [ref]$created)
  $script:showSignal = [System.Threading.EventWaitHandle]::new($false, [System.Threading.EventResetMode]::AutoReset, "Local\iStockPanelShow-$Name")
  if (-not $created) { [void]$script:showSignal.Set(); exit 0 }
}
$script:busyLabel = ''

$xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="iStock 伺服器" SizeToContent="WidthAndHeight" ResizeMode="NoResize"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        WindowStartupLocation="CenterScreen" UseLayoutRounding="True"
        FontFamily="Microsoft JhengHei UI, Segoe UI" TextOptions.TextFormattingMode="Display">
  <Window.Resources>
    <Style x:Key="PowerButton" TargetType="Button">
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Grid>
              <ContentPresenter/>
              <Ellipse x:Name="Shine" Width="132" Height="132" Fill="#FFFFFF" Opacity="0" IsHitTestVisible="False"/>
            </Grid>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Shine" Property="Opacity" Value="0.05"/></Trigger>
              <Trigger Property="IsPressed" Value="True"><Setter TargetName="Shine" Property="Opacity" Value="0.1"/></Trigger>
              <Trigger Property="IsEnabled" Value="False"><Setter Property="Cursor" Value="Arrow"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="PillButton" TargetType="Button">
      <Setter Property="Foreground" Value="#D8D8D8"/>
      <Setter Property="FontSize" Value="13"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="Box" Height="34" Padding="16,0" CornerRadius="17" Background="#121212" BorderBrush="#333333" BorderThickness="1">
              <ContentPresenter VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Box" Property="Background" Value="#1E1E1E"/></Trigger>
              <Trigger Property="IsEnabled" Value="False"><Setter TargetName="Box" Property="Opacity" Value="0.35"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="CloseButton" TargetType="Button">
      <Setter Property="Width" Value="30"/>
      <Setter Property="Height" Value="30"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="Box" CornerRadius="6" Background="Transparent">
              <Path Data="M0,0 L10,10 M10,0 L0,10" Stroke="#9B9B9B" StrokeThickness="1.6" StrokeStartLineCap="Round" StrokeEndLineCap="Round" HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Box" Property="Background" Value="#26FFFFFF"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>

  <Border x:Name="Frame" Margin="18" Width="340" CornerRadius="20" BorderBrush="#2A2A2A" BorderThickness="1">
    <Border.Background>
      <RadialGradientBrush Center="0.5,0.3" GradientOrigin="0.5,0.3" RadiusX="1.2" RadiusY="0.8">
        <GradientStop Color="#1C1C1C" Offset="0"/>
        <GradientStop Color="#070707" Offset="0.6"/>
      </RadialGradientBrush>
    </Border.Background>
    <Border.Effect><DropShadowEffect BlurRadius="26" ShadowDepth="6" Opacity="0.6" Color="#000000"/></Border.Effect>
    <StackPanel>
      <Grid x:Name="TitleBar" Height="44" Background="Transparent">
        <Grid.ColumnDefinitions><ColumnDefinition/><ColumnDefinition Width="Auto"/></Grid.ColumnDefinitions>
        <TextBlock Text="iStock" Margin="18,0,0,0" Foreground="#9B9B9B" FontSize="13" VerticalAlignment="Center"/>
        <Button x:Name="CloseButton" Grid.Column="1" Style="{StaticResource CloseButton}" Margin="0,0,9,0" ToolTip="關掉這個視窗（伺服器照樣開著或關著）"/>
      </Grid>
      <StackPanel Margin="0,4,0,22" HorizontalAlignment="Center">
        <Button x:Name="PowerButton" Style="{StaticResource PowerButton}" HorizontalAlignment="Center">
          <Grid Width="132" Height="132">
            <Ellipse x:Name="Ring" StrokeThickness="3">
              <Ellipse.Effect><DropShadowEffect BlurRadius="28" ShadowDepth="0" Opacity="0"/></Ellipse.Effect>
            </Ellipse>
            <Path x:Name="PowerIcon" Data="M12,3 L12,11 M6.4,6.8 A8,8 0 1 0 17.6,6.8" Width="58" Height="58" Stretch="Uniform"
                  StrokeThickness="5" StrokeStartLineCap="Round" StrokeEndLineCap="Round" HorizontalAlignment="Center" VerticalAlignment="Center"/>
          </Grid>
        </Button>
        <TextBlock x:Name="StatusText" Margin="0,18,0,0" FontSize="22" FontWeight="Bold" HorizontalAlignment="Center"/>
        <TextBlock x:Name="HintText" Margin="0,6,0,0" FontSize="12" Foreground="#8C8C8C" HorizontalAlignment="Center" TextAlignment="Center" TextWrapping="Wrap" MaxWidth="290"/>
        <Button x:Name="UpdateButton" Style="{StaticResource PillButton}" Margin="0,20,0,0" HorizontalAlignment="Center" ToolTip="拉新版；伺服器的程式改了會重開伺服器">
          <StackPanel Orientation="Horizontal">
            <Path Data="M20,11 A8,8 0 0 0 5.5,6.5 M4,13 A8,8 0 0 0 18.5,17.5 M4.5,3.5 L4.5,7.5 L8.5,7.5 M19.5,20.5 L19.5,16.5 L15.5,16.5" Width="16" Height="16" Stretch="Uniform"
                  StrokeThickness="2.2" StrokeStartLineCap="Round" StrokeEndLineCap="Round" StrokeLineJoin="Round" VerticalAlignment="Center"
                  Stroke="{Binding Foreground, RelativeSource={RelativeSource AncestorType=Button}}"/>
            <TextBlock Text="更新" Margin="7,0,0,0" VerticalAlignment="Center"/>
          </StackPanel>
        </Button>
        <TextBlock x:Name="VersionText" Margin="0,14,0,0" FontSize="11" Foreground="#555555" HorizontalAlignment="Center"/>
      </StackPanel>
    </StackPanel>
  </Border>
</Window>
'@

$window = [System.Windows.Markup.XamlReader]::Parse($xaml)
$ui = @{}
foreach ($n in @('Frame', 'TitleBar', 'CloseButton', 'PowerButton', 'Ring', 'PowerIcon', 'StatusText', 'HintText', 'UpdateButton', 'VersionText')) { $ui[$n] = $window.FindName($n) }
# 電源鈕按了會做什麼：start、stop 或 none（不能按）。
$script:power = 'none'

function New-Brush([string]$Hex) { return [System.Windows.Media.BrushConverter]::new().ConvertFromString($Hex) }
function New-Color([string]$Hex) { return [System.Windows.Media.ColorConverter]::ConvertFromString($Hex) }

# 一組外觀：底色中心、鈕的內圈、外環、圖示、大字的顏色，與外環發不發光。
$looks = @{
  On      = @{ Tray = 'on'; Center = '#0F2A1D'; Inner = '#0E1F17'; Ring = '#1FD17A'; Icon = '#1FD17A'; Text = '#FFFFFF'; Glow = $true }
  Off     = @{ Tray = 'off'; Center = '#1C1C1C'; Inner = '#141414'; Ring = '#3A3A3A'; Icon = '#6A6A6A'; Text = '#BDBDBD'; Glow = $false }
  Busy    = @{ Tray = 'busy'; Center = '#2A2110'; Inner = '#1A1509'; Ring = '#F2B33D'; Icon = '#F2B33D'; Text = '#FFFFFF'; Glow = $true }
  Missing = @{ Tray = 'off'; Center = '#2A1010'; Inner = '#160B0B'; Ring = '#7A2A2A'; Icon = '#A04040'; Text = '#BDBDBD'; Glow = $false }
}
function Set-Look([string]$Key) {
  $l = $looks[$Key]
  $script:trayKey = $l.Tray
  $ui.Frame.Background.GradientStops[0].Color = New-Color $l.Center
  $ui.Ring.Fill = New-Brush $l.Inner
  $ui.Ring.Stroke = New-Brush $l.Ring
  $ui.Ring.Effect.Color = New-Color $l.Ring
  $ui.Ring.Effect.Opacity = if ($l.Glow) { 0.55 } else { 0 }
  $ui.PowerIcon.Stroke = New-Brush $l.Icon
  $ui.StatusText.Foreground = New-Brush $l.Text
}

# 讀服務的狀態，決定字、顏色與兩顆鈕。另一顆鈕開的視窗還沒關之前，兩顆鈕都不能按（不會同時開兩件事）。
function Update-PanelCore {
  if ($script:busy -and -not $script:busy.HasExited) {
    Set-Look 'Busy'
    $ui.StatusText.Text = "正在$($script:busyLabel)…"
    $ui.HintText.Text = '過程在另一個視窗；看完按任意鍵關掉它，這裡就能再按。'
    $script:power = 'none'
    $ui.PowerButton.IsEnabled = $false
    $ui.UpdateButton.IsEnabled = $false
    return
  }
  $script:busy = $null
  $service = if ($Preview) { [pscustomobject]@{ Status = $Preview } } else { Get-Service -Name $Name -ErrorAction SilentlyContinue }
  if (-not $service) {
    Set-Look 'Missing'
    $ui.StatusText.Text = '找不到 iStock 的服務'
    $ui.HintText.Text = '先照安裝說明（installer\README.md）第 11 步註冊服務。'
    $script:power = 'none'
    $ui.PowerButton.IsEnabled = $false
    $ui.UpdateButton.IsEnabled = $false
    return
  }
  $state = "$($service.Status)"
  switch ($state) {
    'Running' { Set-Look 'On'; $ui.StatusText.Text = '伺服器開著'; $ui.HintText.Text = '按中間的鈕關閉'; $script:power = 'stop' }
    'Stopped' { Set-Look 'Off'; $ui.StatusText.Text = '伺服器關著'; $ui.HintText.Text = '按中間的鈕開始'; $script:power = 'start' }
    'StartPending' { Set-Look 'Busy'; $ui.StatusText.Text = '伺服器啟動中'; $ui.HintText.Text = ''; $script:power = 'none' }
    'StopPending' { Set-Look 'Busy'; $ui.StatusText.Text = '伺服器關閉中'; $ui.HintText.Text = ''; $script:power = 'none' }
    default { Set-Look 'Busy'; $ui.StatusText.Text = "伺服器：$state"; $ui.HintText.Text = ''; $script:power = 'none' }
  }
  $ui.PowerButton.IsEnabled = ($script:power -ne 'none')
  $ui.PowerButton.ToolTip = switch ($script:power) { 'start' { '開始：啟動伺服器' } 'stop' { '關閉：停掉伺服器（盤中會先問）' } default { $null } }
  $ui.UpdateButton.IsEnabled = $true
}

# 正在處理時，原色和淡色交替（閃爍計時器每 0.6 秒換一次 $script:blink）。
function Set-TrayIcon {
  $key = if ($script:trayKey -eq 'busy' -and $script:blink) { 'on' } else { $script:trayKey }
  $script:tray.Icon = $trayIcons[$key]
}
# 右下角的圖示、滑過去的字與右鍵選單跟著狀態改。
function Update-Tray {
  if (-not $script:tray) { return }
  Set-TrayIcon
  $text = "iStock：$($ui.StatusText.Text)"
  $script:tray.Text = if ($text.Length -gt 63) { $text.Substring(0, 63) } else { $text }
  $powerItem.Text = if ($script:power -eq 'stop') { '關閉伺服器' } else { '開始伺服器' }
  $powerItem.Enabled = ($script:power -ne 'none')
  $updateItem.Enabled = $ui.UpdateButton.IsEnabled
}
function Update-Panel { Update-PanelCore; Update-Tray }

# 在新的視窗跑同一個資料夾裡的 .cmd（帶服務名稱）。檔不在（例如還沒更新到有這支的版本）或打不開時跳訊息框，面板不關。
function Invoke-Step([string]$File, [string]$Label) {
  try {
    $path = Join-Path $Here $File
    if (-not (Test-Path -LiteralPath $path)) { throw "找不到 $File：先按「更新」拿到新版。" }
    $script:busy = Start-Process -FilePath $path -ArgumentList @('--service', $Name) -WorkingDirectory $Here -PassThru
    $script:busyLabel = $Label
  } catch {
    [void][System.Windows.MessageBox]::Show("沒有$($Label)：$($_.Exception.Message)", 'iStock')
  }
  Update-Panel
}
function Invoke-Power {
  switch ($script:power) {
    'start' { Invoke-Step 'istock-start.cmd' '開始' }
    'stop' { Invoke-Step 'istock-stop.cmd' '關閉' }
  }
}
# 收進右下角：第一次收的時候跳一則通知，說圖示在哪裡。
function Hide-ToTray {
  $window.Hide()
  if ($script:tray -and -not $script:toldTray) {
    $script:toldTray = $true
    $script:tray.ShowBalloonTip(5000, 'iStock 收到右下角了', '藍白色是伺服器開著、灰色是關著、閃爍是正在處理。點圖示再打開；右鍵可以開始、關閉或結束。', [System.Windows.Forms.ToolTipIcon]::None)
  }
}
function Show-Panel {
  $window.Show()
  $window.WindowState = 'Normal'
  [void]$window.Activate()
  Update-Panel
}
# 真的結束：拿掉右下角的圖示、關視窗、結束程式（伺服器照樣開著或關著）。
function Exit-Panel {
  $script:exiting = $true
  if ($script:tray) { $script:tray.Visible = $false; $script:tray.Dispose() }
  $window.Close()
  [System.Windows.Application]::Current.Shutdown()
}
$ui.PowerButton.Add_Click({ Invoke-Power })
$ui.UpdateButton.Add_Click({ Invoke-Step 'istock-update.cmd' '更新' })
$ui.CloseButton.Add_Click({ Hide-ToTray })
# Alt+F4 這類的關閉也是收進右下角；只有右鍵的「結束控制面板」才真的結束。
$window.Add_Closing({ param($sender, $e) if (-not $script:exiting) { $e.Cancel = $true; Hide-ToTray } })
$iconFile = Join-Path $Icons 'istock-mark.ico'
if (Test-Path -LiteralPath $iconFile) { $window.Icon = [System.Windows.Media.Imaging.BitmapFrame]::Create([Uri]::new($iconFile)) }
# 沒有 Windows 的標題列：按住上面那條拖曳視窗。
$ui.TitleBar.Add_MouseLeftButtonDown({ try { $window.DragMove() } catch { } })

# 版本：repo 最新一次提交的日期（讀不到就不顯示）。
try {
  $day = & git -C (Join-Path $Here '..') log -1 --format=%cd --date=short 2>$null
  if ($LASTEXITCODE -eq 0 -and $day) { $ui.VersionText.Text = "版本 $day" }
} catch { }

Update-Panel
if ($Snapshot) {
  # 視窗不顯示：把內容拿出來自己排版、畫成點陣圖（含陰影與發光）。
  $root = $window.Content
  $window.Content = $null
  $root.Measure([System.Windows.Size]::new([double]::PositiveInfinity, [double]::PositiveInfinity))
  $root.Arrange([System.Windows.Rect]::new($root.DesiredSize))
  $root.UpdateLayout()
  $bitmap = [System.Windows.Media.Imaging.RenderTargetBitmap]::new([int][Math]::Ceiling($root.DesiredSize.Width * 2), [int][Math]::Ceiling($root.DesiredSize.Height * 2), 192, 192, [System.Windows.Media.PixelFormats]::Pbgra32)
  $bitmap.Render($root)
  $encoder = [System.Windows.Media.Imaging.PngBitmapEncoder]::new()
  $encoder.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
  $stream = [IO.File]::Create($Snapshot)
  try { $encoder.Save($stream) } finally { $stream.Close() }
}
if ($Check) {
  # 設上的身分（沒設是空的）。
  $pointer = [IntPtr]::Zero
  $identity = ''
  if ([IStock.Shell]::GetCurrentProcessExplicitAppUserModelID([ref]$pointer) -eq 0) {
    try { $identity = [Runtime.InteropServices.Marshal]::PtrToStringUni($pointer) } finally { [Runtime.InteropServices.Marshal]::FreeCoTaskMem($pointer) }
  }
  # 右下角的三個狀態圖示讀得進來（.NET 的 System.Drawing.Icon 挑小尺寸）。
  $loaded = 0
  foreach ($k in @('on', 'off', 'busy')) {
    $icon = [System.Drawing.Icon]::new((Join-Path $Icons "istock-$k.ico"), [System.Drawing.Size]::new(16, 16))
    if ($icon.Width -eq 16) { $loaded++ }
    $icon.Dispose()
  }
  Write-Output "$($ui.StatusText.Text)|power=$($script:power)|update=$($ui.UpdateButton.IsEnabled)|trayicons=$loaded|appid=$identity"
  $script:exiting = $true
  $window.Close()
  return
}

# 右下角的圖示與右鍵選單（WinForms 的 NotifyIcon，跟 WPF 的視窗共用同一條執行緒的訊息迴圈）。
$trayIcons = @{}
foreach ($k in @('on', 'off', 'busy')) { $trayIcons[$k] = [System.Drawing.Icon]::new((Join-Path $Icons "istock-$k.ico"), [System.Windows.Forms.SystemInformation]::SmallIconSize) }
$menu = [System.Windows.Forms.ContextMenuStrip]::new()
$openItem = $menu.Items.Add('打開控制面板')
$openItem.Font = [System.Drawing.Font]::new($menu.Font, [System.Drawing.FontStyle]::Bold)
$powerItem = $menu.Items.Add('開始伺服器')
$updateItem = $menu.Items.Add('更新')
[void]$menu.Items.Add([System.Windows.Forms.ToolStripSeparator]::new())
$exitItem = $menu.Items.Add('結束控制面板（伺服器照舊）')
$openItem.Add_Click({ Show-Panel })
$powerItem.Add_Click({ Invoke-Power })
$updateItem.Add_Click({ Invoke-Step 'istock-update.cmd' '更新' })
$exitItem.Add_Click({ Exit-Panel })
$script:tray = [System.Windows.Forms.NotifyIcon]::new()
$script:tray.ContextMenuStrip = $menu
$script:tray.Add_MouseClick({ param($sender, $e) if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Show-Panel } })
$script:tray.Add_BalloonTipClicked({ Show-Panel })
Update-Panel
$script:tray.Visible = $true

$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(1500)
$timer.Add_Tick({ Update-Panel })
$timer.Start()
# 再點一次桌面的捷徑：另一個面板發信號，這裡出來。
$signalTimer = New-Object System.Windows.Threading.DispatcherTimer
$signalTimer.Interval = [TimeSpan]::FromMilliseconds(300)
$signalTimer.Add_Tick({ if ($script:showSignal.WaitOne(0)) { Show-Panel } })
$signalTimer.Start()
$blinkTimer = New-Object System.Windows.Threading.DispatcherTimer
$blinkTimer.Interval = [TimeSpan]::FromMilliseconds(600)
$blinkTimer.Add_Tick({ if ($script:trayKey -eq 'busy') { $script:blink = -not $script:blink; Set-TrayIcon } })
$blinkTimer.Start()

$app = [System.Windows.Application]::new()
$app.ShutdownMode = [System.Windows.ShutdownMode]::OnExplicitShutdown
[void]$app.Run($window)
$timer.Stop()
$signalTimer.Stop()
$blinkTimer.Stop()
if ($script:tray) { $script:tray.Dispose() }
$script:mutex.ReleaseMutex()
