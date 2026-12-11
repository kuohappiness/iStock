# iStock 伺服器的控制面板（開發期間）：一個小視窗，顯示伺服器現在是開著還是關著，三個按鈕「開始」「更新」「關閉」。
# 點兩下 installer\istock.cmd（可以放成桌面捷徑）打開；安裝說明第 16 步。外觀是「黑金」：和 App 的深色主題
# （modules/theme-pro 的 dark）同一套黑底、金色、綠色；用 Windows 內建的 WPF 畫（圓角、陰影、發光），不用另外裝東西。
# 按鈕只是打開同一個資料夾裡的 istock-start.cmd、istock-update.cmd、istock-stop.cmd（新的視窗顯示過程，看完按任意鍵關掉），
# 判斷與權限都在那三支（tools\start-server.mjs、update-server.mjs、stop-server.mjs）；這裡只用 Get-Service 讀狀態，不改任何設定。
# -Check：不顯示視窗，印出狀態與三個按鈕能不能按就結束（CI 用）。
# -Preview Running|Stopped：不讀服務，假裝是這個狀態（看外觀、CI 用）。-Snapshot <檔名>：不顯示視窗，把畫面存成 PNG（2 倍解析度）就結束。
[CmdletBinding()]
param(
  [ValidatePattern('^istock[a-z0-9-]{0,30}$')][string]$Name = 'istock',
  [switch]$Check,
  [ValidateSet('Running', 'Stopped')][string]$Preview,
  [string]$Snapshot
)
if ($Snapshot) { $Check = $true }
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
# 視窗是從沒有主控台的 PowerShell 開的：出錯時跳一個訊息框，不會什麼都沒發生（-Check 照常丟錯給 CI 看）。
trap {
  if ($Check) { break }
  [void][System.Windows.MessageBox]::Show("iStock 控制面板出錯：$($_.Exception.Message)", 'iStock')
  exit 1
}

$Here = $PSScriptRoot
$script:busy = $null
$script:busyLabel = ''

# 顏色跟 modules/theme-pro 的深色主題：--panel #0b0b0b、--line #262626、--control-bg #171717、--accent #f2b33d、--ok #1fd17a、--muted #9b9b9b。
$xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="iStock 伺服器" SizeToContent="WidthAndHeight" ResizeMode="NoResize"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        WindowStartupLocation="CenterScreen" UseLayoutRounding="True"
        FontFamily="Microsoft JhengHei UI, Segoe UI" TextOptions.TextFormattingMode="Display">
  <Window.Resources>
    <SolidColorBrush x:Key="Tile" Color="#171717"/>
    <SolidColorBrush x:Key="TileHover" Color="#222222"/>
    <SolidColorBrush x:Key="Line" Color="#262626"/>
    <Style x:Key="TileButton" TargetType="Button">
      <Setter Property="Foreground" Value="#F0F0F0"/>
      <Setter Property="Background" Value="{StaticResource Tile}"/>
      <Setter Property="BorderBrush" Value="{StaticResource Line}"/>
      <Setter Property="Height" Value="64"/>
      <Setter Property="Margin" Value="5,0"/>
      <Setter Property="FontSize" Value="14"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="Box" CornerRadius="10" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="1">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Box" Property="Background" Value="{StaticResource TileHover}"/></Trigger>
              <Trigger Property="IsEnabled" Value="False"><Setter TargetName="Box" Property="Opacity" Value="0.32"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="PrimaryButton" TargetType="Button" BasedOn="{StaticResource TileButton}">
      <Setter Property="Foreground" Value="#000000"/>
      <Setter Property="Background" Value="#F2B33D"/>
      <Setter Property="BorderBrush" Value="#F2B33D"/>
      <Setter Property="FontWeight" Value="Bold"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="Box" CornerRadius="10" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="1">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Box" Property="Background" Value="#FFC452"/></Trigger>
              <Trigger Property="IsEnabled" Value="False"><Setter TargetName="Box" Property="Opacity" Value="0.32"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="DangerButton" TargetType="Button" BasedOn="{StaticResource TileButton}">
      <Setter Property="Foreground" Value="#FF6B6B"/>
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
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Box" Property="Background" Value="#222222"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>

  <Border x:Name="Frame" Margin="18" Width="400" CornerRadius="14" Background="#0B0B0B" BorderBrush="#262626" BorderThickness="1">
    <Border.Effect><DropShadowEffect BlurRadius="24" ShadowDepth="6" Opacity="0.55" Color="#000000"/></Border.Effect>
    <StackPanel>
      <Grid x:Name="TitleBar" Height="44" Background="Transparent">
        <Grid.ColumnDefinitions><ColumnDefinition Width="Auto"/><ColumnDefinition/><ColumnDefinition Width="Auto"/></Grid.ColumnDefinitions>
        <Border Grid.Column="0" Width="20" Height="20" CornerRadius="5" Background="#F2B33D" Margin="16,0,9,0" VerticalAlignment="Center">
          <Path Data="M0,8 L3,5 L5,7 L9,2" Stroke="#000000" StrokeThickness="1.7" StrokeStartLineCap="Round" StrokeEndLineCap="Round" StrokeLineJoin="Round" HorizontalAlignment="Center" VerticalAlignment="Center"/>
        </Border>
        <TextBlock Grid.Column="1" Text="iStock 伺服器" Foreground="#F0F0F0" FontSize="14" FontWeight="Bold" VerticalAlignment="Center"/>
        <Button x:Name="CloseButton" Grid.Column="2" Style="{StaticResource CloseButton}" Margin="0,0,9,0" ToolTip="關掉這個視窗（伺服器照樣開著或關著）"/>
      </Grid>
      <Border Height="1" Background="#161616"/>
      <StackPanel Margin="22,22,22,18">
        <StackPanel Orientation="Horizontal">
          <Grid Width="26" Height="26" VerticalAlignment="Center">
            <Ellipse x:Name="Halo" Width="24" Height="24" Opacity="0.2"/>
            <Ellipse x:Name="Dot" Width="14" Height="14">
              <Ellipse.Effect><DropShadowEffect BlurRadius="14" ShadowDepth="0" Opacity="0.8"/></Ellipse.Effect>
            </Ellipse>
          </Grid>
          <TextBlock x:Name="StatusText" Margin="12,0,0,0" FontSize="24" FontWeight="Bold" Foreground="#FFFFFF" VerticalAlignment="Center"/>
        </StackPanel>
        <TextBlock x:Name="HintText" Margin="38,8,0,0" FontSize="13" Foreground="#9B9B9B" TextWrapping="Wrap"/>
        <UniformGrid Columns="3" Margin="-5,22,-5,0">
          <Button x:Name="StartButton" Style="{StaticResource TileButton}">
            <StackPanel>
              <Path Data="M7,4.5 L7,19.5 L19.5,12 Z" Width="18" Height="18" Stretch="Uniform" HorizontalAlignment="Center"
                    Fill="{Binding Foreground, RelativeSource={RelativeSource AncestorType=Button}}"/>
              <TextBlock Text="開始" Margin="0,6,0,0" HorizontalAlignment="Center"/>
            </StackPanel>
          </Button>
          <Button x:Name="UpdateButton" Style="{StaticResource TileButton}">
            <StackPanel>
              <Path Data="M20,11 A8,8 0 0 0 5.5,6.5 M4,13 A8,8 0 0 0 18.5,17.5 M4.5,3.5 L4.5,7.5 L8.5,7.5 M19.5,20.5 L19.5,16.5 L15.5,16.5" Width="18" Height="18" Stretch="Uniform" HorizontalAlignment="Center"
                    StrokeThickness="2.2" StrokeStartLineCap="Round" StrokeEndLineCap="Round" StrokeLineJoin="Round"
                    Stroke="{Binding Foreground, RelativeSource={RelativeSource AncestorType=Button}}"/>
              <TextBlock Text="更新" Margin="0,6,0,0" HorizontalAlignment="Center"/>
            </StackPanel>
          </Button>
          <Button x:Name="StopButton" Style="{StaticResource DangerButton}">
            <StackPanel>
              <Rectangle Width="13" Height="13" RadiusX="2" RadiusY="2" HorizontalAlignment="Center"
                         Fill="{Binding Foreground, RelativeSource={RelativeSource AncestorType=Button}}"/>
              <TextBlock Text="關閉" Margin="0,8,0,0" HorizontalAlignment="Center"/>
            </StackPanel>
          </Button>
        </UniformGrid>
        <TextBlock x:Name="VersionText" Margin="0,14,0,0" FontSize="11" Foreground="#5F5F5F" HorizontalAlignment="Right"/>
      </StackPanel>
    </StackPanel>
  </Border>
</Window>
'@

$window = [System.Windows.Markup.XamlReader]::Parse($xaml)
$ui = @{}
foreach ($n in @('Frame', 'TitleBar', 'CloseButton', 'Halo', 'Dot', 'StatusText', 'HintText', 'StartButton', 'UpdateButton', 'StopButton', 'VersionText')) { $ui[$n] = $window.FindName($n) }
$styles = @{ Tile = $window.FindResource('TileButton'); Primary = $window.FindResource('PrimaryButton'); Danger = $window.FindResource('DangerButton') }
$buttons = @($ui.StartButton, $ui.UpdateButton, $ui.StopButton)

function New-Brush([string]$Hex) { return [System.Windows.Media.BrushConverter]::new().ConvertFromString($Hex) }

# 狀態燈：顏色、外圈、發光。
function Set-Light([string]$Hex, [bool]$Glow) {
  $ui.Dot.Fill = New-Brush $Hex
  $ui.Halo.Fill = New-Brush $Hex
  $ui.Dot.Effect.Color = [System.Windows.Media.ColorConverter]::ConvertFromString($Hex)
  $ui.Dot.Effect.Opacity = if ($Glow) { 0.8 } else { 0 }
}

# 讀服務的狀態，決定字、燈與按鈕。另一個按鈕開的視窗還沒關之前，三個按鈕都不能按（不會同時開兩件事）。
# 該按的那一顆用金色（關著時是「開始」）；開著時「關閉」用紅字。
function Update-Panel {
  if ($script:busy -and -not $script:busy.HasExited) {
    $ui.StatusText.Text = "正在$($script:busyLabel)…"
    $ui.HintText.Text = '過程在另一個視窗；看完按任意鍵關掉它，這裡就能再按。'
    Set-Light '#F2B33D' $true
    foreach ($b in $buttons) { $b.IsEnabled = $false }
    return
  }
  $script:busy = $null
  $service = if ($Preview) { [pscustomobject]@{ Status = $Preview } } else { Get-Service -Name $Name -ErrorAction SilentlyContinue }
  if (-not $service) {
    $ui.StatusText.Text = '找不到 iStock 的服務'
    $ui.HintText.Text = '先照安裝說明（installer\README.md）第 11 步註冊服務。'
    Set-Light '#FF4040' $false
    foreach ($b in $buttons) { $b.IsEnabled = $false }
    return
  }
  $state = "$($service.Status)"
  switch ($state) {
    'Running' { $ui.StatusText.Text = '伺服器開著'; $ui.HintText.Text = '手機、平板連得上'; Set-Light '#1FD17A' $true }
    'Stopped' { $ui.StatusText.Text = '伺服器關著'; $ui.HintText.Text = '手機、平板連不上，按「開始」'; Set-Light '#5A5A5A' $false }
    'StartPending' { $ui.StatusText.Text = '伺服器啟動中'; $ui.HintText.Text = ''; Set-Light '#F2B33D' $true }
    'StopPending' { $ui.StatusText.Text = '伺服器關閉中'; $ui.HintText.Text = ''; Set-Light '#F2B33D' $true }
    default { $ui.StatusText.Text = "伺服器：$state"; $ui.HintText.Text = ''; Set-Light '#F2B33D' $true }
  }
  $ui.StartButton.Style = if ($state -eq 'Stopped') { $styles.Primary } else { $styles.Tile }
  $ui.StartButton.IsEnabled = ($state -eq 'Stopped')
  $ui.UpdateButton.IsEnabled = $true
  $ui.StopButton.Style = if ($state -eq 'Running') { $styles.Danger } else { $styles.Tile }
  $ui.StopButton.IsEnabled = ($state -eq 'Running')
}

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
$ui.StartButton.Add_Click({ Invoke-Step 'istock-start.cmd' '開始' })
$ui.UpdateButton.Add_Click({ Invoke-Step 'istock-update.cmd' '更新' })
$ui.StopButton.Add_Click({ Invoke-Step 'istock-stop.cmd' '關閉' })
$ui.CloseButton.Add_Click({ $window.Close() })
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
  Write-Output "$($ui.StatusText.Text)|start=$($ui.StartButton.IsEnabled)|update=$($ui.UpdateButton.IsEnabled)|stop=$($ui.StopButton.IsEnabled)"
  $window.Close()
  return
}

$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(1500)
$timer.Add_Tick({ Update-Panel })
$timer.Start()
[void]$window.ShowDialog()
$timer.Stop()
