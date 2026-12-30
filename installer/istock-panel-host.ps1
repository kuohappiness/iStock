# 控制面板「連接過主機」的那一半：上面兩個分頁（主機、這台電腦）與小頁面。istock-panel.ps1 讀進來用，不單獨跑。
# 畫什麼、按了做什麼都由 istock-host.cmd（tools\panel-host.mjs）決定：它送來兩頁的樣子（view）與小頁面的一塊一塊，這裡照著畫，
# 按了就把那個鈕的 act、填的字、勾的格子送回去。沒連接過主機的人不會開它，畫面和原本一樣，只在「更多」裡多一個「連接主機」。
# 金鑰只從輸入框經標準輸入送給它，不進命令列、不寫檔、不印；送出去就把格子清掉。

$TabsXaml = @"
<Border x:Name="Tabs" Visibility="Collapsed" Width="296" Margin="0,0,0,20" Padding="3" CornerRadius="17" Background="#0E0E0E" BorderBrush="#2C2C2C" BorderThickness="1">
  <UniformGrid Columns="2">
    <Button x:Name="TabHost" Style="{StaticResource TabButton}"/>
    <Button x:Name="TabPc" Style="{StaticResource TabButton}"/>
  </UniformGrid>
</Border>
"@
$TabStyleXaml = @"
<Style x:Key="TabButton" TargetType="Button">
  <Setter Property="Cursor" Value="Hand"/>
  <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
  <Setter Property="Background" Value="Transparent"/>
  <Setter Property="Template">
    <Setter.Value>
      <ControlTemplate TargetType="Button">
        <Border Height="30" CornerRadius="15" Background="{TemplateBinding Background}"><ContentPresenter VerticalAlignment="Center" HorizontalAlignment="Center"/></Border>
      </ControlTemplate>
    </Setter.Value>
  </Setter>
</Style>
"@
$PageXaml = @"
<StackPanel x:Name="PageView" Visibility="Collapsed" Margin="22,0,22,22">
  <Grid Margin="0,0,0,14">
    <Button x:Name="PageBack" Style="{StaticResource TextButton}" HorizontalAlignment="Left" Margin="-8,0,0,0" ToolTip="回到開關">
      <StackPanel Orientation="Horizontal">
        <Path Data="M6,0 L0,6 L6,12" Width="7" Height="12" Stretch="Uniform" StrokeThickness="1.8" StrokeStartLineCap="Round" StrokeEndLineCap="Round" StrokeLineJoin="Round" VerticalAlignment="Center"
              Stroke="{Binding Foreground, RelativeSource={RelativeSource AncestorType=Button}}"/>
        <TextBlock Text="返回" Margin="6,0,0,0" VerticalAlignment="Center"/>
      </StackPanel>
    </Button>
    <TextBlock x:Name="PageTitle" FontSize="17" FontWeight="Bold" Foreground="#FFFFFF" HorizontalAlignment="Center" VerticalAlignment="Center"/>
  </Grid>
  <ScrollViewer MaxHeight="560" VerticalScrollBarVisibility="Auto">
    <ScrollViewer.Resources>
      <Style TargetType="ScrollBar">
        <Setter Property="Width" Value="9"/>
        <Setter Property="MinWidth" Value="9"/>
        <Setter Property="Template">
          <Setter.Value>
            <ControlTemplate TargetType="ScrollBar">
              <Track x:Name="PART_Track" IsDirectionReversed="True">
                <Track.Thumb>
                  <Thumb>
                    <Thumb.Template>
                      <ControlTemplate TargetType="Thumb"><Border Margin="5,0,0,0" CornerRadius="2" Background="#4A4A4A"/></ControlTemplate>
                    </Thumb.Template>
                  </Thumb>
                </Track.Thumb>
              </Track>
            </ControlTemplate>
          </Setter.Value>
        </Setter>
      </Style>
    </ScrollViewer.Resources>
    <StackPanel x:Name="PageBody"/>
  </ScrollViewer>
  <TextBlock x:Name="PageNote" Margin="0,10,0,0" FontSize="12" Foreground="#E07A6A" TextWrapping="Wrap" TextAlignment="Center" Visibility="Collapsed"/>
</StackPanel>
"@

$HostSettings = if ($env:APPDATA) { Join-Path $env:APPDATA "iStock\host-$Name.json" } else { $null }
$script:hostProc = $null
$script:hostWait = @{}
$script:hostSeq = 0
$script:hostView = $null
$script:hostRaw = ''
$script:hostStarted = [DateTime]::MinValue
# 開了卻沒說過半句就結束，連著幾次。
$script:hostFails = 0
$script:side = $null
$script:drawn = ''
$script:page = $null
$script:pageAsk = $null
$script:fields = @()
$script:pressing = $false
$script:serviceSeen = ''

# 連接過主機沒：讀那個設定檔有沒有 host（不讀內容，鑰匙是加密過的）。
function Test-HostSaved {
  if ($Check -or $Preview -or -not $HostSettings -or -not (Test-Path -LiteralPath $HostSettings)) { return $false }
  try { return $null -ne (Get-Field ([IO.File]::ReadAllText($HostSettings) | ConvertFrom-Json) 'host') } catch { return $false }
}
$script:paired = Test-HostSaved
$script:lastAct = $null
$script:powerAct = $null
$script:pressed = $null

# ── 和 istock-host.cmd 說話 ──
# 面板要結束時不再開：還在做完手上那件的那一個還沒走，兩個一起會互相蓋掉。
function Start-HostLink {
  if ($script:hostProc) { return $true }
  if ($script:exiting) { return $false }
  $cmd = Join-Path $Here 'istock-host.cmd'
  $script:hostStarted = [DateTime]::UtcNow
  if (-not (Test-Path -LiteralPath $cmd)) { $script:hostFails++; return $false }
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
  $psi.Arguments = "/d /c `"`"$cmd`" --service $Name`""
  $psi.WorkingDirectory = $Here
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.StandardOutputEncoding = [System.Text.UTF8Encoding]::new($false)
  try { $proc = [System.Diagnostics.Process]::Start($psi) } catch { $script:hostFails++; return $false }
  $script:hostProc = @{ Proc = $proc; In = $proc.StandardInput.BaseStream; Out = $proc.StandardOutput; Read = $proc.StandardOutput.ReadLineAsync() }
  $hostTimer.Start()
  return $true
}
# 送一個動作；回答好了叫 OnDone（回答、Tag）。Windows PowerShell 的標準輸入不是 UTF-8，自己轉。
function Send-Host([string]$Cmd, [hashtable]$CmdArgs, [scriptblock]$OnDone, $Tag = $null) {
  if (-not (Start-HostLink)) { & $OnDone (New-Failure '連主機的小程式開不起來：先按「更新」拿到新版。') $Tag; return }
  $script:hostSeq++
  $id = $script:hostSeq
  $script:hostWait[$id] = @{ Done = $OnDone; Tag = $Tag }
  $line = [System.Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject @{ id = $id; cmd = $Cmd; args = $CmdArgs } -Compress -Depth 6) + "`n")
  try { $script:hostProc.In.Write($line, 0, $line.Length); $script:hostProc.In.Flush() } catch { Stop-HostLink }
}
# 它自己結束了（或寫不進去）：還在等的都回沒做成，畫面上可以再試。
function Stop-HostLink {
  $link = $script:hostProc
  if (-not $link) { return }
  $script:hostProc = $null
  $hostTimer.Stop()
  try { $link.In.Close() } catch { }
  if (-not $script:hostView) { $script:hostFails++ }
  $waiting = @($script:hostWait.Values)
  $script:hostWait = @{}
  $script:hostView = $null
  $script:hostRaw = ''
  foreach ($one in $waiting) { & $one.Done (New-Failure '連主機的小程式停了；再試一次。') $one.Tag }
  if (-not $script:exiting) { Update-Panel }
}
function Read-HostLink {
  $link = $script:hostProc
  if (-not $link) { return }
  while ($script:hostProc -and $link.Read.IsCompleted) {
    $line = $null
    try { $line = $link.Read.Result } catch { }
    if ($null -eq $line) { Stop-HostLink; return }
    $link.Read = $link.Out.ReadLineAsync()
    if (-not $line.StartsWith('{')) { continue }
    try { $said = $line | ConvertFrom-Json } catch { continue }
    $id = Get-Field $said 'id'
    if ($null -ne $id) {
      $one = $script:hostWait[[int]$id]
      if ($one) { $script:hostWait.Remove([int]$id); & $one.Done $said $one.Tag }
      continue
    }
    switch ("$(Get-Field $said 'event')") {
      'view' { Set-HostView (Get-Field $said 'view') $line }
      # 要好幾分鐘的事：先回主畫面看步驟。
      'page' { $script:pressing = $false; Set-Side (Get-Field $said 'side'); $script:page = $null; Close-Page }
    }
  }
}
function Set-HostView($View, [string]$Raw) {
  $script:hostView = $View
  $script:hostFails = 0
  $script:hostRaw = $Raw
  $script:paired = [bool](Get-Field $View 'paired')
  if ($script:paired -and -not $script:side) { $script:side = "$(Get-Field $View 'first')" }
  if (-not $script:paired) { $script:side = $null }
  Update-Panel
  # 「更多」這類頁開著、沒有在填字時跟著更新。
  if ($script:page -and (Get-Field $script:page 'live') -and $script:pageAsk -and -not $script:pressing -and $ui.PageView.Visibility -eq 'Visible') {
    Send-Host 'press' @{ act = 'open'; args = $script:pageAsk } { param($a) $fresh = Get-Field (Get-Field $a 'result') 'page'; if ($fresh -and -not $script:pressing -and $ui.PageView.Visibility -eq 'Visible' -and (Get-Field $fresh 'title') -eq $ui.PageTitle.Text) { Show-Page $fresh -Keep } }
  }
}
$hostTimer = New-Object System.Windows.Threading.DispatcherTimer
$hostTimer.Interval = [TimeSpan]::FromMilliseconds(100)
$hostTimer.Add_Tick({ Read-HostLink })

# ── 按了一個鈕 ──
function Invoke-Act([string]$Act, $ActArgs, [string]$Group = '') {
  if ($script:pressing -or -not $Act) { return }
  if ($Act -eq 'local:update') { Invoke-Step 'istock-update.cmd' '更新'; return }
  if ($Act -eq 'local:folder') { try { Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe') -ArgumentList "`"$(Get-Field $ActArgs 'path')`"" } catch { }; return }
  $send = @{}
  if ($ActArgs -is [hashtable]) { foreach ($k in $ActArgs.Keys) { $send[$k] = $ActArgs[$k] } }
  elseif ($ActArgs) { foreach ($p in $ActArgs.PSObject.Properties) { $send[$p.Name] = $p.Value } }
  $script:lastAct = @{ Act = $Act; Args = $send }
  $inputs = @{}
  $checks = @{}
  foreach ($f in $script:fields) {
    if ($f.Kind -eq 'check') { $checks[$f.Id] = [bool]$f.Control.IsChecked }
    elseif ($f.Group -eq $Group) { $inputs[$f.Id] = if ($f.Kind -eq 'secret') { $f.Control.Password } else { $f.Control.Text } }
  }
  if ($ui.PageView.Visibility -eq 'Visible') { $send = $send + @{ inputs = $inputs; checks = $checks }; Set-PageNote '處理中…' '#C9A24A' }
  $script:pressing = $true
  # 記住是在哪一頁按的：好幾分鐘後才回答的，不能關掉後來打開、正在填的那一頁。
  $script:pressed = @{ Page = $script:page; View = Get-ShownView }
  Send-Host 'press' @{ act = $Act; args = $send } { param($a, $tag) Complete-Act $a $tag } $script:pressed
}
function Complete-Act($Answer, $Pressed) {
  if ([object]::ReferenceEquals($script:pressed, $Pressed)) { $script:pressing = $false; Set-PageNote '' }
  $shown = Get-ShownView
  $moved = $shown -ne 'MainView' -and -not ($shown -eq $Pressed.View -and [object]::ReferenceEquals($script:page, $Pressed.Page))
  if (-not (Get-Field $Answer 'ok')) { $text = "$(Get-Field $Answer 'error')"; if ($shown -eq 'PageView' -and -not $moved) { Set-PageNote $text } else { [void][System.Windows.MessageBox]::Show($text, 'iStock') }; return }
  $r = Get-Field $Answer 'result'
  $note = "$(Get-Field $r 'note')"
  # 這中間換到別的頁了：主畫面的分頁上會有結果，這裡不動。
  if ($moved -and -not (Get-Field $r 'page')) { return }
  if (Get-Field $r 'side') { Set-Side (Get-Field $r 'side') }
  if (Get-Field $r 'devices') { Show-Devices; Set-DevicesNote $note; return }
  if (Get-Field $r 'clear') { foreach ($f in $script:fields) { if ($f.Kind -eq 'secret') { $f.Control.Clear() } } }
  if ($r -and $r.PSObject.Properties['page']) {
    $page = Get-Field $r 'page'
    if ($page) { Show-Page $page } elseif ($ui.PageView.Visibility -eq 'Visible') { Close-Page }
  } elseif ($note) { if ($ui.PageView.Visibility -eq 'Visible') { Set-PageNote $note } else { [void][System.Windows.MessageBox]::Show($note, 'iStock') } }
}

# ── 畫 ──
function New-Words([string]$Text, [double]$Size, [string]$Color, [string]$Align = 'Left') {
  $t = [System.Windows.Controls.TextBlock]::new()
  $t.Text = $Text
  $t.FontSize = $Size
  $t.Foreground = New-Brush $Color
  $t.TextWrapping = 'Wrap'
  $t.TextAlignment = $Align
  return $t
}
function New-Space([double]$Left, [double]$Top, [double]$Right, [double]$Bottom) { return [System.Windows.Thickness]::new($Left, $Top, $Right, $Bottom) }
function New-ActButton($Button, [string]$Style) {
  $b = [System.Windows.Controls.Button]::new()
  $b.Style = $window.FindResource($Style)
  $b.Content = "$(Get-Field $Button 'text')"
  $b.Tag = @{ Act = "$(Get-Field $Button 'act')"; Args = (Get-Field $Button 'args'); Group = "$(Get-Field $Button 'group')" }
  $b.Add_Click({ param($sender, $e) Invoke-Act $sender.Tag.Act $sender.Tag.Args $sender.Tag.Group })
  return $b
}
$Tones = @{ gold = @('#1C160A', '#5C4A1F'); red = @('#1D0E0E', '#5A2626') }
function New-Box([string]$Tone) {
  $box = [System.Windows.Controls.Border]::new()
  $box.CornerRadius = [System.Windows.CornerRadius]::new(14)
  $box.BorderThickness = New-Space 1 1 1 1
  $box.Padding = New-Space 14 12 14 12
  $box.Margin = New-Space 0 0 0 10
  $colors = if ($Tones.ContainsKey($Tone)) { $Tones[$Tone] } else { @('#121212', '#262626') }
  $box.Background = New-Brush $colors[0]
  $box.BorderBrush = New-Brush $colors[1]
  return $box
}
# 左邊的字、右邊一顆小鈕。
function New-Line($Left, $Button) {
  $grid = [System.Windows.Controls.Grid]::new()
  [void]$grid.ColumnDefinitions.Add([System.Windows.Controls.ColumnDefinition]::new())
  $auto = [System.Windows.Controls.ColumnDefinition]::new()
  $auto.Width = [System.Windows.GridLength]::Auto
  [void]$grid.ColumnDefinitions.Add($auto)
  [void]$grid.Children.Add($Left)
  if ($Button) {
    $pill = New-ActButton $Button 'SmallPill'
    $pill.Margin = New-Space 10 0 0 0
    $pill.VerticalAlignment = 'Center'
    [System.Windows.Controls.Grid]::SetColumn($pill, 1)
    [void]$grid.Children.Add($pill)
  }
  return $grid
}
function New-TitleAndText($Block) {
  $texts = [System.Windows.Controls.StackPanel]::new()
  $texts.VerticalAlignment = 'Center'
  $title = New-Words "$(Get-Field $Block 'title')" 14 '#EDEDED'
  $title.FontWeight = [System.Windows.FontWeights]::SemiBold
  [void]$texts.Children.Add($title)
  if (Get-Field $Block 'text') {
    $sub = New-Words "$(Get-Field $Block 'text')" 12 '#A8A8A8'
    $sub.Margin = New-Space 0 3 0 0
    $sub.LineHeight = 19
    [void]$texts.Children.Add($sub)
  }
  return $texts
}
function New-Field($Block) {
  $all = [System.Windows.Controls.StackPanel]::new()
  $all.Margin = New-Space 0 0 0 10
  $label = New-Words "$(Get-Field $Block 'label')" 12 '#8A8A8A'
  $label.Margin = New-Space 2 0 0 5
  [void]$all.Children.Add($label)
  $hidden = [bool](Get-Field $Block 'secret')
  $box = if ($hidden) { [System.Windows.Controls.PasswordBox]::new() } else { [System.Windows.Controls.TextBox]::new() }
  $box.Style = $window.FindResource($(if ($hidden) { 'FieldSecret' } else { 'FieldText' }))
  $box.Height = 34
  $box.FontSize = 13
  $box.Padding = New-Space 8 0 8 0
  $box.VerticalContentAlignment = 'Center'
  $box.Background = New-Brush '#101010'
  $box.Foreground = New-Brush '#EDEDED'
  $box.BorderBrush = New-Brush '#3A3A3A'
  $box.CaretBrush = New-Brush '#F2C15A'
  if (-not $hidden) { $box.Text = "$(Get-Field $Block 'value')"; $box.MaxLength = 300 }
  if (Get-Field $Block 'hint') { $box.ToolTip = "例如 $(Get-Field $Block 'hint')" }
  if (Get-Field $Block 'disabled') { $box.IsEnabled = $false; $all.Opacity = 0.4 }
  [System.Windows.Automation.AutomationProperties]::SetName($box, "$(Get-Field $Block 'label')")
  $script:fields += @{ Kind = $(if ($hidden) { 'secret' } else { 'input' }); Id = "$(Get-Field $Block 'id')"; Group = "$(Get-Field $Block 'group')"; Control = $box }
  if (Get-Field $Block 'folder') {
    $line = New-Line $box $null
    $pick = [System.Windows.Controls.Button]::new()
    $pick.Style = $window.FindResource('SmallPill')
    $pick.Content = '選…'
    $pick.Margin = New-Space 8 0 0 0
    $pick.VerticalAlignment = 'Center'
    $pick.Tag = $box
    $pick.Add_Click({
      param($sender, $e)
      $dialog = [System.Windows.Forms.FolderBrowserDialog]::new()
      $dialog.SelectedPath = $sender.Tag.Text
      if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $sender.Tag.Text = $dialog.SelectedPath }
      $dialog.Dispose()
    })
    [System.Windows.Controls.Grid]::SetColumn($pick, 1)
    [void]$line.Children.Add($pick)
    [void]$all.Children.Add($line)
  } else { [void]$all.Children.Add($box) }
  return $all
}
function New-CodeLine($Block) {
  $all = [System.Windows.Controls.StackPanel]::new()
  if (Get-Field $Block 'label') { $label = New-Words "$(Get-Field $Block 'label')" 12.5 '#A8A8A8'; $label.Margin = New-Space 2 0 0 6; [void]$all.Children.Add($label) }
  $box = New-Box ''
  # 要抄下來核對的（復原碼）：大字、一行兩組；複製的是沒有換行的那一份。
  $big = [bool](Get-Field $Block 'big')
  $code = New-Words "$(Get-Field $Block 'text')" $(if ($big) { 17 } else { 13 }) '#FFC94D'
  if ($big) { $code.LineHeight = 29 }
  $code.FontFamily = [System.Windows.Media.FontFamily]::new('Consolas')
  $code.VerticalAlignment = 'Center'
  $line = New-Line $code $null
  $copy = [System.Windows.Controls.Button]::new()
  $copy.Style = $window.FindResource('SmallPill')
  $copy.Content = '複製'
  $copy.Tag = @{ Text = $(if ($big) { "$(Get-Field $Block 'copy')" } else { $code.Text }); Secret = $big }
  $copy.Add_Click({
      param($sender, $e)
      try {
        $data = [System.Windows.DataObject]::new()
        $data.SetText($sender.Tag.Text)
        # 復原碼不進 Windows 的剪貼簿記錄，也不同步到別台。
        if ($sender.Tag.Secret) { foreach ($name in @('ExcludeClipboardContentFromMonitorProcessing', 'CanIncludeInClipboardHistory', 'CanUploadToCloudClipboard')) { $data.SetData($name, [System.IO.MemoryStream]::new([byte[]](0, 0, 0, 0))) } }
        [System.Windows.Clipboard]::SetDataObject($data, $true)
        $sender.Content = '已複製'
      } catch { $sender.Content = '複製不了' }
    })
  [System.Windows.Controls.Grid]::SetColumn($copy, 1)
  [void]$line.Children.Add($copy)
  $box.Child = $line
  [void]$all.Children.Add($box)
  return $all
}
function New-Table($Block) {
  $grid = [System.Windows.Controls.Grid]::new()
  $grid.Margin = New-Space 0 0 0 6
  for ($i = 0; $i -lt 3; $i++) { [void]$grid.ColumnDefinitions.Add([System.Windows.Controls.ColumnDefinition]::new()) }
  $rows = @([pscustomobject]@{ label = ''; cells = @(@(Get-Field $Block 'head')[1..2]); differs = $false; head = $true }) + @(Get-Field $Block 'rows')
  for ($r = 0; $r -lt $rows.Count; $r++) {
    $line = [System.Windows.Controls.RowDefinition]::new()
    $line.Height = [System.Windows.GridLength]::Auto
    [void]$grid.RowDefinitions.Add($line)
    $texts = @("$(Get-Field $rows[$r] 'label')") + @(Get-Field $rows[$r] 'cells')
    $color = if (Get-Field $rows[$r] 'differs') { '#FFC94D' } else { '#D8D8D8' }
    for ($c = 0; $c -lt 3; $c++) {
      $cell = New-Words "$($texts[$c])" 13 $(if ($c -eq 0) { '#9A9A9A' } else { $color }) $(if ($c -eq 0) { 'Left' } else { 'Center' })
      $cell.Margin = New-Space 2 6 2 6
      if (Get-Field $rows[$r] 'head') { $cell.FontWeight = [System.Windows.FontWeights]::Bold }
      [System.Windows.Controls.Grid]::SetRow($cell, $r)
      [System.Windows.Controls.Grid]::SetColumn($cell, $c)
      [void]$grid.Children.Add($cell)
    }
  }
  return $grid
}
function New-Check($Block) {
  $box = [System.Windows.Controls.CheckBox]::new()
  $box.Style = $window.FindResource('CheckLine')
  $box.Margin = New-Space 2 2 0 12
  $box.IsChecked = [bool](Get-Field $Block 'on')
  $texts = [System.Windows.Controls.StackPanel]::new()
  $texts.MaxWidth = 262
  $texts.Margin = New-Space 10 0 0 0
  [void]$texts.Children.Add((New-Words "$(Get-Field $Block 'text')" 13 '#D8D8D8'))
  if (Get-Field $Block 'small') { [void]$texts.Children.Add((New-Words "$(Get-Field $Block 'small')" 11.5 '#9A9A9A')) }
  $box.Content = $texts
  $script:fields += @{ Kind = 'check'; Id = "$(Get-Field $Block 'id')"; Group = ''; Control = $box }
  return $box
}
function New-Steps($Block) {
  $all = [System.Windows.Controls.StackPanel]::new()
  $all.HorizontalAlignment = 'Center'
  $all.Margin = New-Space 0 0 0 14
  foreach ($s in @(Get-Field $Block 'items')) {
    $mark, $color = switch ("$(Get-Field $s 'state')") { 'ok' { '✓', '#1FD17A' } 'now' { '●', '#FFC94D' } default { '○', '#7F7F7F' } }
    $line = [System.Windows.Controls.StackPanel]::new()
    $line.Orientation = 'Horizontal'
    $line.Margin = New-Space 0 3 0 3
    $icon = New-Words $mark 13 $color 'Center'
    $icon.Width = 22
    [void]$line.Children.Add($icon)
    [void]$line.Children.Add((New-Words "$(Get-Field $s 'text')" 13 $(if ($mark -eq '✓') { '#C8C8C8' } else { $color })))
    [void]$all.Children.Add($line)
  }
  return $all
}
function Add-Blocks($Panel, $Blocks) {
  foreach ($block in @($Blocks | Where-Object { $null -ne $_ })) {
    $item = switch ("$(Get-Field $block 'kind')") {
      'text' { $t = New-Words "$(Get-Field $block 'text')" 13 '#C4C4C4'; $t.LineHeight = 22; $t.Margin = New-Space 2 0 2 10; $t }
      'small' { $t = New-Words "$(Get-Field $block 'text')" 12 '#9A9A9A' 'Center'; $t.LineHeight = 19; $t.Margin = New-Space 2 2 2 10; $t }
      'note' { New-Words "$(Get-Field $block 'text')" 12.5 $(if (Get-Field $block 'bad') { '#E07A6A' } else { '#1FD17A' }) 'Center' | ForEach-Object { $_.Margin = New-Space 2 2 2 10; $_ } }
      'sec' { $t = New-Words "$(Get-Field $block 'text')" 13 '#D8D8D8'; $t.Margin = New-Space 2 6 0 8; $t }
      'card' { $box = New-Box "$(Get-Field $block 'tone')"; $box.Child = New-Line (New-TitleAndText $block) (Get-Field $block 'button'); $box }
      'row' { $box = New-Box ''; $box.Child = New-Line (New-TitleAndText $block) (Get-Field $block 'button'); $box }
      'code' { New-CodeLine $block }
      'input' { New-Field $block }
      'table' { New-Table $block }
      'check' { New-Check $block }
      'steps' { New-Steps $block }
      'go' {
        $b = New-ActButton $block 'AccentButton'
        $b.Margin = New-Space 0 4 0 10
        if (Get-Field $block 'disabled') { $b.IsEnabled = $false }
        # 沒勾之前不能按。
        $needs = "$(Get-Field $block 'needs')"
        $check = @($script:fields | Where-Object { $needs -and $_.Id -eq $needs })
        if ($check.Count) {
          $b.IsEnabled = [bool]$check[0].Control.IsChecked
          $check[0].Control.Tag = $b
          $check[0].Control.Add_Click({ param($sender, $e) $sender.Tag.IsEnabled = [bool]$sender.IsChecked })
        }
        $b
      }
      'alt' { $b = New-ActButton $block 'AltButton'; $b.Margin = New-Space 0 0 0 10; $b }
    }
    if ($item) { [void]$Panel.Children.Add($item) }
  }
}
function Set-PageNote([string]$Text, [string]$Color = '#E07A6A') {
  $ui.PageNote.Text = $Text
  $ui.PageNote.Foreground = New-Brush $Color
  $ui.PageNote.Visibility = if ($Text) { 'Visible' } else { 'Collapsed' }
}
function Show-Page($Page, [switch]$Keep) {
  $script:page = $Page
  if (-not $Keep) { $script:pageAsk = if ($script:lastAct -and $script:lastAct.Act -eq 'open') { $script:lastAct.Args } else { @{ page = 'more'; side = Get-Side } } }
  $script:fields = @()
  $ui.PageBody.Children.Clear()
  $ui.PageTitle.Text = "$(Get-Field $Page 'title')"
  Set-PageNote ''
  Add-Blocks $ui.PageBody (Get-Field $Page 'blocks')
  Show-View 'PageView'
}
function Close-Page {
  $script:page = $null
  # 填過的字（可能是金鑰）不留在記憶體裡的控制項上。
  foreach ($f in $script:fields) { if ($f.Kind -eq 'secret') { $f.Control.Clear() } }
  $script:fields = @()
  $ui.PageBody.Children.Clear()
  if ($ui.DevicesView.Visibility -ne 'Visible') { Show-View 'MainView' }
}
function Show-View([string]$Name) { foreach ($n in @('MainView', 'DevicesView', 'PageView')) { $ui[$n].Visibility = if ($n -eq $Name) { 'Visible' } else { 'Collapsed' } } }
function Get-ShownView { foreach ($n in @('DevicesView', 'PageView')) { if ($ui[$n].Visibility -eq 'Visible') { return $n } }; return 'MainView' }
function Get-Side { if ($script:side) { return $script:side } else { return 'host' } }
function Set-Side($Side) { if ($Side -and $script:paired -and $script:side -ne "$Side") { $script:side = "$Side"; Update-Panel } }

# 分頁鈕：圓點、名字、一兩個字的狀態（色弱也分得出來）。
function Set-Tab($Button, [string]$Label, $Tab, [bool]$Selected) {
  $line = [System.Windows.Controls.StackPanel]::new()
  $line.Orientation = 'Horizontal'
  $dot = [System.Windows.Shapes.Ellipse]::new()
  $dot.Width = 8
  $dot.Height = 8
  $dot.VerticalAlignment = 'Center'
  $dot.Margin = New-Space 0 0 7 0
  $dot.Fill = New-Brush $(switch ("$(Get-Field $Tab 'dot')") { 'green' { '#1FD17A' } 'gold' { '#F2B33D' } 'red' { '#E05A5A' } default { '#5A5A5A' } })
  [void]$line.Children.Add($dot)
  [void]$line.Children.Add((New-Words $Label 13 $(if ($Selected) { '#FFFFFF' } else { '#9B9B9B' })))
  $tag = "$(Get-Field $Tab 'tag')"
  if ($tag) { $t = New-Words $tag 11 '#8A8A8A'; $t.VerticalAlignment = 'Center'; $t.Margin = New-Space 6 1 0 0; [void]$line.Children.Add($t) }
  $Button.Content = $line
  $Button.Background = New-Brush $(if ($Selected) { '#242424' } else { '#00FFFFFF' })
}
# 連接過主機時的主畫面。樣子沒變就不重畫，免得按到一半的鈕不見。
function Update-HostMain {
  # 服務剛被別的地方開或關：馬上再看一次，不等 10 秒。
  $service = if ($Preview -or $Scene) { $null } else { Get-Service -Name $Name -ErrorAction SilentlyContinue }
  $status = if ($service) { "$($service.Status)" } else { '' }
  if ($script:serviceSeen -and $status -ne $script:serviceSeen -and $script:hostProc) { Send-Host 'look' @{} { param($a) } }
  $script:serviceSeen = $status
  if (-not $script:hostProc -and -not $Scene -and ([DateTime]::UtcNow - $script:hostStarted).TotalSeconds -gt 15) { [void](Start-HostLink) }
  $side = Get-Side
  $view = $script:hostView
  $tab = if ($view) { Get-Field (Get-Field $view 'tabs') $side } else { $null }
  $script:serverRunning = [bool](Get-Field (Get-Field $view 'canPair') $side)
  $script:serviceMissing = $false
  $failed = -not $view -and $script:hostFails -ge 1
  $key = "$side|$failed|$($script:hostRaw)"
  if ($script:drawn -eq $key -and $script:drawn) { return }
  $script:drawn = $key
  $ui.Tabs.Visibility = 'Visible'
  Set-Tab $ui.TabHost '主機' (Get-Field (Get-Field $view 'tabs') 'host') ($side -eq 'host')
  Set-Tab $ui.TabPc '這台電腦' (Get-Field (Get-Field $view 'tabs') 'pc') ($side -eq 'pc')
  $ui.Extra.Children.Clear()
  if (-not $tab) {
    Set-Look $(if ($failed) { 'Missing' } else { 'Off' })
    $ui.StatusText.Text = if ($failed) { '連主機的部分開不起來' } else { '正在準備' }
    $ui.HintText.Text = if ($failed) { "會自己再試。一直這樣的話，按「更新」拿到新版。`n主機確定沒有在跑，才點兩下 installer\istock-start.cmd 開這台電腦的。" } else { '' }
    $script:power = 'none'
    $script:powerAct = $null
    $ui.PowerButton.IsEnabled = $false
    $ui.UpdateButton.IsEnabled = $failed
    return
  }
  Set-Look "$(Get-Field $tab 'look')"
  $script:trayKey = "$(Get-Field (Get-Field $view 'tray') 'key')"
  $ui.StatusText.Text = "$(Get-Field $tab 'big')"
  $ui.HintText.Text = "$(Get-Field $tab 'hint')"
  $ui.VersionText.Text = "$(Get-Field $tab 'version')"
  $power = Get-Field $tab 'power'
  $script:powerAct = Get-Field $power 'act'
  $script:power = if ($script:powerAct) { 'act' } else { 'none' }
  $ui.PowerButton.IsEnabled = [bool]$script:powerAct
  $ui.PowerButton.ToolTip = Get-Field $power 'tip'
  $ui.UpdateButton.IsEnabled = [bool](Get-Field $tab 'update')
  Add-Blocks $ui.Extra (Get-Field $tab 'blocks')
}
function Show-Side([string]$Side) { if ($script:side -ne $Side) { $script:side = $Side; Update-Panel } }

# 「更多」：沒連接過主機的人這時候才開那個小程式。
function Show-More {
  if (-not $script:hostProc -and -not $Scene) { Show-Page ([pscustomobject]@{ title = '更多'; blocks = @([pscustomobject]@{ kind = 'small'; text = '正在準備…' }) }) }
  Invoke-Act 'open' @{ page = 'more'; side = Get-Side }
}
# 裝置頁的兩個呼叫改問主機那一邊的小程式；形狀和 istock-devices.cmd 一樣。
function Start-HostDevicesCall([string]$Kind, [scriptblock]$OnDone) {
  $script:devCall = @{ Kind = $Kind; Host = $true; OnDone = $OnDone }
  Send-Host $(if ($Kind -eq 'pair') { 'pair' } else { 'devices' }) @{} {
    param($a)
    $c = $script:devCall
    $script:devCall = $null
    if ($c.Kind -eq 'devices' -and (Get-Field $a 'ok')) {
      $a = [pscustomobject]@{ ok = $true; result = Get-Field (Get-Field $a 'result') (Get-Side) }
      $ui.DevicesHeader.Text = if (Get-Field $a.result 'fresh') { '配對過的裝置' } elseif (Get-Field $a.result 'known') { '上次看到的裝置（那一台現在關著或連不到）' } else { '還沒看過這一台的清單，開著時再來看' }
    }
    & $c.OnDone $a
    Update-DevicesAvailability
    if (-not $script:devCall -and $script:queued) { $next = $script:queued; $script:queued = $null; & $next }
  }
}
# -Scene 時的假回應。
function Get-SceneAnswer([string]$Kind) {
  $answer = Get-Field (Get-Field $sceneData 'answers') $Kind
  if ($Kind -eq 'devices') { $ui.DevicesHeader.Text = "$(Get-Field $answer 'header')" }
  return [pscustomobject]@{ ok = $true; result = $answer }
}
# 要不要真的關：還在換，或這台電腦正在用時先說清楚。
function Confirm-Leave {
  $why = Get-Field $script:hostView 'leaving'
  if (-not $why) { return $true }
  return [System.Windows.MessageBox]::Show("$why", 'iStock', 'YesNo', 'Warning') -eq 'Yes'
}
