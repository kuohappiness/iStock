# 6b 服務帳號的探針（docs/tasks/skeleton.md 6-6）：只在 GitHub 的 Windows 執行機上跑（用完就丟），不在使用者的電腦上跑。
# 用 installer/dev-service.ps1 註冊兩個用不同虛擬服務帳號跑的伺服器 A、B，另外建一個一般帳號（代表使用者），看：
# - DPAPI：A 存的保管處，A 重開之後解得開；B 與執行機的帳號解不開。
# - 權限：一般帳號讀不到 A 的資料夾（保管處、行情的資料庫、log）；讀得到 A 的通行碼（A 有 --operator-sid）、用 istock-admin 管得了 A；
#   B 沒給，讀不到也管不了（第 4 段 4-6 的 Windows 部分）。一般帳號重開得了 A 的服務、改不了 A 的服務設定，重開不了 B。
# - 盤中保持清醒的要求出現在 powercfg /requests。
# 印出來的只有「是、否」與結束代碼；一般帳號的密碼是當場產生的亂數，不印、用完就刪帳號。
param([Parameter(Mandatory = $true)][string]$Out)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$Dev = Join-Path $Repo 'installer\dev-service.ps1'
$Base = Join-Path $env:ProgramData 'iStock'
$A = 'istock-probe-a'
$B = 'istock-probe-b'
$DataA = Join-Path $Base "data\$A"
$DataB = Join-Path $Base "data\$B"
$UserOut = Join-Path $env:SystemDrive 'istock-probe-user'
$Node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$Powercfg = Join-Path $env:SystemRoot 'System32\powercfg.exe'
New-Item -ItemType Directory -Force -Path $Out | Out-Null

$result = [ordered]@{}
$expect = [ordered]@{}
function Step([string]$Name, $Value, $Expected = $null) {
  $result[$Name] = $Value
  if ($null -ne $Expected) { $expect[$Name] = $Expected }
  Write-Host ("{0}: {1}" -f $Name, (ConvertTo-Json $Value -Compress -Depth 4))
}
function Wait-For([scriptblock]$Check, [int]$Seconds) {
  $end = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $end) { if (& $Check) { return $true }; Start-Sleep -Milliseconds 500 }
  return [bool](& $Check)
}
# 有寫入類權限（寫檔、加檔、刪除、改權限、改擁有者）的帳號，照 SID 排好、逗號隔開。
function Writers([string]$Path) {
  $w = [Security.AccessControl.FileSystemRights]'WriteData,AppendData,WriteExtendedAttributes,WriteAttributes,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'
  @((Get-Acl -LiteralPath $Path).Access | Where-Object { $_.AccessControlType -eq 'Allow' -and ($_.FileSystemRights -band $w) } |
    ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique) -join ','
}
function CanRead([string]$Path, [string]$Account) {
  $sid = (New-Object Security.Principal.NTAccount($Account)).Translate([Security.Principal.SecurityIdentifier]).Value
  $r = [Security.AccessControl.FileSystemRights]'ReadAndExecute'
  [bool]((Get-Acl -LiteralPath $Path).Access | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq $sid -and (($_.FileSystemRights -band $r) -eq $r) })
}
function Hash([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }
function KeyReady([string]$Data) { Test-Path -LiteralPath (Join-Path $Data 'admin\admin.key') }
function Has-Event([string]$Data, [string]$Event) {
  $dir = Join-Path $Data 'logs'
  if (-not (Test-Path -LiteralPath $dir)) { return $false }
  return [bool](Get-ChildItem -LiteralPath $dir -Filter '*.log' | Select-String -SimpleMatch "`"$Event`"" -Quiet)
}

# ── 一般帳號（代表使用者）──
$bytes = New-Object byte[] 24
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$secure = ConvertTo-SecureString ([Convert]::ToBase64String($bytes) + 'aA1!') -AsPlainText -Force
$bytes = $null
$user = New-LocalUser -Name 'istockprobe' -Password $secure -PasswordNeverExpires -AccountNeverExpires
Add-LocalGroupMember -SID 'S-1-5-32-545' -Member 'istockprobe'
$cred = New-Object Management.Automation.PSCredential('istockprobe', $secure)
$sid = $user.SID.Value

try {
  & $Dev -Name $A -Port 8711 -OperatorSid $sid -NoRestart -ServerArgs @('--day', '2026-12-01', '--start-at', '09:00')
  & $Dev -Name $B -Port 8712 -NoOperator -NoRestart -ServerArgs @('--day', '2026-12-01', '--start-at', '09:00')

  # ── A 啟動 ──
  Start-Service $A
  Step 'A started (admin.key within 120 s)' (Wait-For { KeyReady $DataA } 120) $true
  $svc = Get-CimInstance Win32_Service -Filter "Name='$A'"
  Step 'A service account' $svc.StartName "NT SERVICE\$A"
  $child = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($svc.ProcessId)" | Where-Object { $_.Name -eq 'node.exe' } | Select-Object -First 1
  $owner = if ($child) { Invoke-CimMethod -InputObject $child -MethodName GetOwner } else { $null }
  Step 'A node runs as' $(if ($owner) { "$($owner.Domain)\$($owner.User)" } else { 'not found' }) "NT SERVICE\$A"

  # ── 骨架回顧 S5：SYSTEM 的 Tailscale 排程寫結果的資料夾只有 SYSTEM、Administrators 寫得進去，服務帳號讀得到；伺服器帶 --serve-status-dir ──
  # （執行機沒裝 Tailscale，排程本身不建；資料夾與參數照樣有。）
  $statusA = Join-Path $Base "service\$A\tailscale"
  $xmlA = Join-Path $Base "service\$A\$A.xml"
  Step 'A status dir exists' (Test-Path -LiteralPath $statusA) $true
  Step 'A status dir owner' ((Get-Acl -LiteralPath $statusA).GetOwner([Security.Principal.SecurityIdentifier]).Value) 'S-1-5-32-544'
  Step 'A status dir writers' (Writers $statusA) 'S-1-5-18,S-1-5-32-544'
  Step 'A status dir readable by service account' (CanRead $statusA "NT SERVICE\$A") $true
  Step 'A service args have --serve-status-dir' ([IO.File]::ReadAllText($xmlA).Contains('--serve-status-dir')) $true

  # ── 保持清醒 ──
  $held = Wait-For { (& $Powercfg /requests | Out-String) -match 'powershell\.exe' } 60
  Step 'keep-awake request in powercfg /requests' $held $true
  $section = ((& $Powercfg /requests | Out-String) -split "`r?`n`r?`n" | Where-Object { $_ -match '^SYSTEM:' }) -join ''
  Write-Host "--- powercfg /requests (SYSTEM) ---`n$section"

  # ── DPAPI ──
  $vaultA = Join-Path $DataA 'vault.json'
  Step 'A vault file exists' (Test-Path -LiteralPath $vaultA) $true
  $before = Hash $vaultA
  Restart-Service $A -Force
  Step 'A running again after restart' (Wait-For { (Get-Service $A).Status -eq 'Running' -and (KeyReady $DataA) } 120) $true
  Start-Sleep -Seconds 5
  Step 'A still running 5 s later' ((Get-Service $A).Status -eq 'Running') $true
  Step 'A vault unchanged (decrypted, not regenerated)' ((Hash $vaultA) -eq $before) $true
  Step 'A log has server.vault-failed' (Has-Event $DataA 'server.vault-failed') $false

  Add-Type -AssemblyName System.Security
  $entries = (Get-Content -LiteralPath $vaultA -Raw | ConvertFrom-Json).entries
  $first = ($entries | Get-Member -MemberType NoteProperty | Select-Object -First 1).Name
  $adminDecrypts = try { [void][Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($entries.$first), $null, 'CurrentUser'); $true } catch { $false }
  Step 'runner admin account decrypts A vault' $adminDecrypts $false

  Start-Service $B
  Step 'B started' (Wait-For { KeyReady $DataB } 120) $true
  Stop-Service $B -Force
  Copy-Item -LiteralPath $vaultA -Destination (Join-Path $DataB 'vault.json') -Force
  Start-Service $B -ErrorAction SilentlyContinue
  Step 'B with A vault stops by itself' (Wait-For { (Get-Service $B).Status -eq 'Stopped' } 90) $true
  Step 'B log has server.vault-failed' (Has-Event $DataB 'server.vault-failed') $true
  Remove-Item -LiteralPath (Join-Path $DataB 'vault.json') -Force
  Start-Service $B
  Step 'B started with its own vault' (Wait-For { KeyReady $DataB } 120) $true

  # ── 服務跑的 Node（骨架回顧改善 6，S8）：註冊時用 toolchain 固定的版本；-Update 把別的 node 換回來、不改啟動方式 ──
  $version = (Get-Content -LiteralPath (Join-Path $Repo 'tools\toolchain.json') -Raw -Encoding UTF8 | ConvertFrom-Json).node.version
  function ServiceNode { if ([IO.File]::ReadAllText($xmlA) -match '<executable>([^<]+)</executable>') { $Matches[1] } else { '' } }
  Step 'A runs the pinned Node' ((ServiceNode).EndsWith("\node-$version-win32-x64\node.exe")) $true
  # 記憶體那一串（dev-service.ps1 第 10 點）：註冊時 node 參數（新生代上限、--require 預載）在 main.ts 前面，最後是 --compile-cache-dir
  # 服務資料夾的 cache，沒有 NODE_COMPILE_CACHE。那個資料夾只有服務帳號、SYSTEM、Administrators 寫得進去（獨立查核第五輪 1）；
  # 服務跑過一次（上面重開過）之後裡面有存起來的程式（預載在 main.ts 之前檢查過才開），伺服器資料夾裡沒有。
  $memoryArgs = '<arguments>--max-semi-space-size=\d+ --require &quot;[^&]*\\apps\\server\\src\\compile-cache-preload\.cjs&quot; &quot;[^&]*main\.ts&quot;'
  $cacheA = Join-Path $Base "service\$A\cache"
  $cacheArg = " --compile-cache-dir &quot;$cacheA&quot;</arguments>"
  $serviceSid = (New-Object Security.Principal.NTAccount("NT SERVICE\$A")).Translate([Security.Principal.SecurityIdentifier]).Value
  $xmlText = [IO.File]::ReadAllText($xmlA)
  Step 'A args start with the memory node flags' ($xmlText -match $memoryArgs) $true
  Step 'A args end with the compile cache dir' ($xmlText.Contains($cacheArg)) $true
  Step 'A has no NODE_COMPILE_CACHE' ($xmlText.Contains('NODE_COMPILE_CACHE')) $false
  Step 'A cache dir owner' ((Get-Acl -LiteralPath $cacheA).GetOwner([Security.Principal.SecurityIdentifier]).Value) 'S-1-5-32-544'
  Step 'A cache dir writers' (Writers $cacheA) ((@('S-1-5-18', 'S-1-5-32-544', $serviceSid) | Sort-Object) -join ',')
  Step 'A compile cache written' ([bool](Get-ChildItem -LiteralPath $cacheA -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1)) $true
  Step 'A data dir has no cache' (Test-Path -LiteralPath (Join-Path $DataA 'cache')) $false
  # 同時拿掉 --serve-status-dir（S5 之前裝的樣子）；node 參數改成別的寫法（前面多一個參數、底線、舊的值、-r 指到別份 repo 的預載）、
  # 拿掉 --compile-cache-dir、加上環境變數 NODE_COMPILE_CACHE（獨立查核第五輪 2、3、5）：-Update 要改回來。
  $old = [IO.File]::ReadAllText($xmlA) -replace '<executable>[^<]*</executable>', '<executable>C:\istock-old-node\node.exe</executable>' -replace ' --serve-status-dir &quot;[^&]*&quot;', '' -replace '<arguments>--max-semi-space-size=\d+ --require &quot;[^&]*&quot; ', "<arguments>--no-warnings --max_semi_space_size=4`r`n-r &quot;C:\istock-other\apps\server\src\compile-cache-preload.cjs&quot; " -replace ' --compile-cache-dir &quot;[^&]*&quot;', '' -replace '</service>', "  <env name=`"Node_Compile_Cache`" value=`"C:\istock-elsewhere`"/>`r`n</service>"
  [IO.File]::WriteAllText($xmlA, $old, (New-Object Text.UTF8Encoding($false)))
  Step 'A old-style service args (no --serve-status-dir)' ($old.Contains('--serve-status-dir')) $false
  Step 'A old-style service args (-r preload elsewhere, no cache dir, env)' (($old.Contains('-r &quot;C:\istock-other') -and -not $old.Contains('--compile-cache-dir') -and $old.Contains('Node_Compile_Cache'))) $true
  # 存的資料夾多給了一般帳號寫的權限（之前別人加的明確權限，第六輪 2）：-Update 要停下（下面）。
  & (Join-Path $env:SystemRoot 'System32\icacls.exe') $cacheA '/grant' '*S-1-5-32-545:(OI)(CI)M' | Out-Null
  Step 'A cache dir has an extra writer before -Update' ((Writers $cacheA).Contains('S-1-5-32-545')) $true
  # 服務的登錄有 NODE_COMPILE_CACHE（第六輪 5）：-Update 停下、服務設定不動。
  $regKey = "HKLM:\SYSTEM\CurrentControlSet\Services\$A"
  New-ItemProperty -LiteralPath $regKey -Name Environment -PropertyType MultiString -Value @('NODE_COMPILE_CACHE=C:\istock-elsewhere') -Force | Out-Null
  $stopped = try { & $Dev -Name $A -Update; $false } catch { $_.Exception.Message.Contains('NODE_COMPILE_CACHE') }
  Remove-ItemProperty -LiteralPath $regKey -Name Environment -ErrorAction SilentlyContinue
  Step 'A -Update stops on NODE_COMPILE_CACHE in the service registry' $stopped $true
  Step 'A -Update left the service XML alone when it stopped' ([IO.File]::ReadAllText($xmlA) -ceq $old) $true
  # 存的資料夾有別的帳號的權限（第七到十輪）：-Update 停下、服務設定不動；使用者刪掉那個資料夾之後再跑就建新的。
  $stopped = try { & $Dev -Name $A -Update; $false } catch { $_.Exception.Message.Contains("存轉好的程式的資料夾 $cacheA 有別的帳號的權限") }
  Step 'A -Update stops on a cache folder with another writer' $stopped $true
  Step 'A -Update left the service XML alone (extra writer)' ([IO.File]::ReadAllText($xmlA) -ceq $old) $true
  Remove-Item -LiteralPath $cacheA -Recurse -Force
  # 之前建過的 Tailscale 排程（執行機沒裝 Tailscale）：-Update 要拿掉，不留著寫舊的地方（第 2 輪審查建議 4）。
  $dummy = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\cmd.exe') -Argument '/d /c exit 0'
  Register-ScheduledTask -TaskPath '\iStock\' -TaskName "$A-tailscale" -Action $dummy -Principal (New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount) -Force | Out-Null
  Step 'A old tailscale task exists before -Update' ([bool](Get-ScheduledTask -TaskPath '\iStock\' -TaskName "$A-tailscale" -ErrorAction SilentlyContinue)) $true
  & $Dev -Name $A -Update
  Step 'A -Update removes the old tailscale task (no Tailscale)' ([bool](Get-ScheduledTask -TaskPath '\iStock\' -TaskName "$A-tailscale" -ErrorAction SilentlyContinue)) $false
  Step 'A -Update adds --serve-status-dir back' ([IO.File]::ReadAllText($xmlA).Contains("--serve-status-dir &quot;$statusA&quot;")) $true
  Step 'A status dir writers after -Update' (Writers $statusA) 'S-1-5-18,S-1-5-32-544'
  Step 'A -Update puts the pinned Node back' ((ServiceNode).EndsWith("\node-$version-win32-x64\node.exe")) $true
  Step 'A -Update keeps manual start' ((Get-Service $A).StartType.ToString()) 'Manual'
  $xmlText = [IO.File]::ReadAllText($xmlA)
  Step 'A -Update puts the memory node flags back' ($xmlText -match ($memoryArgs -replace ' &quot;\[\^&\]\*main', ' --no-warnings &quot;[^&]*main')) $true
  Step 'A -Update drops the old semi-space flag' ([regex]::Matches($xmlText, 'max[-_]semi[-_]space[-_]size').Count) 1
  Step 'A -Update keeps one preload, from the service repo' ([regex]::Matches($xmlText, 'compile-cache-preload').Count -eq 1 -and -not $xmlText.Contains('istock-other')) $true
  Step 'A -Update adds the compile cache dir back' ($xmlText.Contains($cacheArg)) $true
  Step 'A -Update removes NODE_COMPILE_CACHE' ($xmlText -match '(?i)NODE_COMPILE_CACHE') $false
  Step 'A -Update leaves no temp or backup file' ((Test-Path -LiteralPath "$xmlA.tmp") -or (Test-Path -LiteralPath "$xmlA.bak")) $false
  Step 'A cache dir writers after -Update' (Writers $cacheA) ((@('S-1-5-18', 'S-1-5-32-544', $serviceSid) | Sort-Object) -join ',')
  Step 'A -Update starts an empty cache after it was removed' (@(Get-ChildItem -LiteralPath $cacheA -Force).Count) 0
  & $Dev -Name $A -Update
  Step 'A second -Update changes nothing' ([IO.File]::ReadAllText($xmlA)) $xmlText
  # -Update 之後服務還寫得進存的資料夾（第六輪 8）：清空、跑一次、停下（停下時寫出去），要有檔。
  Stop-Service $A -Force
  Step 'A stopped before the fresh cache run' (Wait-For { (Get-Service $A).Status -eq 'Stopped' } 60) $true
  Get-ChildItem -LiteralPath $cacheA -Force | Remove-Item -Recurse -Force
  Start-Service $A
  Step 'A runs after -Update' (Wait-For { (Get-Service $A).Status -eq 'Running' } 120) $true
  Start-Sleep -Seconds 10
  # 伺服器真的起來了（啟動失敗的話 -NoRestart 的服務會停下；第七輪 7）。
  Step 'A still running 10 s after -Update' ((Get-Service $A).Status -eq 'Running') $true
  Stop-Service $A -Force
  Step 'A stopped after the fresh cache run' (Wait-For { (Get-Service $A).Status -eq 'Stopped' } 60) $true
  Step 'A writes the cache after -Update' ([bool](Get-ChildItem -LiteralPath $cacheA -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1)) $true
  # 存的資料夾裡有連結（獨立查核）：服務照常跑，預載不開（Node 一開就會建版本資料夾，沒有），連結指到的地方沒有多出檔。
  # 先停服務：停下時 node 可能把存的程式寫回去，清掉再放連結。
  $compileA = $cacheA
  $linkTarget = Join-Path $env:TEMP "istock-probe-link-$PID"
  $link = Join-Path $compileA 'probe-link'
  New-Item -ItemType Directory -Force -Path $linkTarget | Out-Null
  try {
    Stop-Service $A -Force
    Step 'A stopped before the link test' (Wait-For { (Get-Service $A).Status -eq 'Stopped' } 60) $true
    if ((Get-Service $A).Status -ne 'Stopped') { throw 'A did not stop' }
    Get-ChildItem -LiteralPath $compileA -Force | Remove-Item -Recurse -Force
    cmd.exe /d /c mklink /J "$link" "$linkTarget" | Out-Null
    Step 'A probe junction created' ($LASTEXITCODE) 0
    Start-Service $A
    Step 'A runs with a link in the cache' (Wait-For { (Get-Service $A).Status -eq 'Running' } 120) $true
    Start-Sleep -Seconds 10
    Step 'A still running 10 s later with a link in the cache' ((Get-Service $A).Status -eq 'Running') $true
    Step 'A does not open a cache with a link in it' (@(Get-ChildItem -LiteralPath $compileA -Force | Where-Object { $_.Name -ne 'probe-link' }).Count) 0
    Step 'A writes nothing through the link' (@(Get-ChildItem -LiteralPath $linkTarget -Force -Recurse).Count) 0
  } finally {
    if (Test-Path -LiteralPath $link) { cmd.exe /d /c rmdir "$link" | Out-Null }
    Remove-Item -LiteralPath $linkTarget -Recurse -Force -ErrorAction SilentlyContinue
  }
  Step 'A probe junction removed' (Test-Path -LiteralPath $link) $false

  # ── 一般帳號 ──
  New-Item -ItemType Directory -Force -Path $UserOut | Out-Null
  & (Join-Path $env:SystemRoot 'System32\icacls.exe') $UserOut '/grant' '*S-1-5-32-545:(OI)(CI)M' | Out-Null
  # 執行機的 node 裝在管理員帳號的資料夾裡（使用者的電腦上 node 在使用者自己讀得到的地方）：給一般帳號讀與執行。
  & (Join-Path $env:SystemRoot 'System32\icacls.exe') (Split-Path -Parent $Node) '/grant' "*${sid}:(OI)(CI)RX" '/C' '/Q' | Out-Null
  $asUser = Join-Path $PSScriptRoot 'as-user.ps1'
  $userResult = Join-Path $UserOut 'result.json'
  try {
    $p = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -Credential $cred -LoadUserProfile -WorkingDirectory $UserOut -Wait -PassThru -WindowStyle Hidden `
      -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$asUser`"", '-Out', "`"$userResult`"", '-DataA', "`"$DataA`"", '-DataB', "`"$DataB`"", '-Repo', "`"$Repo`"", '-Node', "`"$Node`"", '-Base', "`"$Base`"", '-ServiceA', "`"$(Join-Path $Base "service\$A")`"", '-NameA', $A, '-NameB', $B)
    Step 'as-user exit code' $p.ExitCode 0
    $u = Get-Content -LiteralPath $userResult -Raw | ConvertFrom-Json
    Step 'user lists A data dir' $u.listA 'no'
    Step 'user reads A vault' $u.vaultA 'no'
    Step 'user reads A market database' $u.marketA 'no'
    Step 'user lists A logs' $u.logsA 'no'
    Step 'user reads A pass-code (operator)' $u.keyA 'yes'
    Step 'user reads B pass-code (not operator)' $u.keyB 'no'
    Step 'user creates a file in iStock base dir' $u.writeBase 'no'
    Step 'user creates a file in iStock tools dir' $u.writeTools 'no'
    Step 'user creates a file in A service dir' $u.writeServiceA 'no'
    Step 'user istock-admin status on A (exit code)' $u.adminA 0
    Step 'user istock-admin status on A 8 more times (exit codes)' $u.adminARepeat '0,0,0,0,0,0,0,0'
    Step 'user istock-admin status on B fails' ($u.adminB -ne 0) $true
    Step 'user restarts A service (operator)' $u.restartA 'yes'
    Step 'user restarts B service (not operator)' $u.restartB 'no'
    Step 'user changes A service config' $u.configA 'no'
    Step 'B still running after user restart attempt' ((Get-Service $B).Status -eq 'Running') $true
    Write-Host "--- istock-admin on A ---`n$($u.adminAOut)`n--- istock-admin on B ---`n$($u.adminBOut)"
  } catch {
    Step 'as-user ran' $_.Exception.GetType().Name 'yes'
  }
} finally {
  foreach ($name in @($A, $B)) {
    $logs = Join-Path $Base "service\$name\logs"
    if (Test-Path -LiteralPath $logs) {
      foreach ($f in Get-ChildItem -LiteralPath $logs -Filter '*.log') { Write-Host "--- $name $($f.Name) (tail) ---"; Get-Content -LiteralPath $f.FullName -Tail 15 | Write-Host }
    }
    try { & $Dev -Name $name -Uninstall } catch { Write-Host "uninstall $name failed: $($_.Exception.GetType().Name)" }
  }
  Remove-LocalUser -Name 'istockprobe' -ErrorAction SilentlyContinue
}

$mismatch = @($expect.Keys | Where-Object { (ConvertTo-Json $result[$_] -Compress) -ne (ConvertTo-Json $expect[$_] -Compress) })
Write-Host "--- differs from the expectation: $($mismatch.Count) ---"
foreach ($k in $mismatch) { Write-Host "$k : got $(ConvertTo-Json $result[$k] -Compress), expected $(ConvertTo-Json $expect[$k] -Compress)" }
$result | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $Out 'result.json') -Encoding UTF8
# 和預期不同就讓 job 紅燈（R1-4）：以前只印出來，綠燈證明不了。
if ($mismatch.Count -gt 0) { exit 1 }
