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
#    %ProgramData%\iStock 與底下的 tools、service（放 WinSW 與服務的設定）只有 SYSTEM、Administrators 寫得進去
#    （ProgramData 預設讓一般帳號建檔，別人放進去的 DLL 會被服務載入）；已經存在、擁有者不是這兩個的資料夾就停下。
# 4. 伺服器帶 --operator-sid：執行這支腳本的帳號讀得到管理通道的通行碼，可以用 istock-admin 管它。
# 5. 接永豐（-ServerArgs 有 --source sinopac）時加 --service-log-dir；有 --record 時建好 repo 的錄行情資料夾、只給服務帳號。
# 6. 建一個用 SYSTEM 每分鐘跑的排程（工作排程器的 \iStock\<名稱>-tailscale）：跑 Program Files 裡的 tailscale.exe serve status --json，
#    結果寫進 %ProgramData%\iStock\service\<名稱>\tailscale 的 serve-status.json（失敗時錯誤輸出寫 serve-status.err），
#    伺服器帶 --serve-status-dir 讀它做 Funnel 的檢查。
#    原因：系統匣的 Tailscale 開著時，tailscaled 只回答 SYSTEM 與那個使用者，服務帳號會收到「Tailscale already in use」。
#    排程只跑 cmd.exe 與 tailscale.exe 這兩個系統管理員才改得動的程式，不跑 repo 裡的程式。
#    寫的地方只有 SYSTEM、Administrators 寫得進去，服務帳號只能讀（骨架回顧 S5）：SYSTEM 不寫進服務帳號改得動的資料夾。
#    之前裝的（寫在伺服器的資料夾）跑 -Update 就搬過來；資料夾裡舊的兩個檔留著不刪，伺服器帶了 --serve-status-dir 就不讀。
# 7. 服務帳號加進 Performance Monitor Users（S-1-5-32-558）：量測的取樣（--measure）讀程序的私人工作集要讀效能計數器，
#    Windows 只開給互動登入的使用者、這個群組與系統管理員，服務帳號不加的話每次取樣都失敗。只多給「讀效能數字」的權限。
# 8. 伺服器的管理者（第 4 點的帳號）可以啟動、停止、查詢這個服務（不能改服務的設定與權限，也碰不到別的服務）：
#    一鍵更新（tools/update-server.mjs）重開服務時不用跳系統管理員的確認視窗，從別的裝置遠端操作電腦時也能更新。
#    這個帳號本來就改得動服務跑的程式（見下面的限制）；多給的只有啟動、停止這一個服務。
# 9. 服務跑的 Node 是 tools/toolchain.json 固定的那一版（骨架回顧改善 6，S8）：用 PATH 上任何一個 Node（18 以上）跑 tools/toolchain.mjs，
#    裝在執行這支腳本的帳號的 %USERPROFILE%\.cache\istock\toolchain\（已經裝好就沿用，沒有就下載、核對雜湊），
#    再用它跑一次伺服器的版本檢查（apps/server/src/node-version.ts），過了才寫進服務設定。不用 PATH 上第一個 node：
#    那常是另外裝的別的版本，CI 與測試都沒驗過（PR #119 那次當掉就是這樣）。
#    已經裝好的服務只補第 6～10 點與服務的停止時限（30 秒）：加 -Update（舊的 -ServeTask 一樣），之後重開服務。
#    -Update 的第 8 點給服務設定裡 --operator-sid 那個帳號（沒有就不給）；-OperatorSid 可以指定別的帳號。
#    -Update 不改服務的啟動方式（手動或自動維持原樣）。
# 10. 省記憶體的 node 參數（$NodeFlags，放在 main.ts 前面；記憶體那一串，docs/tasks/results/server-memory.md）：新生代的上限
#    （--max-semi-space-size）只能在啟動 node 時給。已經裝好的服務跑 -Update 補上，之後重開服務；istock-admin status 的
#    「省記憶體的設定」看得到有沒有生效。值要和 apps/server/src/memory-settings.ts 的 NODE_FLAGS 一樣（測試比對）。
#    轉好的程式存起來重用：node 參數加 --require compile-cache-preload.cjs（和 main.ts 同一個資料夾），在 main.ts 之前檢查
#    --compile-cache-dir 給的資料夾、能用才開（apps/server/src/compile-cache-rules.cjs）。那個資料夾是服務資料夾底下的 cache：
#    只有服務帳號、SYSTEM、Administrators 寫得進去（這支腳本每次都重設）。不放伺服器資料夾：-DataDir 可能是共用的磁碟或還原的備份，
#    權限不一定是這支腳本設的（獨立查核第五輪）。不用環境變數 NODE_COMPILE_CACHE：那會在任何檢查之前就生效；
#    服務設定、服務的登錄或系統的環境變數裡有它，伺服器就不啟動：-Update 拿掉服務設定裡的，另外兩處停下說怎麼拿掉。
#    -Update 用 XML 讀 arguments，照 Windows 的寫法切參數：main.ts 前面給 node 的換掉（舊的新生代上限、舊的預載不管怎麼寫都拿掉），
#    main.ts 後面的舊 --compile-cache-dir 拿掉、加上新的（有 -- 就加在它前面），其他的照原樣；改完再讀一次，不對就整份不寫回、
#    停下說原因。存的資料夾上面每一層每次都重新鎖（清單以外的帳號拿掉、是連結就停下）；存的資料夾已經有、但有別的帳號的權限
#    就停下，請使用者看過之後自己刪（不自動搬、不自動刪）。服務設定先寫到暫存檔再換上
#    （舊的留備份，出錯放回）；寫好之後才收回舊 node 資料夾的權限（獨立查核）。
#    -ServerArgs 不收 --data-dir、--compile-cache-dir、--：只由這支腳本決定（權限照它設；伺服器取最後一個，兩邊會對不上）。
#
# 不做：不設開機自動啟動（加 -AutoStart 才設）、不改防火牆、不存任何帳密。移除時不刪資料夾（裡面有保管處），要刪自己刪。
#
# ⚠ 開發用的限制：服務直接跑 repo 裡的程式與使用者帳號底下的 node（第 9 點），這兩個資料夾使用者自己的帳號改得動，
#   所以能用使用者的帳號改程式的人，就能用服務帳號執行程式、讀到保管處。正式的安裝檔把程式複製到只有系統管理員能改的地方（backlog）。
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
  [Alias('ServeTask')][switch]$Update,
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
# Tab 補完路徑會在尾端加反斜線：服務設定裡 "…\" 會把收尾的引號跳脫掉（第 6 段補審 N11）。
if ($DataDir) {
  $DataDir = $DataDir.TrimEnd('\', '/')
  # 磁碟根目錄（D:\）去掉尾端會變成 D:（那個磁碟的「目前資料夾」），而且整個磁碟不該只給服務帳號：不收（補審再審 11）。
  if ($DataDir -eq '' -or $DataDir -match '^[A-Za-z]:$') { throw '-DataDir 不能是磁碟的根目錄：給一個資料夾，例如 D:\istock-data' }
}

# WinSW 2.12.0（https://github.com/winsw/winsw/releases/tag/v2.12.0 的 WinSW-x64.exe；2026-12-01 下載時記下的雜湊）。
$WinswVersion = '2.12.0'
$WinswUrl = "https://github.com/winsw/winsw/releases/download/v$WinswVersion/WinSW-x64.exe"
$WinswSha256 = '05b82d46ad331cc16bdc00de5c6332c1ef818df8ceefcd49c726553209b3a0da'

$System32 = Join-Path $env:SystemRoot 'System32'
$Icacls = Join-Path $System32 'icacls.exe'
$Sc = Join-Path $System32 'sc.exe'
$SYSTEM = '*S-1-5-18'
$ADMINS = '*S-1-5-32-544'
$USERS = '*S-1-5-32-545'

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

# 已經存在的資料夾：擁有者要是 SYSTEM 或 Administrators（不是的話可能是別的帳號先建好、自己留了權限）。
# 放程式的資料夾（-Data 沒加）：別人可能先放了會被載入的檔，檢查後刪掉重建。
# 放資料的資料夾（-Data）：裡面可能有保管處與錄好的行情，不要刪；看過裡面之後連同裡面的檔一起改擁有者（補審再審 5）。
function Assert-Owner([string]$Path, [switch]$Data) {
  if (-not (Test-Path -LiteralPath $Path)) { return }
  $owner = (Get-Acl -LiteralPath $Path).GetOwner([Security.Principal.SecurityIdentifier]).Value
  if ($owner -eq 'S-1-5-18' -or $owner -eq 'S-1-5-32-544') { return }
  $why = "$Path 已經存在，擁有者不是 SYSTEM 或 Administrators（可能是別的帳號先建的）。"
  if ($Data) { throw "${why}裡面可能有資料，不要刪：先看裡面有沒有不認得的檔，確認是你自己建的之後，在系統管理員的 PowerShell 跑 icacls `"$Path`" /setowner *S-1-5-32-544 /T 改擁有者（連同裡面的檔），再跑一次這支腳本" }
  throw "${why}這是放程式的資料夾，別人先放進去的檔可能會被執行：看過裡面、把要留的檔搬走，刪掉這個資料夾再跑一次這支腳本"
}

# 建資料夾、擁有者設成 Administrators、拿掉繼承，再給列出來的權限；清單以外的帳號明確給的權限（允許與拒絕）都拿掉
# （/grant:r 只換有列出的帳號，之前別人加的會留著；記憶體那一串的獨立查核第六輪）。
# 連結（目錄連結點、符號連結）不改：icacls 會改到它指的地方。
function Set-Acl-Only([string]$Path, [string[]]$Grants, [switch]$Data) {
  Assert-Owner $Path -Data:$Data
  if ((Test-Path -LiteralPath $Path) -and ((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "$Path 是連結（目錄連結點或符號連結），不改它的權限：看過它指到哪裡、刪掉這個連結再跑一次這支腳本"
  }
  New-Item -ItemType Directory -Force -Path $Path | Out-Null
  Invoke-Checked $Icacls @($Path, '/setowner', $ADMINS)
  $arguments = @($Path, '/inheritance:r')
  foreach ($g in $Grants) { $arguments += @('/grant:r', $g) }
  Invoke-Checked $Icacls $arguments
  $allowed = @($Grants | ForEach-Object {
      $who = $_.Substring(0, $_.IndexOf(':('))
      if ($who.StartsWith('*')) { $who.Substring(1) } else { (New-Object Security.Principal.NTAccount($who)).Translate([Security.Principal.SecurityIdentifier]).Value }
    })
  $others = @((Get-Acl -LiteralPath $Path).Access | ForEach-Object {
      try { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } catch { $_.IdentityReference.Value }
    } | Where-Object { $allowed -notcontains $_ } | Sort-Object -Unique)
  foreach ($sid in $others) { Invoke-Checked $Icacls @($Path, '/remove', "*$sid") }
}

# 只有 SYSTEM、Administrators 寫得進去，其他帳號只能讀（放 WinSW 與服務設定的地方）。
function Set-Locked([string]$Path) { Set-Acl-Only $Path @("${SYSTEM}:(OI)(CI)F", "${ADMINS}:(OI)(CI)F", "${USERS}:(OI)(CI)RX") }

# 只有服務帳號、SYSTEM、Administrators（拿掉繼承）。
function Set-Private([string]$Path, [string]$Account) { Set-Acl-Only $Path @("${SYSTEM}:(OI)(CI)F", "${ADMINS}:(OI)(CI)F", "${Account}:(OI)(CI)M") -Data }

# 第 10 點（-Update）：服務設定的 arguments 換成這一版的寫法，回傳 @{ Text; Changed; AddedStatus; Failed }。
# - main.ts 前面給 node 的：$NodeFlags 加預載（--require 和 main.ts 同一個資料夾的 compile-cache-preload.cjs，先確定有這個檔；
#   不用執行這支腳本的 repo：服務跑的可能是另一份）。舊的新生代上限、舊的預載（--require、-r、--require= 不管怎麼寫）拿掉，其他的留著。
#   main.ts 認 apps\server\src\main.ts 結尾、前一個不是要帶值的 node 選項（--require 這類）的那一個；有兩個以上（看不出哪個是）就停下。
# - main.ts 開始給伺服器的：舊的 --serve-status-dir、--compile-cache-dir 拿掉，最後加上 $StatusDir（第 6 點；原本不是它的話 AddedStatus）
#   與 $CacheDir（排程寫的地方與伺服器讀的地方一定一樣）。
#   有 --（後面的不是選項）就都加在它前面。其他的照原樣。順序固定：再跑一次不會變。
# 用 XML 讀 arguments；照 Windows 的寫法切參數（在空白、tab、換行切，引號裡的不切）；有跳脫的引號（\"）就當成讀不懂。
# 改完再讀一次（arguments 是新的值、元素一樣多），不對就是失敗（Failed 寫原因，呼叫的人整份不寫回、停下）。
function Update-NodeArgs([string]$Text, [string[]]$NodeFlags, [string]$CacheDir, [string]$StatusDir) {
  $fail = { param($why) @{ Text = $Text; Changed = $false; AddedStatus = $false; Failed = $why } }
  $doc = try { [xml]$Text } catch { $null }
  $argsNodes = @(if ($doc) { $doc.SelectNodes('/service/arguments') })
  if ($argsNodes.Count -ne 1 -or [regex]::Matches($Text, '<arguments>[\s\S]*?</arguments>').Count -ne 1) { return & $fail '服務設定裡的 arguments 讀不懂' }
  # WinSW 有 <argument> 時用它、不用 <arguments>；檔頭宣告別的編碼時這支腳本寫回去（UTF-8）會變形：都當成讀不懂。
  if (@($doc.SelectNodes('//argument')).Count -gt 0) { return & $fail '服務設定用的是 <argument>，讀不懂' }
  if ($Text -match '^\s*<\?xml[^>]*\bencoding\s*=\s*["''](?!utf-8["''])') { return & $fail '服務設定宣告的編碼不是 UTF-8，讀不懂' }
  $old = $argsNodes[0].InnerText
  if ($old.Contains('\"')) { return & $fail '服務設定的參數裡有跳脫的引號（\"），讀不懂' }
  $found = @([regex]::Matches($old, '(?:"[^"]*"|[^\s"])+'))
  $plain = @($found | ForEach-Object { $_.Value.Replace('"', '') })
  $valueOption = '^(--require|-r|--import|--loader|--experimental-loader)$'
  $mains = @(for ($i = 0; $i -lt $plain.Count; $i++) {
      if ($plain[$i] -match '(?i)[\\/]apps[\\/]server[\\/]src[\\/]main\.ts$' -and -not ($i -gt 0 -and $plain[$i - 1] -cmatch $valueOption)) { $i }
    })
  if ($mains.Count -eq 0) { return & $fail '服務設定的參數裡找不到 apps\server\src\main.ts' }
  if ($mains.Count -gt 1) { return & $fail '服務設定的參數裡有不只一個 apps\server\src\main.ts，看不出哪個是伺服器' }
  $mainAt = $mains[0]
  $preload = Join-Path (Split-Path -Parent $plain[$mainAt]) 'compile-cache-preload.cjs'
  if (-not (Test-Path -LiteralPath $preload -PathType Leaf)) { return & $fail "服務跑的程式裡沒有 ${preload}（那份 repo 還沒更新？先 git pull）" }
  $kept = @()
  for ($i = 0; $i -lt $mainAt; $i++) {
    if ($plain[$i] -match '^--max[-_]semi[-_]space[-_]size$') { $i++; continue }
    if ($plain[$i] -match '^--max[-_]semi[-_]space[-_]size=') { continue }
    if ($plain[$i] -cmatch '^(--require|-r)$' -and $i + 1 -lt $mainAt -and $plain[$i + 1] -match '(?i)compile-cache-preload\.cjs$') { $i++; continue }
    if ($plain[$i] -cmatch '^--require=' -and $plain[$i] -match '(?i)compile-cache-preload\.cjs$') { continue }
    $kept += $found[$i].Value
  }
  $tail = @()
  $rest = @()
  $oldStatus = @()
  for ($i = $mainAt; $i -lt $plain.Count; $i++) {
    if ($i -gt $mainAt -and $plain[$i] -ceq '--') { $rest = @($found[$i..($plain.Count - 1)] | ForEach-Object { $_.Value }); break }
    if ($i -gt $mainAt -and $plain[$i] -cmatch '^(--(compile-cache|serve-status)-dir)(=(.*))?$') {
      $flag = $Matches[1]
      if ($Matches[3]) { $value = $Matches[4] }
      else {
        $value = if ($i + 1 -lt $plain.Count) { $plain[$i + 1] } else { '' }
        $i++
      }
      if ($value -eq '' -or $value.StartsWith('-')) { return & $fail "服務設定的參數裡 $flag 沒有值，讀不懂" }
      if ($flag -ceq '--serve-status-dir') { $oldStatus += $value }
      continue
    }
    $tail += $found[$i].Value
  }
  $addedStatus = -not ($oldStatus.Count -eq 1 -and $oldStatus[0] -eq $StatusDir)
  $new = (@($NodeFlags) + @('--require', "`"$preload`"") + $kept + $tail + @('--serve-status-dir', "`"$StatusDir`"", '--compile-cache-dir', "`"$CacheDir`"") + $rest) -join ' '
  if ($new -ceq $old) { return @{ Text = $Text; Changed = $false; AddedStatus = $false; Failed = $null } }
  $escapedArgs = [Security.SecurityElement]::Escape($new)
  $candidate = [regex]::Replace($Text, '<arguments>[\s\S]*?</arguments>', { param($m) "<arguments>$escapedArgs</arguments>" })
  $check = try { [xml]$candidate } catch { $null }
  $checkArgs = @(if ($check) { $check.SelectNodes('/service/arguments') })
  if ($checkArgs.Count -ne 1 -or $checkArgs[0].InnerText -cne $new -or @($check.SelectNodes('//*')).Count -ne @($doc.SelectNodes('//*')).Count) {
    return & $fail '服務設定裡的 arguments 改不好（寫法讀不懂）'
  }
  return @{ Text = $candidate; Changed = $true; AddedStatus = $addedStatus; Failed = $null }
}

# 第 10 點（-Update）：服務設定裡的環境變數 NODE_COMPILE_CACHE（名字不分大小寫）拿掉，回傳 @{ Text; Changed; Failed }。
# 用 XML 找（任何一層的 env：WinSW 也是這樣讀）、一個一個元素拿掉；改完再讀一次（沒有剩下、其他元素一個不少），不對就是失敗。
function Remove-CacheEnv([string]$Text) {
  $fail = { param($why) @{ Text = $Text; Changed = $false; Failed = $why } }
  $isCache = { param($node) $node.GetAttribute('name') -ieq 'NODE_COMPILE_CACHE' }
  $doc = try { [xml]$Text } catch { $null }
  if (-not $doc) { return & $fail '服務設定讀不懂' }
  $bad = @($doc.SelectNodes('//env') | Where-Object { & $isCache $_ })
  if ($bad.Count -eq 0) { return @{ Text = $Text; Changed = $false; Failed = $null } }
  # 用文字改（保留原本的排版），拿掉的數目要和 XML 找到的一樣：註解、CDATA 裡的長得像也不算（不一樣就是讀不懂）。
  $removed = @{ Count = 0 }
  $candidate = [regex]::Replace($Text, '[ \t]*<env\b[^>]*?(?:/>|>\s*</env>)[ \t]*(?:\r?\n)?', {
    param($m)
    $one = try { ([xml]$m.Value.Trim()).DocumentElement } catch { $null }
    if ($one -and (& $isCache $one)) { $removed.Count++; '' } else { $m.Value }
  })
  $check = try { [xml]$candidate } catch { $null }
  if ($removed.Count -ne $bad.Count -or -not $check -or @($check.SelectNodes('//env') | Where-Object { & $isCache $_ }).Count -ne 0 -or
    @($check.SelectNodes('//*')).Count -ne @($doc.SelectNodes('//*')).Count - $bad.Count) {
    return & $fail '服務設定裡的環境變數 NODE_COMPILE_CACHE 拿不掉（寫法讀不懂）'
  }
  return @{ Text = $candidate; Changed = $true; Failed = $null }
}

# 第 10 點：服務的登錄或系統（機器層級）的環境變數有 NODE_COMPILE_CACHE 的話停下：伺服器會不啟動（Node 在任何檢查之前就用它）。
function Assert-NoCacheEnv {
  $why = '伺服器看到 NODE_COMPILE_CACHE 會不啟動（轉好的程式只放在這支腳本鎖好的資料夾）。拿掉之後再跑一次這支腳本'
  if ([Environment]::GetEnvironmentVariable('NODE_COMPILE_CACHE', 'Machine')) { throw "系統的環境變數裡有 NODE_COMPILE_CACHE：$why（設定 → 系統 → 關於 → 進階系統設定 → 環境變數，下面「系統變數」那一格）" }
  $key = "HKLM:\SYSTEM\CurrentControlSet\Services\$Name"
  # 還沒註冊（找不到這個登錄）才當成沒有；其他讀不到的錯照樣停下。
  $item = try { Get-Item -LiteralPath $key -ErrorAction Stop } catch [Management.Automation.ItemNotFoundException] { $null }
  $vars = @(if ($item) { $item.GetValue('Environment', $null) })
  if (@($vars | Where-Object { $_ -match '^(?i)NODE_COMPILE_CACHE=' }).Count) { throw "服務 $Name 的登錄（$key 的 Environment）裡有 NODE_COMPILE_CACHE：$why" }
}

# 第 10 點：存轉好的程式的資料夾。只有服務帳號、SYSTEM、Administrators（拿掉繼承）。
# 已經有的要乾淨才沿用：擁有者是 SYSTEM 或 Administrators、不是連結（Set-Acl-Only 擋）、沒有這三個以外的帳號的權限。
# 上一層從裝的時候就只有 SYSTEM、Administrators 寫得進去，這一層的權限只有系統管理員改得動，所以乾淨的話，裡面的檔只可能是
# 服務帳號（本來就能用服務帳號執行程式）或系統管理員放的。不乾淨就停下、請使用者看過之後自己刪（不自動搬或刪：
# 服務跑著時刪除可能被換成連結而刪到別處；記憶體那一串的獨立查核第七到十輪）。
function Set-CacheDir([string]$Path) {
  if (Test-Path -LiteralPath $Path) {
    $allowed = @('S-1-5-18', 'S-1-5-32-544', (New-Object Security.Principal.NTAccount($Account)).Translate([Security.Principal.SecurityIdentifier]).Value)
    $others = @((Get-Acl -LiteralPath $Path).Access | ForEach-Object {
        try { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } catch { $_.IdentityReference.Value }
      } | Where-Object { $allowed -notcontains $_ })
    if ($others.Count) {
      throw "存轉好的程式的資料夾 $Path 有別的帳號的權限，裡面的檔可能被換過：停服務（Stop-Service ${Name}）、看過裡面之後把這個資料夾刪掉，再跑一次這支腳本"
    }
  }
  Set-Acl-Only $Path @("${SYSTEM}:(OI)(CI)F", "${ADMINS}:(OI)(CI)F", "${Account}:(OI)(CI)M")
}

# 第 10 點（-Update）：只看不改：擁有者是 SYSTEM 或 Administrators、不是連結、這兩個以外沒有別人寫得進去。
function Assert-Locked([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force
  $acl = Get-Acl -LiteralPath $Path
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  $write = [Security.AccessControl.FileSystemRights]'WriteData,AppendData,WriteExtendedAttributes,WriteAttributes,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'
  $writers = @($acl.Access | Where-Object { $_.AccessControlType -eq 'Allow' -and ($_.FileSystemRights -band $write) } | ForEach-Object {
      try { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } catch { $_.IdentityReference.Value }
    } | Where-Object { @('S-1-5-18', 'S-1-5-32-544') -notcontains $_ })
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or @('S-1-5-18', 'S-1-5-32-544') -notcontains $owner -or $writers.Count) {
    throw "$Path 的權限不是安裝時鎖的樣子（別的帳號寫得進去、擁有者不對或是連結）：先 -Uninstall 再重新註冊"
  }
}

# 第 10 點：磁碟上真正的寫法（大小寫、短檔名換成長的）。伺服器要存的資料夾的參數一字不差是真正的位置（compile-cache-rules.cjs）。
function Get-DiskPath([string]$Path) {
  $full = [IO.Path]::GetFullPath($Path)
  $root = [IO.Path]::GetPathRoot($full)
  $out = $root.ToUpperInvariant()
  foreach ($part in $full.Substring($root.Length).Split([char[]]@('\', '/'), [StringSplitOptions]::RemoveEmptyEntries)) {
    # 照名字找：短檔名也找得到、回傳的是長的那個名字；找到不只一個時取名字一樣（不分大小寫）的。
    $hit = @((New-Object IO.DirectoryInfo($out)).GetFileSystemInfos($part))
    if ($hit.Count -gt 1) { $hit = @($hit | Where-Object { $_.Name -ieq $part }) }
    if ($hit.Count -ne 1) { throw "找不到 $(Join-Path $out $part)（或不只一個）" }
    $out = Join-Path $out $hit[0].Name
  }
  return $out
}

# 服務設定先寫到同一個資料夾的暫存檔，再整個換上，舊的先留一份備份（.bak）：換的時候出錯、舊的不見了就放回去；
# 換好之後讀回來對一次，不對也放回舊的、停下。都好了才刪備份。
function Write-ServiceXml([string]$Path, [string]$Text) {
  $tmp = "$Path.tmp"
  $bak = "$Path.bak"
  foreach ($f in @($tmp, $bak)) { if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f -Force } }
  try {
    [IO.File]::WriteAllText($tmp, $Text, (New-Object Text.UTF8Encoding($false)))
    if (-not (Test-Path -LiteralPath $Path)) { [IO.File]::Move($tmp, $Path); return }
    # 先用 WinSW 讀的方式（XmlDocument.Load，照檔頭宣告的編碼）讀暫存檔：讀不了就不換。
    (New-Object Xml.XmlDocument).Load($tmp)
    try { [IO.File]::Replace($tmp, $Path, $bak) }
    catch {
      if (-not (Test-Path -LiteralPath $Path) -and (Test-Path -LiteralPath $bak)) { [IO.File]::Move($bak, $Path) }
      throw
    }
    try {
      (New-Object Xml.XmlDocument).Load($Path)
      if ([IO.File]::ReadAllText($Path) -cne $Text) { throw "$Path 寫完讀回來不一樣" }
    } catch {
      [IO.File]::Copy($bak, $Path, $true)
      throw "$($_.Exception.Message)：已放回舊的服務設定"
    }
    Remove-Item -LiteralPath $bak -Force
  } finally { if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force } }
}

# 第 6 點的排程。輸出先寫到 .tmp 再改名（伺服器不會讀到寫一半的）；成功與失敗各寫一個檔，伺服器看哪個比較新。
# 寫的資料夾（$StatusDir）先建好、鎖成只有 SYSTEM、Administrators 寫得進去、服務帳號只能讀；沒裝 Tailscale 也建（伺服器的參數一律帶）。
function Register-ServeTask([string]$Dir) {
  Set-Acl-Only $Dir @("${SYSTEM}:(OI)(CI)F", "${ADMINS}:(OI)(CI)F", "${Account}:(OI)(CI)RX")
  $tailscale = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
  if (-not (Test-Path -LiteralPath $tailscale)) {
    # 之前建過的排程拿掉：留著的話 SYSTEM 會一直把錯誤輸出寫進舊的地方（審查 S3）。
    Unregister-ScheduledTask -TaskPath '\iStock\' -TaskName "$Name-tailscale" -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "沒有 $tailscale：不建 Tailscale 的排程（伺服器自己查）"
    return
  }
  if ($Dir -match '["%^&|<>]') { throw "資料夾的路徑有 cmd 的特殊字元：$Dir" }
  $out = Join-Path $Dir 'serve-status.json'
  $err = Join-Path $Dir 'serve-status.err'
  $line = "`"`"$tailscale`" serve status --json 1>`"$out.tmp`" 2>`"$err.tmp`" && move /y `"$out.tmp`" `"$out`" >nul || move /y `"$err.tmp`" `"$err`" >nul`""
  $action = New-ScheduledTaskAction -Execute (Join-Path $System32 'cmd.exe') -Argument "/d /s /c $line"
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)
  $boot = New-ScheduledTaskTrigger -AtStartup
  $principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds 30)
  Register-ScheduledTask -TaskPath '\iStock\' -TaskName "$Name-tailscale" -Action $action -Trigger @($trigger, $boot) -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskPath '\iStock\' -TaskName "$Name-tailscale"
  Write-Host "已建排程 \iStock\$Name-tailscale（SYSTEM 每分鐘查一次 Tailscale 的轉送）。"
}

# 第 8 點：服務的權限（SDDL）裡加一條「這個帳號可以查詢設定與狀態、列出相依、啟動、停止、詢問、讀權限」
# （CC LC SW RP WP LO RC；不含改設定的 DC、改權限的 WD、改擁有者的 WO）。加在允許清單的最後面（拒絕的條目仍在前面先比對）；
# 這個帳號原本的條目先拿掉，重跑不會越加越多。
function Grant-OperatorControl([string]$Sid) {
  # 先整份收下、記下結束代碼，再挑 D: 那一行：直接接 Select-Object -First 1 會提早停掉 sc.exe，
  # $LASTEXITCODE 就不是它正常結束的值（骨架回顧改善 6 第 1 輪查核 F1，-Update 在服務跑著時失敗過）。
  $lines = @(& $Sc sdshow $Name)
  $code = $LASTEXITCODE
  $sddl = $lines | Where-Object { $_ -match '^\s*D:' } | Select-Object -First 1
  if ($code -ne 0 -or -not $sddl) { throw "讀不到服務 $Name 的權限（sc.exe sdshow，結束代碼 $code）" }
  $sddl = $sddl.Trim()
  $rest = $sddl -replace "\(A;;[A-Z]*;;;$([regex]::Escape($Sid))\)", ''
  $ace = "(A;;CCLCSWRPWPLORC;;;$Sid)"
  $at = $rest.IndexOf('S:')
  $next = if ($at -ge 0) { $rest.Insert($at, $ace) } else { $rest + $ace }
  if ($next -ceq $sddl) { return }
  Invoke-Checked $Sc @('sdset', $Name, $next)
  Write-Host "伺服器的管理者帳號可以重開服務 $Name 了（一鍵更新不用跳確認視窗）。"
}

# 第 9 點：repo 固定版本的 Node。路徑照 tools/toolchain.mjs 的算法自己組（不讀它印的路徑：使用者名稱不是英文時，
# 主控台的字碼頁會把輸出讀成亂碼），它只負責裝好與核對雜湊。
# 跑 node：標準錯誤的訊息照印（Windows PowerShell 5.1 在 Stop 之下會把它當成錯誤丟出來，所以這裡暫時改 Continue），
# 標準輸出丟掉（toolchain.mjs 印的是帶使用者名稱的路徑）；回傳結束代碼。
function Invoke-Node([string]$Exe, [string[]]$Arguments) {
  $saved = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $Exe @Arguments 2>&1 | ForEach-Object { if ($_ -is [Management.Automation.ErrorRecord]) { Write-Host $_.Exception.Message } }
    return $LASTEXITCODE
  } finally { $ErrorActionPreference = $saved }
}

function Get-ToolchainNode {
  $runner = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $runner) { throw '找不到 node：先照安裝說明第 10 步裝 Node（18 以上的哪一版都可以，這支腳本會另外裝 repo 固定的版本）' }
  $toolchain = Get-Content -LiteralPath (Join-Path $Repo 'tools\toolchain.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $file = $toolchain.node.files.'win32-x64'
  $dir = Join-Path $env:USERPROFILE ".cache\istock\toolchain\node-$($toolchain.node.version)-win32-x64"
  $node = Join-Path (Join-Path $dir $file.bin) $file.main
  if ((Invoke-Node $runner.Source @((Join-Path $Repo 'tools\toolchain.mjs'), 'install', 'node')) -ne 0) { throw '裝 repo 固定版本的 Node 失敗（tools/toolchain.mjs，原因在上面）' }
  if (-not (Test-Path -LiteralPath $node)) { throw "裝好了卻找不到 node.exe：$node" }
  if ((Invoke-Node $node @((Join-Path $Repo 'apps\server\src\node-version.ts'))) -ne 0) { throw 'repo 固定版本的 Node 過不了伺服器的版本檢查（原因在上面）：tools/toolchain.json 與 package.json 的 engines.node 要一起改' }
  return (Resolve-Path -LiteralPath $node).Path
}

# 服務設定裡現在跑的 node；沒有設定檔或沒寫是 $null。
function Get-ServiceNode([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return $null }
  if ([IO.File]::ReadAllText($Path) -match '<executable>([^<]+)</executable>') {
    return $Matches[1].Replace('&quot;', '"').Replace('&apos;', "'").Replace('&lt;', '<').Replace('&gt;', '>').Replace('&amp;', '&')
  }
  return $null
}

# 第 7 點。已經在群組裡就不動（不用 Get-LocalGroupMember 先查：群組裡有找不到的舊帳號時它會出錯）。
function Add-PerfGroup([string]$Member) {
  $group = Get-LocalGroup -SID 'S-1-5-32-558'
  try {
    Add-LocalGroupMember -Group $group -Member $Member -ErrorAction Stop
    Write-Host "$Member 已加進 $($group.Name)（量測讀效能計數器用）。重開服務才生效。"
  } catch [Microsoft.PowerShell.Commands.MemberExistsException] { }
}

Assert-Admin
$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Base = Join-Path $env:ProgramData 'iStock'
$ServiceDir = Join-Path (Join-Path $Base 'service') $Name
$Exe = Join-Path $ServiceDir "$Name.exe"
$Account = "NT SERVICE\$Name"
if (-not $DataDir) { $DataDir = Join-Path (Join-Path $Base 'data') $Name }
# 服務停下時給伺服器的時間：停 shioaji 之後還要向永豐登出（最多 6 秒，8-1 補做）。
$StopTimeout = '30 sec'
# 第 10 點：省記憶體的 node 參數。
$NodeFlags = @('--max-semi-space-size=8')
# 第 10 點：轉好的程式存起來重用的資料夾（在只有 SYSTEM、Administrators 寫得進去的服務資料夾底下；apps/server/src/compile-cache-rules.cjs）。
$CacheDir = Join-Path $ServiceDir 'cache'
$XmlPath = Join-Path $ServiceDir "$Name.xml"
# 第 6 點的排程寫結果的地方（在只有 SYSTEM、Administrators 寫得進去的服務資料夾底下）。
$StatusDir = Join-Path $ServiceDir 'tailscale'
if ($Update) {
  if (-not (Test-Path -LiteralPath $DataDir)) { throw "沒有 $DataDir：先裝服務（不加 -Update）" }
  if (-not (Get-Service -Name $Name -ErrorAction SilentlyContinue)) { throw "沒有叫 $Name 的服務：先裝服務（不加 -Update）" }
  Assert-NoCacheEnv
  $operator = $OperatorSid
  # 服務設定裡有 --serve-status-dir 才把排程搬到新的地方：沒有的話伺服器還讀舊的地方，搬了它就一直讀到過期的結果而擋下。
  $statusReady = $false
  $script:MovedStatus = $false
  if (Test-Path -LiteralPath $XmlPath) {
    $Node = Get-ToolchainNode
    $oldNode = Get-ServiceNode $XmlPath
    $text = [IO.File]::ReadAllText($XmlPath)
    if (-not $operator -and $text -match '--operator-sid (S-1-5-21(-\d{1,10}){4})') { $operator = $Matches[1] }
    # 之前註冊的服務設定檔是 15 秒：只改這個值與第 9 點的 node（WinSW 下次啟動服務時才讀）。啟動方式（<startmode>）不動。
    $next = $text -replace '<stoptimeout>[^<]*</stoptimeout>', "<stoptimeout>$StopTimeout</stoptimeout>"
    if ($text -notmatch '<stoptimeout>') { Write-Warning "$XmlPath 裡沒有 stoptimeout：停止時限沒改，先 -Uninstall 再重新註冊" }
    $escaped = [Security.SecurityElement]::Escape($Node)
    $nodeText = [regex]::Replace($next, '<executable>[^<]*</executable>', { param($m) "<executable>$escaped</executable>" })
    $nodeChanged = $nodeText -cne $next
    # 第 10 點：省記憶體的 node 參數與存轉好的程式的資料夾；第 6 點：之前裝的沒有 --serve-status-dir（排程寫在伺服器的資料夾）就補上，
    # 重開服務之後伺服器改讀新的地方。先做：會失敗、停下的放在動權限之前（停下時舊的設定與權限都還在）。
    $CacheDir = Join-Path (Get-DiskPath $ServiceDir) 'cache'
    $memory = Update-NodeArgs $nodeText $NodeFlags $CacheDir $StatusDir
    if ($memory.Failed) { throw "$($memory.Failed)：服務設定沒改。先 -Uninstall 再重新註冊" }
    $noEnv = Remove-CacheEnv $memory.Text
    if ($noEnv.Failed) { throw "$($noEnv.Failed)：服務設定沒改。先 -Uninstall 再重新註冊" }
    $withNode = $noEnv.Text
    $script:MovedStatus = $memory.AddedStatus
    $statusReady = $true
    # 存轉好的程式的資料夾：上面每一層只看不改（舊的安裝可能把伺服器資料夾放在這裡，改權限會弄壞它）：擁有者是 SYSTEM 或
    # Administrators、不是連結、只有這兩個寫得進去，不是就停下。再設它自己。
    foreach ($dir in @($Base, (Join-Path $Base 'service'), $ServiceDir)) { Assert-Locked $dir }
    Set-CacheDir $CacheDir
    # 已經有的資料夾大小寫不一樣（例如 Cache）：伺服器逐字比對會關掉快取。
    if ((Get-DiskPath $CacheDir) -cne $CacheDir) { throw "存轉好的程式的資料夾在磁碟上寫成 $(Get-DiskPath $CacheDir)，和 $CacheDir 不一樣：停服務、刪掉它再跑一次" }
    # 每次都給服務帳號讀 node 的資料夾：toolchain 同一版重裝時（刪掉再放回）原本的授權會不見（第 1 輪查核 F6）。
    Invoke-Checked $Icacls @((Split-Path -Parent $Node), '/grant', "${Account}:(OI)(CI)RX", '/C', '/Q')
    if ($withNode -cne $text) { Write-ServiceXml $XmlPath $withNode }
    # 寫好了才說改了什麼、才收回舊 node 資料夾的權限（寫失敗時服務還能用舊的設定啟動）。
    if ($next -cne $text) { Write-Host "服務的停止時限改成 ${StopTimeout}：重新啟動服務（Restart-Service ${Name}）之後生效" }
    if ($memory.Changed) { Write-Host "服務設定：省記憶體的 node 參數（$($NodeFlags -join ' ')、轉好的程式存在 ${CacheDir}）。重新啟動服務（Restart-Service ${Name}）之後生效" }
    if ($noEnv.Changed) { Write-Host "服務設定：拿掉環境變數 NODE_COMPILE_CACHE（伺服器看到它會不啟動）" }
    if ($nodeChanged) {
      $oldDir = if ($oldNode) { Split-Path -Parent $oldNode } else { $null }
      if ($oldDir -and $oldDir -ne (Split-Path -Parent $Node) -and $oldDir -ne $Repo -and (Test-Path -LiteralPath $oldDir)) { & $Icacls $oldDir '/remove:g' $Account '/C' '/Q' | Out-Null }
      Write-Host "服務改用 repo 固定版本的 Node（$((& $Node --version).Trim())）：重新啟動服務（Restart-Service ${Name}）之後生效"
    }
  } else { Write-Warning "找不到 $XmlPath：停止時限與 Node 都沒改" }
  if ($statusReady) { Register-ServeTask $StatusDir }
  else { Write-Warning "服務設定裡沒有 --serve-status-dir（找不到 $XmlPath 或裡面沒有 arguments）：Tailscale 的排程沒動，還寫在伺服器的資料夾；先 -Uninstall 再重新註冊" }
  Add-PerfGroup $Account
  if ($NoOperator) { $operator = '' }
  if ($operator -and $operator -notmatch '^S-1-5-21(-\d{1,10}){4}$') { throw '-OperatorSid 要寫成本機或網域帳號的 SID（S-1-5-21-…）' }
  if ($operator) { Grant-OperatorControl $operator } else { Write-Host "服務沒有設管理者（--operator-sid）：不給重開服務的權限" }
  # 最後才印、用警告：夾在其他輸出中間容易漏看（第 2 輪審查建議 1）。
  if ($script:MovedStatus -and $statusReady) { Write-Warning "Tailscale 的排程改寫到 ${StatusDir}：現在就重新啟動服務（Restart-Service ${Name}）。沒重開的話約 3 分鐘後伺服器讀到的結果過期、停送行情，直到重開" }
  return
}

if ($Uninstall) {
  $oldNode = Get-ServiceNode $XmlPath
  $grants = @($Repo)
  if ($oldNode) { $grants += (Split-Path -Parent $oldNode) }
  Unregister-ScheduledTask -TaskPath '\iStock\' -TaskName "$Name-tailscale" -Confirm:$false -ErrorAction SilentlyContinue
  Remove-LocalGroupMember -SID 'S-1-5-32-558' -Member $Account -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $Exe) {
    & $Exe stop | Out-Null
    & $Exe uninstall | Out-Null
  }
  foreach ($path in $grants) { if (Test-Path -LiteralPath $path) { & $Icacls $path '/remove:g' $Account '/C' '/Q' | Out-Null } }
  if (Test-Path -LiteralPath $ServiceDir) { Remove-Item -LiteralPath $ServiceDir -Recurse -Force }
  Write-Host "已移除服務 $Name。資料夾沒有刪（裡面有保管處）：不要了的話自己刪 $DataDir"
  return
}

if (Get-Service -Name $Name -ErrorAction SilentlyContinue) { throw "已經有叫 $Name 的服務：先用 -Uninstall 移除" }
Assert-NoCacheEnv
$Node = Get-ToolchainNode
$NodeDir = Split-Path -Parent $Node
if ($NoOperator) { $OperatorSid = '' }
elseif (-not $OperatorSid) { $OperatorSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
if ($OperatorSid -and $OperatorSid -notmatch '^S-1-5-21(-\d{1,10}){4}$') { throw '-OperatorSid 要寫成本機或網域帳號的 SID（S-1-5-21-…）' }

# 先鎖上一層，底下新建的跟著繼承；已經存在的各自查擁有者、鎖起來。
Set-Locked $Base
foreach ($dir in @((Join-Path $Base 'tools'), (Join-Path $Base 'service'), (Join-Path $Base 'data'), $ServiceDir)) { Set-Locked $dir }
$CacheDir = Join-Path (Get-DiskPath $ServiceDir) 'cache'
# 新註冊時不該已經有存的資料夾（移除服務時連同服務資料夾刪掉）：有的話是留下來的，來源不明，請使用者看過之後刪掉（在註冊之前停下）。
if (Test-Path -LiteralPath $CacheDir) { throw "已經有 ${CacheDir}（之前留下的）：看過裡面之後刪掉，再跑一次這支腳本" }
$winsw = Get-Winsw (Join-Path $Base 'tools')
Copy-Item -LiteralPath $winsw -Destination $Exe -Force
if ((Get-Sha256 $Exe) -ne $WinswSha256) { throw 'WinSW 的雜湊對不上：不使用' }

$esc = { param($s) [Security.SecurityElement]::Escape($s) }
$main = Join-Path $Repo 'apps\server\src\main.ts'
$preload = Join-Path $Repo 'apps\server\src\compile-cache-preload.cjs'
$arguments = @($NodeFlags) + @('--require', "`"$preload`"", "`"$main`"", '--data-dir', "`"$DataDir`"", '--port', "$Port", '--serve-status-dir', "`"$StatusDir`"")
if ($OperatorSid) { $arguments += @('--operator-sid', $OperatorSid) }
foreach ($a in $ServerArgs) {
  if ($a -notmatch '^[A-Za-z0-9:._/-]+$') { throw "伺服器的參數只收英數字與 :._/-：$a" }
  # 伺服器資料夾只由 -DataDir 決定、存轉好的程式的資料夾只由這支腳本決定（權限照它們設；伺服器取最後一個，兩邊會對不上）。
  if ($a -eq '--data-dir' -or $a.StartsWith('--data-dir=')) { throw '伺服器資料夾用 -DataDir 指定，不要放在 -ServerArgs' }
  if ($a -match '^--(compile-cache|serve-status)-dir(=|$)') { throw '--compile-cache-dir、--serve-status-dir 由這支腳本決定，不要放在 -ServerArgs' }
  # --（後面的不是選項）：這支腳本接在後面的參數伺服器會不認。
  if ($a -eq '--') { throw '-ServerArgs 不收 --' }
  $arguments += $a
}
# 接永豐（第 8 段）時，check-secrets 也掃服務的 log 資料夾（WinSW 把伺服器的輸出寫在那裡）。
if ($ServerArgs -contains 'sinopac') { $arguments += @('--service-log-dir', "`"$(Join-Path $ServiceDir 'logs')`"") }
$arguments += @('--compile-cache-dir', "`"$CacheDir`"")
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
  <stoptimeout>$StopTimeout</stoptimeout>
  <onfailure action="$failure" delay="10 sec"/>
  <logpath>$(& $esc (Join-Path $ServiceDir 'logs'))</logpath>
  <log mode="roll-by-size"><sizeThreshold>1024</sizeThreshold><keepFiles>3</keepFiles></log>
</service>
"@
[IO.File]::WriteAllText($XmlPath, $xml, (New-Object Text.UTF8Encoding($false)))

Invoke-Checked $Exe @('install')
# 虛擬服務帳號：不給密碼（Windows 自己管）。
Invoke-Checked $Sc @('config', $Name, 'obj=', $Account)
if ($OperatorSid) { Grant-OperatorControl $OperatorSid }

Set-Private $DataDir $Account
Set-Private (Join-Path $ServiceDir 'logs') $Account
Set-CacheDir $CacheDir
# 錄行情的資料夾（第 8 段的 --record）：服務帳號在 repo 裡只能讀，先建好、只給服務帳號。
# 之前用自己的帳號錄過、資料夾已經在的話會停下（擁有者不對），訊息會說怎麼連同裡面的檔改擁有者。
if ($ServerArgs -contains '--record') { Set-Private (Join-Path (Join-Path $Repo '.local') 'recordings') $Account }
foreach ($path in @($Repo, $NodeDir)) { Invoke-Checked $Icacls @($path, '/grant', "${Account}:(OI)(CI)RX", '/C', '/Q') }
Register-ServeTask $StatusDir
Add-PerfGroup $Account

Write-Host "已註冊服務 $Name（帳號 $Account，埠 $Port）。"
Write-Host "啟動：Start-Service $Name；停止：Stop-Service $Name"
if ($OperatorSid) { Write-Host "管它：pnpm istock-admin status --data-dir `"$DataDir`"" }
