# iStock 伺服器的控制面板（開發期間）：一個小視窗，中間一顆大電源鈕（開著亮綠光，按了就關；關著是灰的，按了就開），
# 下面「更新」與「裝置」兩顆。點兩下 installer\istock.cmd（可以放成桌面捷徑）打開；安裝說明第 16 步。
# 「裝置」頁：配對新裝置（配對碼大字顯示、倒數、可複製，配好了自動收起）、配對過的裝置與撤銷。經 istock-devices.cmd
# （tools\panel-devices.mjs → istock-admin 的 --json）跟伺服器講話，在背景跑、不開視窗；權限和手動打 istock-admin 一樣。
# 顏色跟 App 的深色主題（modules/theme-pro 的 dark：黑底、--ok 綠、--accent 金）；用 Windows 內建的 WPF 畫（圓角、陰影、發光），不用另外裝東西。
# 按 ✕ 不結束：收進右下角的通知區，iStock 圖示的顏色顯示伺服器的狀態（原色：開著；灰：關著；一閃一閃：正在處理），滑過去看文字；
# 點圖示再打開，右鍵可以開始或關閉、更新、結束控制面板。圖示在 assets/icons/（tools/make-icons.mjs 產生）。
# 按鈕只是打開同一個資料夾裡的 istock-start.cmd、istock-update.cmd、istock-stop.cmd（新的視窗顯示過程，看完按任意鍵關掉），
# 判斷與權限都在那三支（tools\start-server.mjs、update-server.mjs、stop-server.mjs）；這裡只用 Get-Service 讀狀態，不改任何設定。
# -Check：不顯示視窗，印出狀態、電源鈕按了會做什麼（start、stop、none）與更新能不能按就結束（CI 用）。
# -Preview Running|Stopped：不讀服務，假裝是這個狀態（看外觀、CI 用）。-Snapshot <檔名>：不顯示視窗，把畫面存成 PNG（2 倍解析度）就結束。
# -View Devices：一打開就是「裝置」頁，-Preview 時順便按一次配對；-Snapshot 用假的裝置與配對碼畫圖，-Check 會等背景的呼叫跑完再回報（CI 用）。
# 連接過主機（一直開著的 Linux 主機）之後，上面多兩個分頁，一頁管一台；那一半在 istock-panel-host.ps1。
# -Scene <JSON 檔>：照檔裡的樣子畫連接過主機的畫面（{view, side, page, answers}），不開任何程式；只在 -Check、-Snapshot 用（CI、看外觀）。
#   檔裡是 {live: {act, args}} 時真的開旁邊的 istock-host.cmd，按一下那個鈕（CI 用）。
# -AppId：這個面板在 Windows 的身分（AppUserModelID），預設 iStock.ControlPanel；CI 用別的，不動到真的那一個。
[CmdletBinding()]
param(
  [ValidatePattern('^istock[a-z0-9-]{0,30}$')][string]$Name = 'istock',
  [switch]$Check,
  [ValidateSet('Running', 'Stopped')][string]$Preview,
  [string]$Snapshot,
  [string]$Scene,
  [ValidateSet('Main', 'Devices')][string]$View = 'Main',
  [ValidatePattern('^iStock\.[A-Za-z0-9.]{1,60}$')][string]$AppId = 'iStock.ControlPanel'
)
if ($Snapshot -or $Scene) { $Check = $true }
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
$script:serverRunning = $false
$script:devCall = $null
$script:serviceMissing = $false
$script:wasRunning = $false
$script:codeUntil = $null
$script:codeTicks = 0
$script:pairIssued = 0
$script:pairPending = $false
$script:queued = $null
$script:armed = $null

# 同一個服務只開一個面板：已經有一個在跑（可能收在右下角）時，請它出來，自己結束。
if (-not $Check) {
  $created = $false
  $script:mutex = [System.Threading.Mutex]::new($true, "Local\iStockPanel-$Name", [ref]$created)
  $script:showSignal = [System.Threading.EventWaitHandle]::new($false, [System.Threading.EventResetMode]::AutoReset, "Local\iStockPanelShow-$Name")
  if (-not $created) { [void]$script:showSignal.Set(); exit 0 }
}
$script:busyLabel = ''

# 讀 JSON 物件的欄位；沒有這個欄位時回 $null（Set-StrictMode 下直接讀不存在的欄位會出錯）。
function Get-Field($Object, [string]$Field) {
  if ($null -eq $Object -or $Object -isnot [psobject]) { return $null }
  $p = $Object.PSObject.Properties[$Field]
  if ($p) { return $p.Value } else { return $null }
}
function New-Failure([string]$Text) { return [pscustomobject]@{ ok = $false; error = $Text } }
. (Join-Path $Here 'istock-panel-host.ps1')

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
    <Style x:Key="SmallPill" TargetType="Button">
      <Setter Property="Foreground" Value="#D8D8D8"/>
      <Setter Property="FontSize" Value="12"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="Box" Height="28" Padding="12,0" CornerRadius="14" Background="#161616" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="1">
              <ContentPresenter VerticalAlignment="Center" HorizontalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Box" Property="Background" Value="#222222"/></Trigger>
              <Trigger Property="IsEnabled" Value="False"><Setter TargetName="Box" Property="Opacity" Value="0.35"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
      <Setter Property="BorderBrush" Value="#363636"/>
    </Style>
    <Style x:Key="AccentButton" TargetType="Button">
      <Setter Property="Foreground" Value="#1A1205"/>
      <Setter Property="FontSize" Value="14"/>
      <Setter Property="FontWeight" Value="SemiBold"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="Box" Height="42" CornerRadius="21">
              <Border.Background>
                <LinearGradientBrush StartPoint="0,0" EndPoint="0,1"><GradientStop Color="#FFC94D" Offset="0"/><GradientStop Color="#E9A21C" Offset="1"/></LinearGradientBrush>
              </Border.Background>
              <Border.Effect><DropShadowEffect BlurRadius="18" ShadowDepth="0" Color="#F2B33D" Opacity="0.35"/></Border.Effect>
              <ContentPresenter VerticalAlignment="Center" HorizontalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Box" Property="Opacity" Value="0.9"/></Trigger>
              <Trigger Property="IsEnabled" Value="False"><Setter TargetName="Box" Property="Opacity" Value="0.3"/><Setter Property="Cursor" Value="Arrow"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="TextButton" TargetType="Button">
      <Setter Property="Foreground" Value="#9B9B9B"/>
      <Setter Property="FontSize" Value="13"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="Box" Padding="8,4" CornerRadius="8" Background="Transparent"><ContentPresenter VerticalAlignment="Center"/></Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Box" Property="Background" Value="#1FFFFFFF"/></Trigger>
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
    <Style x:Key="FieldText" TargetType="TextBox">
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="TextBox">
            <Border x:Name="Body" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="1" CornerRadius="10">
              <ScrollViewer x:Name="PART_ContentHost" Margin="{TemplateBinding Padding}" VerticalAlignment="Center" />
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsKeyboardFocused" Value="True"><Setter TargetName="Body" Property="BorderBrush" Value="#C9962F" /></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="FieldSecret" TargetType="PasswordBox">
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="PasswordBox">
            <Border x:Name="Body" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="1" CornerRadius="10">
              <ScrollViewer x:Name="PART_ContentHost" Margin="{TemplateBinding Padding}" VerticalAlignment="Center" />
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsKeyboardFocused" Value="True"><Setter TargetName="Body" Property="BorderBrush" Value="#C9962F" /></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="CheckLine" TargetType="CheckBox">
      <Setter Property="Cursor" Value="Hand" />
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="CheckBox">
            <Grid Background="Transparent">
              <Grid.ColumnDefinitions><ColumnDefinition Width="Auto" /><ColumnDefinition /></Grid.ColumnDefinitions>
              <Border x:Name="Body" Width="18" Height="18" VerticalAlignment="Top" Background="#101010" BorderBrush="#6A6A6A" BorderThickness="1.2" CornerRadius="5">
                <Path x:Name="Mark" Data="M 3.5,8 L 6.8,11.2 L 12.3,4.6" Stroke="#1A1200" StrokeThickness="2.2" StrokeStartLineCap="Round" StrokeEndLineCap="Round" Visibility="Hidden" />
              </Border>
              <ContentPresenter Grid.Column="1" />
            </Grid>
            <ControlTemplate.Triggers>
              <Trigger Property="IsChecked" Value="True"><Setter TargetName="Body" Property="Background" Value="#F2B33D" /><Setter TargetName="Body" Property="BorderBrush" Value="#F2B33D" /><Setter TargetName="Mark" Property="Visibility" Value="Visible" /></Trigger>
              <Trigger Property="IsKeyboardFocused" Value="True"><Setter TargetName="Body" Property="BorderBrush" Value="#FFE3A0" /></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="AltButton" TargetType="Button">
      <Setter Property="Foreground" Value="#D8D8D8"/>
      <Setter Property="FontSize" Value="13"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="Box" Height="38" CornerRadius="19" Background="#141414" BorderBrush="#363636" BorderThickness="1"><ContentPresenter VerticalAlignment="Center" HorizontalAlignment="Center"/></Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Box" Property="Background" Value="#222222"/></Trigger>
              <Trigger Property="IsEnabled" Value="False"><Setter TargetName="Box" Property="Opacity" Value="0.35"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <!--TabStyle-->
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
      <StackPanel x:Name="MainView" Margin="0,4,0,22" HorizontalAlignment="Center">
        <!--Tabs-->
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
        <StackPanel x:Name="Extra" Width="296" Margin="0,16,0,0"/>
        <StackPanel Orientation="Horizontal" Margin="0,4,0,0" HorizontalAlignment="Center">
        <Button x:Name="UpdateButton" Style="{StaticResource PillButton}" HorizontalAlignment="Center" ToolTip="拉新版；伺服器的程式改了會重開伺服器">
          <StackPanel Orientation="Horizontal">
            <Path Data="M20,11 A8,8 0 0 0 5.5,6.5 M4,13 A8,8 0 0 0 18.5,17.5 M4.5,3.5 L4.5,7.5 L8.5,7.5 M19.5,20.5 L19.5,16.5 L15.5,16.5" Width="16" Height="16" Stretch="Uniform"
                  StrokeThickness="2.2" StrokeStartLineCap="Round" StrokeEndLineCap="Round" StrokeLineJoin="Round" VerticalAlignment="Center"
                  Stroke="{Binding Foreground, RelativeSource={RelativeSource AncestorType=Button}}"/>
            <TextBlock Text="更新" Margin="7,0,0,0" VerticalAlignment="Center"/>
          </StackPanel>
        </Button>
        <Button x:Name="DevicesButton" Style="{StaticResource PillButton}" Margin="10,0,0,0" ToolTip="配對新的手機或平板、看配對過的裝置">
          <StackPanel Orientation="Horizontal">
            <Path Data="M8,2 L16,2 A2,2 0 0 1 18,4 L18,20 A2,2 0 0 1 16,22 L8,22 A2,2 0 0 1 6,20 L6,4 A2,2 0 0 1 8,2 Z M11,18.5 L13,18.5" Width="16" Height="16" Stretch="Uniform"
                  StrokeThickness="2.2" StrokeStartLineCap="Round" StrokeEndLineCap="Round" StrokeLineJoin="Round" VerticalAlignment="Center"
                  Stroke="{Binding Foreground, RelativeSource={RelativeSource AncestorType=Button}}"/>
            <TextBlock Text="裝置" Margin="7,0,0,0" VerticalAlignment="Center"/>
          </StackPanel>
        </Button>
        <Button x:Name="MoreButton" Style="{StaticResource PillButton}" Margin="10,0,0,0" ToolTip="不常用的都在這裡">
          <StackPanel Orientation="Horizontal">
            <Path Data="M0,0 L0.01,0 M6,0 L6.01,0 M12,0 L12.01,0" Width="16" Height="4" Stretch="None" StrokeThickness="2.6" StrokeStartLineCap="Round" StrokeEndLineCap="Round" VerticalAlignment="Center" Margin="2,3,0,0"
                  Stroke="{Binding Foreground, RelativeSource={RelativeSource AncestorType=Button}}"/>
            <TextBlock Text="更多" Margin="5,0,0,0" VerticalAlignment="Center"/>
          </StackPanel>
        </Button>
        </StackPanel>
        <TextBlock x:Name="VersionText" Margin="0,14,0,0" FontSize="11" Foreground="#555555" HorizontalAlignment="Center"/>
      </StackPanel>
      <StackPanel x:Name="DevicesView" Visibility="Collapsed" Margin="22,0,22,22">
        <Grid Margin="0,0,0,14">
          <Button x:Name="BackButton" Style="{StaticResource TextButton}" HorizontalAlignment="Left" Margin="-8,0,0,0" ToolTip="回到開關">
            <StackPanel Orientation="Horizontal">
              <Path Data="M6,0 L0,6 L6,12" Width="7" Height="12" Stretch="Uniform" StrokeThickness="1.8" StrokeStartLineCap="Round" StrokeEndLineCap="Round" StrokeLineJoin="Round" VerticalAlignment="Center"
                    Stroke="{Binding Foreground, RelativeSource={RelativeSource AncestorType=Button}}"/>
              <TextBlock Text="返回" Margin="6,0,0,0" VerticalAlignment="Center"/>
            </StackPanel>
          </Button>
          <TextBlock x:Name="DevicesTitle" Text="裝置" FontSize="17" FontWeight="Bold" Foreground="#FFFFFF" HorizontalAlignment="Center" VerticalAlignment="Center"/>
        </Grid>
        <Border x:Name="CodeCard" Visibility="Collapsed" Margin="0,0,0,12" CornerRadius="16" Padding="18,14,18,14" BorderBrush="#5C4A1F" BorderThickness="1">
          <Border.Background>
            <LinearGradientBrush StartPoint="0,0" EndPoint="0,1"><GradientStop Color="#221B0C" Offset="0"/><GradientStop Color="#120F08" Offset="1"/></LinearGradientBrush>
          </Border.Background>
          <StackPanel>
            <TextBlock x:Name="CodeWhere" Text="在手機或平板的 iStock 輸入這組配對碼" TextWrapping="Wrap" TextAlignment="Center" FontSize="12" Foreground="#A8A8A8" HorizontalAlignment="Center"/>
            <TextBlock x:Name="CodeText" FontFamily="Consolas" FontSize="38" FontWeight="Bold" Foreground="#FFC94D" HorizontalAlignment="Center" Margin="0,6,0,2">
              <TextBlock.Effect><DropShadowEffect BlurRadius="18" ShadowDepth="0" Color="#F2B33D" Opacity="0.45"/></TextBlock.Effect>
            </TextBlock>
            <Grid Margin="0,8,0,0">
              <TextBlock x:Name="CodeTime" FontSize="12" Foreground="#A8A8A8" VerticalAlignment="Center"/>
              <Button x:Name="CopyButton" Style="{StaticResource SmallPill}" HorizontalAlignment="Right" ToolTip="複製配對碼">
                <TextBlock x:Name="CopyText" Text="複製"/>
              </Button>
            </Grid>
          </StackPanel>
        </Border>
        <Button x:Name="PairButton" Style="{StaticResource AccentButton}" ToolTip="產生一組配對碼：5 分鐘內有效、只能用一次">
          <StackPanel Orientation="Horizontal">
            <Path Data="M7,0 L7,14 M0,7 L14,7" Width="12" Height="12" Stretch="Uniform" StrokeThickness="2.4" StrokeStartLineCap="Round" StrokeEndLineCap="Round" VerticalAlignment="Center"
                  Stroke="{Binding Foreground, RelativeSource={RelativeSource AncestorType=Button}}"/>
            <TextBlock x:Name="PairText" Text="配對新裝置" Margin="8,0,0,0" VerticalAlignment="Center"/>
          </StackPanel>
        </Button>
        <TextBlock x:Name="DevicesNote" Margin="0,10,0,0" FontSize="12" Foreground="#8C8C8C" TextWrapping="Wrap" TextAlignment="Center" HorizontalAlignment="Center" MaxWidth="290"/>
        <TextBlock x:Name="DevicesHeader" Text="配對過的裝置" Margin="2,16,0,8" FontSize="12" Foreground="#7A7A7A"/>
        <ScrollViewer MaxHeight="248" VerticalScrollBarVisibility="Auto">
          <StackPanel x:Name="DeviceList"/>
        </ScrollViewer>
        <TextBlock x:Name="RevokedNote" Margin="2,4,0,0" FontSize="11" Foreground="#5A5A5A"/>
      </StackPanel>
      <!--Page-->
    </StackPanel>
  </Border>
</Window>
'@

$xaml = $xaml.Replace('<!--TabStyle-->', $TabStyleXaml).Replace('<!--Tabs-->', $TabsXaml).Replace('<!--Page-->', $PageXaml)
$window = [System.Windows.Markup.XamlReader]::Parse($xaml)
$ui = @{}
foreach ($n in @('Frame', 'TitleBar', 'CloseButton', 'PowerButton', 'Ring', 'PowerIcon', 'StatusText', 'HintText', 'UpdateButton', 'VersionText', 'DevicesButton',
    'MainView', 'DevicesView', 'BackButton', 'CodeCard', 'CodeText', 'CodeTime', 'CopyButton', 'CopyText', 'PairButton', 'PairText', 'DevicesNote', 'DevicesHeader', 'DeviceList', 'RevokedNote',
    'Tabs', 'TabHost', 'TabPc', 'Extra', 'MoreButton', 'CodeWhere', 'DevicesTitle', 'PageView', 'PageBack', 'PageTitle', 'PageBody', 'PageNote')) { $ui[$n] = $window.FindName($n) }
# 電源鈕按了會做什麼：start、stop 或 none（不能按）。
$script:power = 'none'

function New-Brush([string]$Hex) { return [System.Windows.Media.BrushConverter]::new().ConvertFromString($Hex) }
function New-Color([string]$Hex) { return [System.Windows.Media.ColorConverter]::ConvertFromString($Hex) }

# 一組外觀：底色中心、鈕的內圈、外環、圖示、大字的顏色，與外環發不發光。
$looks = @{
  On      = @{ Tray = 'on'; Center = '#0F2A1D'; Inner = '#0E1F17'; Ring = '#1FD17A'; Icon = '#1FD17A'; Text = '#FFFFFF'; Glow = $true }
  Off     = @{ Tray = 'off'; Center = '#1C1C1C'; Inner = '#141414'; Ring = '#3A3A3A'; Icon = '#6A6A6A'; Text = '#BDBDBD'; Glow = $false }
  Busy    = @{ Tray = 'busy'; Center = '#2A2110'; Inner = '#1A1509'; Ring = '#F2B33D'; Icon = '#F2B33D'; Text = '#FFFFFF'; Glow = $true }
  Wait    = @{ Tray = 'off'; Center = '#211B10'; Inner = '#17130A'; Ring = '#8A6A2A'; Icon = '#C9A24A'; Text = '#FFFFFF'; Glow = $false }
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
    $ui.Extra.Children.Clear()
    $script:drawn = ''
    return
  }
  $wasBusy = $null -ne $script:busy
  $script:busy = $null
  if ($script:paired) {
    # 剛更新完這台電腦：版本變了，請它再看一次。
    if ($wasBusy -and $script:hostProc) { Send-Host 'look' @{} { param($a) } }
    Update-HostMain
    return
  }
  if ($ui.Tabs.Visibility -eq 'Visible') { $ui.Tabs.Visibility = 'Collapsed'; $ui.Extra.Children.Clear(); $script:drawn = ''; $script:side = $null }
  $script:serverRunning = $false
  $script:serviceMissing = $false
  $service = if ($Preview) { [pscustomobject]@{ Status = $Preview } } else { Get-Service -Name $Name -ErrorAction SilentlyContinue }
  if (-not $service) {
    $script:serviceMissing = $true
    Set-Look 'Missing'
    $ui.StatusText.Text = '找不到 iStock 的服務'
    $ui.HintText.Text = '先照安裝說明（installer\README.md）第 11 步註冊服務。'
    $script:power = 'none'
    $ui.PowerButton.IsEnabled = $false
    $ui.UpdateButton.IsEnabled = $false
    return
  }
  $state = "$($service.Status)"
  $script:serverRunning = ($state -eq 'Running')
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
# 配對碼還在等時收起「配對新裝置」；正在要配對碼或排著隊時不能再按；伺服器關著時配對不能按、不列裝置，配對碼也收掉。
function Update-DevicesAvailability {
  $pairCalling = $script:devCall -and $script:devCall.Kind -eq 'pair'
  if (-not $script:serverRunning -and $script:codeUntil) { Stop-Code; return }
  $ui.PairButton.Visibility = if ($script:codeUntil) { 'Collapsed' } else { 'Visible' }
  $ui.PairButton.IsEnabled = $script:serverRunning -and -not $script:pairPending -and -not $pairCalling
  $listed = $script:serverRunning -or $script:paired
  $ui.DevicesHeader.Visibility = if ($listed) { 'Visible' } else { 'Collapsed' }
  $shown = $ui.DevicesView.Visibility -eq 'Visible'
  if (-not $script:serverRunning) {
    # 清單清掉時改名也結束（輸入框沒有焦點時拿掉它不會觸發「失去焦點」）。連接過主機時留著上次看到的清單，那一台關著也能撤銷。
    if (-not $script:paired) {
      $script:editing = $null
      $script:nameNew = ''
      $ui.DeviceList.Children.Clear()
      $ui.RevokedNote.Text = ''
    }
    if ($shown -and -not ($script:paired -and $ui.DevicesNote.Text)) {
      $text = if ($script:serviceMissing) { '找不到 iStock 的服務：先照安裝說明（installer\README.md）第 11 步註冊服務。' } else { '伺服器開著才能配對：回上一頁按中間的鈕開始。' }
      Set-DevicesNote $text
    }
  } elseif (-not $script:wasRunning -and $shown) {
    # 剛開起來：拿掉「開著才能配對」，讀一次清單。
    Set-DevicesNote ''
    Update-DeviceList
  }
  $script:wasRunning = $script:serverRunning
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
  $tray = if ($script:paired) { Get-Field $script:hostView 'tray' } else { $null }
  if ($tray) {
    $script:tray.Text = "iStock：$(Get-Field $tray 'text')"
    $tip = Get-Field $tray 'power'
    $powerItem.Text = if ($tip) { "$tip" } else { '開關' }
    $powerItem.Enabled = [bool]$tip -and $script:power -ne 'none'
  } else {
    $powerItem.Text = if ($script:power -eq 'stop') { '關閉伺服器' } else { '開始伺服器' }
    $powerItem.Enabled = ($script:power -ne 'none')
  }
  $updateItem.Enabled = $ui.UpdateButton.IsEnabled
  $pairItem.Enabled = $script:serverRunning
}
function Update-Panel { Update-PanelCore; Update-DevicesAvailability; Update-Tray }

# 在新的視窗跑同一個資料夾裡的 .cmd（帶服務名稱）。檔不在（例如還沒更新到有這支的版本）或打不開時跳訊息框，面板不關。
function Invoke-Step([string]$File, [string]$Label) {
  try {
    $path = Join-Path $Here $File
    if (-not (Test-Path -LiteralPath $path)) { throw "找不到 $File：先按「更新」拿到新版。" }
    $script:busy = Start-Process -FilePath $path -ArgumentList @('--service', $Name) -WorkingDirectory $Here -PassThru
    $script:busyLabel = $Label
    # 開始、更新、關閉都可能重開伺服器，配對碼只存在伺服器的記憶體裡：先收掉，之後再按一次就好。
    if ($script:codeUntil) { Stop-Code; Set-DevicesNote '伺服器可能會重開，剛才的配對碼收掉了；好了之後再按一次。' }
  } catch {
    [void][System.Windows.MessageBox]::Show("沒有$($Label)：$($_.Exception.Message)", 'iStock')
  }
  Update-Panel
}
function Invoke-Power {
  if ($script:paired) { Invoke-Act $script:powerAct @{}; return }
  switch ($script:power) {
    'start' { Invoke-Step 'istock-start.cmd' '開始' }
    'stop' { Invoke-Step 'istock-stop.cmd' '關閉' }
  }
}
# 只更新這一頁的那一台；連主機的小程式開不起來時是更新這台電腦。
function Invoke-Update { if ($script:paired -and $script:hostView -and (Get-Side) -eq 'host') { Invoke-Act 'update' @{} } else { Invoke-Step 'istock-update.cmd' '更新' } }
# ── 裝置頁 ──
# 在背景跑 istock-devices.cmd（不開視窗），讀它印的一行 JSON；同時只跑一個。回傳 $false 表示上一個還沒跑完。
# 參數只會是 pair、devices、revoke、rename、18 個十六進位字的裝置代號與 base64url 的名字（只有英數字、- 與 _），組命令列不用擔心引號。
# -Snapshot 時不跑，用假的回應畫圖。
function Start-DevicesCall([string]$Kind, [string[]]$ArgList, [scriptblock]$OnDone) {
  if ($script:devCall) { return $false }
  if ($Scene) { & $OnDone (Get-SceneAnswer $Kind); return $true }
  # 清單兩台都問那個小程式（關著的也有上次看到的）；這台電腦的配對與改名照舊。
  if ($script:paired -and ($Kind -eq 'devices' -or ($Kind -eq 'pair' -and (Get-Side) -eq 'host'))) { Start-HostDevicesCall $Kind $OnDone; return $true }
  if ($Snapshot) { & $OnDone (Get-PreviewAnswer $Kind); return $true }
  $cmd = Join-Path $Here 'istock-devices.cmd'
  if (-not (Test-Path -LiteralPath $cmd)) { & $OnDone (New-Failure '找不到 istock-devices.cmd：先按「更新」拿到新版。'); return $true }
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
  $psi.Arguments = "/d /c `"`"$cmd`" $((@($Kind) + $ArgList + @('--service', $Name)) -join ' ')`""
  $psi.WorkingDirectory = $Here
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  try { $proc = [System.Diagnostics.Process]::Start($psi) } catch { & $OnDone (New-Failure ('跑不起來：' + $_.Exception.Message)); return $true }
  $script:devCall = @{ Kind = $Kind; Proc = $proc; Out = $proc.StandardOutput.ReadToEndAsync(); Err = $proc.StandardError.ReadToEndAsync(); Started = [DateTime]::UtcNow; OnDone = $OnDone }
  $devTimer.Start()
  return $true
}
# 背景的呼叫跑完了沒：跑完就讀回應、交給 OnDone，再跑排著隊的那一個。超過 60 秒（第一次用時 Node 可能要先下載套件）整串結束掉。
function Complete-DevicesCall {
  $c = $script:devCall
  if (-not $c -or $c['Host']) { $devTimer.Stop(); return }
  $answer = $null
  if ($c.Proc.HasExited -and $c.Out.IsCompleted) {
    try {
      $line = @("$($c.Out.Result)" -split "`r?`n" | Where-Object { $_.Trim().StartsWith('{') }) | Select-Object -Last 1
      if ($line) { $answer = $line | ConvertFrom-Json }
    } catch { $answer = $null }
    if ($null -eq (Get-Field $answer 'ok')) { $answer = New-Failure '看不懂回應（Node 裝好了嗎？見安裝說明第 10 步）' }
  } elseif (([DateTime]::UtcNow - $c.Started).TotalSeconds -gt 60) {
    # cmd.exe 下面還有 node：連子程序一起結束，不留在背景。
    try { & (Join-Path $env:SystemRoot 'System32\taskkill.exe') /T /F /PID $c.Proc.Id 2>&1 | Out-Null } catch { }
    $answer = New-Failure '伺服器沒有回應；等一下再試。'
  } else { return }
  try { $c.Proc.Dispose() } catch { }
  $script:devCall = $null
  $devTimer.Stop()
  & $c.OnDone $answer
  Update-DevicesAvailability
  if (-not $script:devCall -and $script:queued) { $next = $script:queued; $script:queued = $null; & $next }
}
# -Snapshot 時的假回應（看外觀用；不連伺服器）。
function Get-PreviewAnswer([string]$Kind) {
  switch ($Kind) {
    'pair' { return [pscustomobject]@{ ok = $true; result = [pscustomobject]@{ code = 'K7MP4QRW'; seconds = 287; until = ''; issued = 2000 } } }
    'devices' {
      $list = @(
        [pscustomobject]@{ id = ('a' * 18); label = 'iPhone 主畫面 App'; name = '工作用 iPhone'; paired = '12/11 21:13'; pairedMs = 1000; lastSeen = '3 分鐘前' },
        [pscustomobject]@{ id = ('b' * 18); label = 'iPad Safari'; name = ''; paired = '12/12 09:02'; pairedMs = 1000; lastSeen = '剛剛' })
      return [pscustomobject]@{ ok = $true; result = [pscustomobject]@{ devices = $list; revoked = 2 } }
    }
    'rename' { return [pscustomobject]@{ ok = $true; result = [pscustomobject]@{ name = '' } } }
    default { return [pscustomobject]@{ ok = $true; result = [pscustomobject]@{ revoked = 1 } } }
  }
}
function Set-DevicesNote([string]$Text, [string]$Color = '#8C8C8C') {
  $ui.DevicesNote.Foreground = New-Brush $Color
  $ui.DevicesNote.Text = $Text
}
function Show-Failure($Answer) {
  $text = Get-Field $Answer 'error'
  Set-DevicesNote $(if ($text) { "$text" } else { '沒有成功；等一下再試。' }) '#E07A6A'
}
# 一台裝置一列：名字（自己取的；沒取就是伺服器給的名稱）、配對與最後連線的時間、「改名」與「撤銷」兩顆鈕
# （撤銷按一次變「確定撤銷？」，4 秒內再按才撤銷）。
function New-DeviceRow($Device) {
  $row = [System.Windows.Controls.Border]::new()
  $row.CornerRadius = [System.Windows.CornerRadius]::new(12)
  $row.Background = New-Brush '#121212'
  $row.BorderBrush = New-Brush '#262626'
  $row.BorderThickness = [System.Windows.Thickness]::new(1)
  $row.Padding = [System.Windows.Thickness]::new(14, 10, 10, 10)
  $row.Margin = [System.Windows.Thickness]::new(0, 0, 0, 8)
  $grid = [System.Windows.Controls.Grid]::new()
  [void]$grid.ColumnDefinitions.Add([System.Windows.Controls.ColumnDefinition]::new())
  $auto = [System.Windows.Controls.ColumnDefinition]::new()
  $auto.Width = [System.Windows.GridLength]::Auto
  [void]$grid.ColumnDefinitions.Add($auto)
  $id = "$(Get-Field $Device 'id')"
  $label = "$(Get-Field $Device 'label')"
  $given = "$(Get-Field $Device 'name')"
  $texts = [System.Windows.Controls.StackPanel]::new()
  $title = [System.Windows.Controls.TextBlock]::new()
  $title.Text = if ($given) { $given } else { $label }
  $title.FontSize = 14
  $title.FontWeight = [System.Windows.FontWeights]::SemiBold
  $title.Foreground = New-Brush '#EDEDED'
  $title.TextTrimming = 'CharacterEllipsis'
  [void]$texts.Children.Add($title)
  if ($given) {
    $kind = [System.Windows.Controls.TextBlock]::new()
    $kind.Text = $label
    $kind.FontSize = 11
    $kind.Margin = [System.Windows.Thickness]::new(0, 2, 0, 0)
    $kind.Foreground = New-Brush '#A8A8A8'
    [void]$texts.Children.Add($kind)
  }
  # 放不下就整段換到下一行，不折在字中間。
  $sub = [System.Windows.Controls.WrapPanel]::new()
  $sub.Margin = [System.Windows.Thickness]::new(0, 3, 0, 0)
  foreach ($part in @("配對 $(Get-Field $Device 'paired')", "最後連線 $(Get-Field $Device 'lastSeen')")) {
    $one = [System.Windows.Controls.TextBlock]::new()
    $one.Text = $part
    $one.FontSize = 11
    $one.Margin = [System.Windows.Thickness]::new(0, 0, 11, 0)
    $one.Foreground = New-Brush '#8A8A8A'
    [void]$sub.Children.Add($one)
  }
  [void]$texts.Children.Add($sub)
  $buttons = [System.Windows.Controls.StackPanel]::new()
  $buttons.Orientation = 'Horizontal'
  $buttons.VerticalAlignment = 'Center'
  $buttons.Margin = [System.Windows.Thickness]::new(8, 0, 0, 0)
  $rename = [System.Windows.Controls.Button]::new()
  $rename.Style = $window.FindResource('SmallPill')
  $rename.Content = '改名'
  $rename.Margin = [System.Windows.Thickness]::new(0, 0, 6, 0)
  $rename.ToolTip = '替這台取個名字（同一種裝置有好幾台時分得出來）；名字只存在這台電腦'
  $rename.Tag = @{ Id = $id; Label = $label; Name = $given; Texts = $texts; Title = $title }
  $rename.Add_Click({ param($sender, $e) Start-RenameEdit $sender.Tag })
  $button = [System.Windows.Controls.Button]::new()
  $button.Style = $window.FindResource('SmallPill')
  $button.Content = '撤銷'
  $button.ToolTip = '這台馬上斷線，要再用得重新配對'
  $button.Tag = @{ Id = $id; Label = $(if ($given) { $given } else { $label }); ArmedAt = $null }
  $button.Add_Click({ param($sender, $e) Invoke-Revoke $sender })
  [void]$buttons.Children.Add($rename)
  [void]$buttons.Children.Add($button)
  [System.Windows.Controls.Grid]::SetColumn($buttons, 1)
  [void]$grid.Children.Add($texts)
  [void]$grid.Children.Add($buttons)
  $row.Child = $grid
  $row.Tag = $rename.Tag
  return $row
}
# 名字經命令列傳給 istock-devices.cmd 時編成 base64url（只有英數字、- 與 _），cmd.exe 不會把它當特殊字元。
function ConvertTo-NameArg([string]$Text) {
  return [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($Text)).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}
# 改名：名字那一行換成輸入框，Enter 存、Esc 不改、點到別處也存。同時只改一台。
function Start-RenameEdit($Info, [string]$Note = '打好按 Enter 存（Esc 不改）；名字只存在這台電腦。') {
  if ($script:editing -or $Info.Id -cnotmatch '\A[0-9a-f]{18}\z') { return }
  $i = $Info.Texts.Children.IndexOf($Info.Title)
  if ($i -lt 0) { return }
  $box = [System.Windows.Controls.TextBox]::new()
  $script:editing = $box
  $box.Text = $Info.Name
  $box.MaxLength = 20
  $box.FontSize = 14
  $box.Padding = [System.Windows.Thickness]::new(3, 1, 3, 1)
  $box.Background = New-Brush '#1C1C1C'
  $box.Foreground = New-Brush '#EDEDED'
  $box.BorderBrush = New-Brush '#8A6A2A'
  $box.CaretBrush = New-Brush '#F2C15A'
  $box.SelectionBrush = New-Brush '#8A6A2A'
  $box.Tag = $Info
  $Info.Texts.Children.RemoveAt($i)
  $Info.Texts.Children.Insert($i, $box)
  $box.Add_KeyDown({
    param($sender, $e)
    if ($e.Key -eq [System.Windows.Input.Key]::Return) { $e.Handled = $true; Complete-RenameEdit $sender $true }
    elseif ($e.Key -eq [System.Windows.Input.Key]::Escape) { $e.Handled = $true; Complete-RenameEdit $sender $false }
  })
  # 右鍵的「剪下／複製／貼上」選單拿走焦點不算離開。
  $box.Add_LostKeyboardFocus({ param($sender, $e) if ($e.NewFocus -is [System.Windows.Controls.ContextMenu] -or $e.NewFocus -is [System.Windows.Controls.MenuItem]) { return }; Complete-RenameEdit $sender $true })
  [void]$box.Focus()
  $box.SelectAll()
  Set-DevicesNote $Note '#C9A24A'
}
function Complete-RenameEdit($Box, [bool]$Save) {
  if ($script:editing -ne $Box) { return }
  $info = $Box.Tag
  # 先清掉再拿掉輸入框：拿掉時又會觸發一次「失去焦點」。
  $script:editing = $null
  $name = $Box.Text.Trim()
  $changed = $Save -and ($name -cne $info.Name)
  # 前一個還在跑、隊伍也滿了：這次存不了，標題維持原本的。
  $blocked = $changed -and $script:devCall -and $script:queued
  if ($changed -and -not $blocked) {
    $info.Title.Text = $(if ($name) { $name } else { $info.Label })
    $info.Name = $name
  }
  $i = $info.Texts.Children.IndexOf($Box)
  if ($i -ge 0) {
    $info.Texts.Children.RemoveAt($i)
    $info.Texts.Children.Insert($i, $info.Title)
  }
  if ($blocked) { Set-DevicesNote '正在處理上一個，名字沒存到；稍等再改一次。' '#E07A6A'; return }
  if (-not $changed) {
    Set-DevicesNote ''
    if ($script:redrawSkipped -and -not $script:armed) { $script:redrawSkipped = $false; Update-DeviceList }
    return
  }
  # 名字清空時不送名字（cmd.exe 會吃掉空的參數），背景工具當成拿掉名字。
  $script:renameArgs = if ($name) { @($info.Id, (ConvertTo-NameArg $name)) } else { @($info.Id) }
  # 排在一個還在跑的清單後面時，那份清單是改名前讀的：回來時不重畫（改名存好會再讀一次）。
  if ($script:devCall) { $script:renamePending = $true; $script:queued = { Start-Rename } } else { Start-Rename }
}
function Start-Rename {
  $script:renamePending = $false
  [void](Start-DevicesCall 'rename' $script:renameArgs {
    param($a)
    if (Get-Field $a 'ok') {
      $n = "$(Get-Field (Get-Field $a 'result') 'name')"
      Set-DevicesNote $(if ($n) { "已改名：$n" } else { '已拿掉名字' })
    } else { Show-Failure $a }
    $script:redrawSkipped = $false
    Update-DeviceList
  })
}
function Show-DeviceList($Answer) {
  if (-not (Get-Field $Answer 'ok')) { Show-Failure $Answer; return }
  $result = Get-Field $Answer 'result'
  $devices = @(Get-Field $result 'devices' | Where-Object { $null -ne $_ })
  # 配對碼還在等時：配對時間不早於拿到配對碼的那一刻，就是剛配好的那台（清單沒讀到也不會誤判）。
  if ($script:codeUntil -and $script:pairIssued -gt 0) {
    $new = @($devices | Where-Object { [double](Get-Field $_ 'pairedMs') -ge $script:pairIssued }) | Select-Object -First 1
    if ($new) {
      Stop-Code
      Set-DevicesNote "✓ 配對好了：$(Get-Field $new 'label')" '#1FD17A'
      # 剛配好的那台：畫好清單後直接請他取名（同一種裝置有好幾台時才分得出來）。
      if (-not $script:editing -and $ui.DevicesView.Visibility -eq 'Visible') { $script:nameNew = "$(Get-Field $new 'id')" }
    }
  }
  # 有一顆撤銷鈕正等著第二下、或正在改名時不重畫，免得按到別的列、打到一半的字不見。
  if ($script:armed -or $script:editing -or $script:renamePending) { $script:redrawSkipped = $true; return }
  $ui.DeviceList.Children.Clear()
  foreach ($d in $devices) { [void]$ui.DeviceList.Children.Add((New-DeviceRow $d)) }
  if (-not $devices.Count) {
    $empty = [System.Windows.Controls.TextBlock]::new()
    $empty.Text = '還沒有配對過的裝置'
    $empty.FontSize = 12
    $empty.Foreground = New-Brush '#6A6A6A'
    $empty.Margin = [System.Windows.Thickness]::new(2, 0, 0, 0)
    [void]$ui.DeviceList.Children.Add($empty)
  }
  $revoked = [int](Get-Field $result 'revoked')
  $ui.RevokedNote.Text = if ($revoked -gt 0) { "另有 $revoked 台已撤銷" } else { '' }
  if ($script:nameNew -and $ui.DevicesView.Visibility -eq 'Visible') {
    $row = @($ui.DeviceList.Children | Where-Object { $_.Tag -is [hashtable] -and $_.Tag.Id -eq $script:nameNew }) | Select-Object -First 1
    $script:nameNew = ''
    if ($row) { Start-RenameEdit $row.Tag "✓ 配對好了：$($row.Tag.Label)。替它取個名字（例如「工作用 iPhone」），按 Enter 存。" }
  }
}
function Update-DeviceList { [void](Start-DevicesCall 'devices' @() { param($a) Show-DeviceList $a }) }
function Show-Devices {
  Show-View 'DevicesView'
  if (-not $script:codeUntil) { Set-DevicesNote '' }
  $ui.DevicesTitle.Text = if (-not $script:paired) { '裝置' } elseif ((Get-Side) -eq 'host') { '主機的裝置' } else { '這台電腦的裝置' }
  Update-DevicesAvailability
  if ($script:serverRunning -or $script:paired) { Update-DeviceList }
}
function Show-Main {
  $script:nameNew = ''
  Show-View 'MainView'
}
function Update-CodeTime {
  $left = [int][Math]::Ceiling(($script:codeUntil - [DateTime]::UtcNow).TotalSeconds)
  if ($left -le 0) { Stop-Code; Set-DevicesNote '配對碼過期了；要再配一台就再按一次。'; return }
  $ui.CodeTime.Text = ('{0}:{1:00} 內有效・只能用一次' -f [Math]::Floor($left / 60), ($left % 60))
}
function Stop-Code {
  $codeTimer.Stop()
  $script:codeUntil = $null
  $script:pairIssued = 0
  $script:pairCode = ''
  $ui.CodeCard.Visibility = 'Collapsed'
  $ui.CodeText.Text = ''
  Update-DevicesAvailability
}
# 要一組配對碼。上一個呼叫還在跑時排隊，跑完馬上接著要。
function Start-Pair {
  if (-not $script:serverRunning) { Update-DevicesAvailability; return }
  # 已經有碼、正在要或排著隊：不再要第二組（右下角選單可能連點）。
  if ($script:codeUntil -or $script:pairPending -or ($script:devCall -and $script:devCall.Kind -eq 'pair')) { return }
  if ($script:devCall) {
    if ($script:queued) { Set-DevicesNote '正在處理上一個，稍等再按。'; return }
    $script:pairPending = $true
    $script:queued = { $script:pairPending = $false; Start-Pair }
    Update-DevicesAvailability
    return
  }
  [void](Start-DevicesCall 'pair' @() {
    param($a)
    if (-not (Get-Field $a 'ok')) { Show-Failure $a; return }
    $r = Get-Field $a 'result'
    $code = "$(Get-Field $r 'code')"
    $seconds = 0
    $issued = 0.0
    # 配對碼 8 個字、有效 1～600 秒；不像的話不顯示（避免倒數或判斷「配好了」出錯）。
    if ($code -cnotmatch '\A[2-9A-HJKMNP-Z]{8}\z' -or -not [int]::TryParse("$(Get-Field $r 'seconds')", [ref]$seconds) -or $seconds -lt 1 -or $seconds -gt 600 -or -not [double]::TryParse("$(Get-Field $r 'issued')", [ref]$issued)) {
      Set-DevicesNote '配對碼的回應不對；再按一次試試。' '#E07A6A'
      return
    }
    $script:pairCode = $code
    $script:pairIssued = $issued
    $ui.CodeText.Text = $code.Substring(0, 4) + ' ' + $code.Substring(4)
    $ui.CopyText.Text = '複製'
    $where = "$(Get-Field $r 'address')"
    $ui.CodeWhere.Text = if ($where) { "在手機或平板打開 $where`n再輸入這組配對碼" } else { '在手機或平板的 iStock 輸入這組配對碼' }
    $ui.CodeCard.Visibility = 'Visible'
    $script:codeUntil = [DateTime]::UtcNow.AddSeconds($seconds)
    $script:codeTicks = 0
    Set-DevicesNote '每台裝置各要一組；在 Safari 配過、加到主畫面之後，主畫面的 App 還要再配一次。'
    Update-CodeTime
    $codeTimer.Start()
  })
  Update-DevicesAvailability
}
function Reset-RevokeButton($Button) {
  $Button.Tag.ArmedAt = $null
  $Button.Content = '撤銷'
  $Button.ClearValue([System.Windows.Controls.Control]::ForegroundProperty)
  $Button.ClearValue([System.Windows.Controls.Control]::BorderBrushProperty)
  if ($script:armed -eq $Button) { $script:armed = $null }
  if (-not $script:armed -and $script:redrawSkipped) { $script:redrawSkipped = $false; Update-DeviceList }
}
function Invoke-Revoke($Button) {
  $info = $Button.Tag
  if ($info.Id -cnotmatch '\A[0-9a-f]{18}\z') { return }
  # 兩台的配對是分開的：換一頁問清楚要擋哪幾個。
  if ($script:paired) { Invoke-Act 'open' @{ page = 'devices-revoke'; side = Get-Side; id = $info.Id }; return }
  if (-not $info.ArmedAt) {
    if ($script:armed) { Reset-RevokeButton $script:armed }
    $info.ArmedAt = [DateTime]::UtcNow
    $script:armed = $Button
    $Button.Content = '確定撤銷？'
    $Button.Foreground = New-Brush '#FF8A7A'
    $Button.BorderBrush = New-Brush '#7A2A2A'
    $reset = New-Object System.Windows.Threading.DispatcherTimer
    $reset.Interval = [TimeSpan]::FromSeconds(4)
    $reset.Tag = $Button
    $reset.Add_Tick({ param($t, $e) $t.Stop(); if ($t.Tag.Tag.ArmedAt) { Reset-RevokeButton $t.Tag } })
    $reset.Start()
    return
  }
  # 連點兩下（0.4 秒內）不算確定。
  if (([DateTime]::UtcNow - $info.ArmedAt).TotalMilliseconds -lt 400) { return }
  $Button.IsEnabled = $false
  $Button.Content = '撤銷中…'
  $info.ArmedAt = $null
  $script:armed = $null
  # 一次只撤銷一台：前一台還在跑或排著隊、或隊伍滿了，就請他等一下。
  if ($script:queued -or ($script:devCall -and $script:devCall.Kind -eq 'revoke')) { Set-DevicesNote '正在處理上一個，稍等再按。'; Reset-RevokeButton $Button; $Button.IsEnabled = $true; return }
  $script:revokeId = $info.Id
  $script:revokeLabel = $info.Label
  $script:revokeButton = $Button
  if ($script:devCall) { $script:queued = { Start-Revoke } } else { Start-Revoke }
}
function Start-Revoke {
  [void](Start-DevicesCall 'revoke' @($script:revokeId) {
    param($a)
    if (Get-Field $a 'ok') { Set-DevicesNote "已撤銷：$($script:revokeLabel)" }
    else {
      Show-Failure $a
      if ($script:revokeButton) { Reset-RevokeButton $script:revokeButton; $script:revokeButton.IsEnabled = $true }
    }
    $script:revokeButton = $null
    Update-DeviceList
  })
}
# 複製配對碼：標成不進 Windows 的剪貼簿歷程、不同步到雲端（配對碼 5 分鐘就失效，也不留紀錄）。
function Copy-PairCode {
  if (-not $script:pairCode) { return }
  try {
    $data = [System.Windows.DataObject]::new()
    $data.SetData([System.Windows.DataFormats]::UnicodeText, $script:pairCode)
    $data.SetData('CanIncludeInClipboardHistory', [System.IO.MemoryStream]::new([BitConverter]::GetBytes([int]0)))
    $data.SetData('CanUploadToCloudClipboard', [System.IO.MemoryStream]::new([BitConverter]::GetBytes([int]0)))
    [System.Windows.Clipboard]::SetDataObject($data, $true)
    $ui.CopyText.Text = '已複製'
  } catch { $ui.CopyText.Text = '複製不了' }
}
$script:pairCode = ''
$script:revokeId = ''
$script:revokeLabel = ''
$script:revokeButton = $null
$script:redrawSkipped = $false
$script:editing = $null
$script:nameNew = ''
$script:exited = $null
$script:renameArgs = @()
$script:renamePending = $false
$devTimer = New-Object System.Windows.Threading.DispatcherTimer
$devTimer.Interval = [TimeSpan]::FromMilliseconds(150)
$devTimer.Add_Tick({ Complete-DevicesCall })
# 配對碼的倒數；視窗開著時每 3 秒順便看有沒有配好。
$codeTimer = New-Object System.Windows.Threading.DispatcherTimer
$codeTimer.Interval = [TimeSpan]::FromSeconds(1)
$codeTimer.Add_Tick({
  if (-not $script:codeUntil) { $codeTimer.Stop(); return }
  Update-CodeTime
  $script:codeTicks++
  if ($script:codeUntil -and $script:codeTicks % 3 -eq 0 -and $window.IsVisible -and -not $script:devCall -and -not $script:queued) { Update-DeviceList }
})
$ui.DevicesButton.Add_Click({ Show-Devices })
$ui.BackButton.Add_Click({ Show-Main })
$ui.PairButton.Add_Click({ Start-Pair })
$ui.CopyButton.Add_Click({ Copy-PairCode })

# 收進右下角：第一次收的時候跳一則通知，說圖示在哪裡。
function Hide-ToTray {
  $window.Hide()
  if ($script:tray -and -not $script:toldTray) {
    $script:toldTray = $true
    $script:tray.ShowBalloonTip(5000, 'iStock 收到右下角了', '藍白色是伺服器開著、灰色是關著、閃爍是正在處理。點圖示再打開；右鍵可以開始、關閉或結束。', [System.Windows.Forms.ToolTipIcon]::None)
  }
}
function Show-Panel {
  # 結束到一半：舊的畫面已經不動了，不叫回來，跳一則通知。
  if ($script:exiting) { if ($script:tray) { $script:tray.ShowBalloonTip(5000, 'iStock', '還在做完剛才的，好了會自己結束；等一下再打開。', [System.Windows.Forms.ToolTipIcon]::Info) }; return }
  $window.Show()
  $window.WindowState = 'Normal'
  [void]$window.Activate()
  Update-Panel
  # 收在右下角時可能配好或撤銷了：裝置頁開著就重讀一次。
  if ($ui.DevicesView.Visibility -eq 'Visible' -and ($script:serverRunning -or $script:paired)) { Update-DeviceList }
}
# 真的結束：拿掉右下角的圖示、關視窗、結束程式（伺服器照樣開著或關著）。換到一半的先做完：這時候再開一個面板會兩個一起換。
function Exit-Panel {
  if ($script:exiting -or -not (Confirm-Leave)) { return }
  $script:exiting = $true
  if ($script:hostProc) {
    $link = $script:hostProc
    $script:hostProc = $null
    $hostTimer.Stop()
    try { $link.In.Close() } catch { }
    $window.Hide()
    if ($script:tray) { $script:tray.Text = 'iStock：正在做完剛才的，好了會自己結束' }
    $menu.Enabled = $false
    $timer.Stop()
    # 一邊讀掉它說的，不然它寫滿了會卡住。
    $script:leaveUntil = [DateTime]::UtcNow.AddMinutes(10)
    $script:leavingLink = $link
    $leaveTimer.Start()
    return
  }
  Stop-Panel
}
function Stop-Panel {
  if ($script:tray) { $script:tray.Visible = $false; $script:tray.Dispose() }
  $window.Close()
  [System.Windows.Application]::Current.Shutdown()
}
$leaveTimer = New-Object System.Windows.Threading.DispatcherTimer
$leaveTimer.Interval = [TimeSpan]::FromMilliseconds(200)
$leaveTimer.Add_Tick({
  $link = $script:leavingLink
  while ($link.Read.IsCompleted) { $line = $null; try { $line = $link.Read.Result } catch { }; if ($null -eq $line) { break }; $link.Read = $link.Out.ReadLineAsync() }
  if ($link.Proc.HasExited -or [DateTime]::UtcNow -gt $script:leaveUntil) { $leaveTimer.Stop(); Stop-Panel }
})
$ui.PowerButton.Add_Click({ Invoke-Power })
$ui.UpdateButton.Add_Click({ Invoke-Update })
$ui.MoreButton.Add_Click({ Show-More })
$ui.PageBack.Add_Click({ Close-Page })
$ui.TabHost.Add_Click({ Show-Side 'host' })
$ui.TabPc.Add_Click({ Show-Side 'pc' })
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

if ($Scene) {
  $sceneData = [IO.File]::ReadAllText($Scene) | ConvertFrom-Json
  $live = Get-Field $sceneData 'live'
  if ($live) {
    # 真的開旁邊的 istock-host.cmd，等到第一個樣子，按一下，再等它回答（CI 用；沒有訊息迴圈，自己讀）。
    $until = [DateTime]::UtcNow.AddSeconds(40)
    [void](Start-HostLink)
    while (-not $script:hostView -and [DateTime]::UtcNow -lt $until) { Start-Sleep -Milliseconds 50; Read-HostLink }
    Invoke-Act "$(Get-Field $live 'act')" (Get-Field $live 'args')
    while ($script:pressing -and [DateTime]::UtcNow -lt $until) { Start-Sleep -Milliseconds 50; Read-HostLink }
    # 還在做的時候打開別的頁。
    if (Get-Field $live 'page') { Show-Page (Get-Field $live 'page') }
    while ($script:hostWait.Count -and [DateTime]::UtcNow -lt $until) { Start-Sleep -Milliseconds 50; Read-HostLink }
    # 和 Exit-Panel 一樣：不再等它，之後也不會再開一個。
    if ($script:hostProc) { $script:exiting = $true; $last = $script:hostProc; $script:hostProc = $null; $last.In.Close(); $script:exited = "$($last.Proc.WaitForExit(20000))/$(Start-HostLink)" }
  } else {
    $script:side = "$(Get-Field $sceneData 'side')"
    Set-HostView (Get-Field $sceneData 'view') 'scene'
    if (Get-Field $sceneData 'page') { Show-Page (Get-Field $sceneData 'page') }
  }
}
Update-Panel
if ($View -eq 'Devices') {
  Show-Devices
  if ($Preview -or ($Scene -and (Get-Field $sceneData 'pair'))) { Start-Pair }
  # 沒有訊息迴圈（-Check）：自己等背景的呼叫跑完（最多 70 秒，比單次 60 秒的時限長）。
  if ($Check) {
    $until = [DateTime]::UtcNow.AddSeconds(70)
    $wait = { while (($script:devCall -or $script:queued) -and [DateTime]::UtcNow -lt $until) { Start-Sleep -Milliseconds 100; Complete-DevicesCall } }
    & $wait
    # 有配對碼時再讀一次清單（看得到「配對好了」的判斷）。
    if ($script:codeUntil) { Update-DeviceList; & $wait }
    if ($script:devCall) { try { & (Join-Path $env:SystemRoot 'System32\taskkill.exe') /T /F /PID $script:devCall.Proc.Id 2>&1 | Out-Null } catch { } }
  }
}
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
  # 每一列名字那一行（改名中是輸入框的字）；名字的 base64url（CI 和 Node 的解法對照）。
  $titles = @($ui.DeviceList.Children | Where-Object { $_.Tag -is [hashtable] } | ForEach-Object { "$($_.Child.Children[0].Children[0].Text)" }) -join '/'
  $devicesInfo = if ($View -eq 'Devices') { "|devices=$($ui.DeviceList.Children.Count)|code=$($ui.CodeText.Text)|pair=$($ui.PairButton.Visibility)/$($ui.PairButton.IsEnabled)|titles=$titles|editing=$(if ($script:editing) { $script:editing.Tag.Id })|namearg=$(ConvertTo-NameArg '我的 iPhone 😀')|note=$($ui.DevicesNote.Text)" } else { '' }
  $sceneInfo = if ($Scene) { "|tabs=$($ui.Tabs.Visibility)|extra=$($ui.Extra.Children.Count)|page=$($ui.PageTitle.Text)/$($ui.PageBody.Children.Count)|side=$($script:side)|exited=$($script:exited)|fields=$(@($script:fields | ForEach-Object { $_.Id }) -join ',')" } else { '' }
  Write-Output "$($ui.StatusText.Text)|power=$($script:power)|update=$($ui.UpdateButton.IsEnabled)|trayicons=$loaded|appid=$identity$devicesInfo$sceneInfo"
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
$pairItem = $menu.Items.Add('配對新裝置')
[void]$menu.Items.Add([System.Windows.Forms.ToolStripSeparator]::new())
$exitItem = $menu.Items.Add('結束控制面板（伺服器照舊）')
$openItem.Add_Click({ Show-Panel })
$powerItem.Add_Click({
  # 連接過主機時管的是正在用的那一台；要確認的在面板上問。
  if ($script:paired) { Show-Panel; Close-Page; Show-Main; Show-Side "$(Get-Field (Get-Field $script:hostView 'tray') 'side')" }
  Invoke-Power
})
$updateItem.Add_Click({ if ($script:paired) { Show-Panel }; Invoke-Update })
$pairItem.Add_Click({ Show-Panel; if ($ui.DevicesView.Visibility -ne 'Visible') { Show-Devices }; if (-not $script:codeUntil) { Start-Pair } })
$exitItem.Add_Click({ Exit-Panel })
$script:tray = [System.Windows.Forms.NotifyIcon]::new()
$script:tray.ContextMenuStrip = $menu
$script:tray.Add_MouseClick({ param($sender, $e) if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Show-Panel } })
$script:tray.Add_BalloonTipClicked({ if (-not $script:exiting) { Show-Panel } })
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
