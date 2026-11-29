# Backlog

AI 只讀〈待處理〉。每類文件怎麼用見 [workflow.md](workflow.md)。

## 待處理

新點子、待決問題寫在這裡，保留原意與來源；一項一個三級標題，或一行一項。

- 💡 成長條件「有第二個 AI 可以查核，高風險範圍也不是空的」已經到了（Fable 5.2 當獨立查核者，見 [quality.md〈角色〉](agents/quality.md#角色)）：第一次設定收尾後，照模板來源 `growth/second-ai.md` 加合併前的獨立審查與討論稿的做法。來源：第一次設定第 5 題（2026-11-28）。
- 💬 提交前的檢查在本機可以不提交就關掉：把 `.githooks/pre-commit` 改名或清空，Claude 的 hook 就把這個 repo 當成「不用這套檢查」放行，git 也不跑。要不要改成「repo 的 HEAD 裡有這個檔、工作樹裡卻沒有或是空的就擋」，要改 D-002，等使用者決定。來源：B1 的第二次獨立查核（2026-11-29）。
- 💡 畫線與標註模組：介面之後要有畫線的功能模組；除了畫線，也能標示訊號點、買進點、賣出點，或寫註記。原話：「我需要以後的介面能夠有畫線的功能模組，除了畫線也可以標示一些訊號點，買進點，賣出點或註記功能」。來源：蒐集點子討論串（2026-11-30）。

### 行情來源與資料服務：開工前要確認的事

來自：[產品願景與架構藍圖〈待確認事項與下一步〉](plans/product-vision.md#8-待確認事項與下一步)

- 💬 台新 Nova 的即時訂閱上限：比較頁寫 1,000 檔，開發文件〈速率限制〉寫 300 個訂閱、2 條連線；300 是每條連線還是整個帳號也沒寫。接上真的帳戶時實測。來源：[藍圖〈第 1 步的查證結果〉](plans/product-vision.md#第-1-步的查證結果2026-11-29)（2026-11-29）。
- 💬 台新 Nova 有沒有「只能看行情」的登入方式：文件的登入一律要身分證字號、密碼與憑證檔。沒有的話，伺服器保管憑證檔的做法要在 D-004 一起定。可以問台新客服。來源：同上。
- 💬 台新 Nova 的條款：是否收費、可不可以在自己的電腦架伺服器、有沒有禁止轉給第三人的條文（這次都沒找到）。可以問台新客服。來源：同上。
- 💬 永豐 Shioaji 只看行情要不要簽署與模擬測試：第三方教學說不用，官方只寫「正式環境的使用」要。申請時就知道。來源：同上。
- 💬 永豐的本機 HTTP 與 SSE 服務：要另外跑哪個程式、吃多少資源、能不能包進安裝檔。第 2 步選伺服器語言前查。來源：同上。
- 💬 iPhone、iPad 實機驗證：鎖螢幕時到價提醒會跳出來；從背景切回來到看見最新價要多久。第 4 步的骨架做好推播時驗。來源：同上。
- 💬 台新 Core API 的訂閱上限是 50 還是 500，兩份官方文件寫的不一樣。（Core 只支援 Windows，已不建議用，查不查都可以。）
- 💬 永豐、台新 API 是否收費，官方文件都沒寫（第三方教學說永豐免費）。
- 💬 FinLab：條款對自架伺服器使用與資料分享的限制；各方案的每日下載額度。
- 💬 伺服器自架（例如迷你電腦）還是放台灣機房的雲端主機。（每人各自安裝（[D-003](decisions/D-003.md)）之後，預設是使用者自己的 Windows 電腦，做法見[藍圖〈第 1 步的查證結果〉](plans/product-vision.md#第-1-步的查證結果2026-11-29)第三點。）

### 技術債

延後的測試開頭寫「補測：」，延後的功能寫「補做：」（[quality.md〈測試分兩類〉](agents/quality.md#測試分兩類)）。開始一件工作或改到相關區域前先看這張表，觸發點到了，連同完成條件一起帶進那次工作；處理完刪掉那一列。

| 項目與影響 | 觸發點 | 完成條件 | 來源 |
|---|---|---|---|
| 補做：log 與錯誤訊息自動遮蔽金鑰與帳號；錄下來的行情只能寫進 `.local/`。沒做的話，錯誤訊息貼進文件或 PR 就外流 | 第一支會寫 log 或錄行情的產品程式 | 測試證明金鑰與帳號的樣式在 log 裡被遮蔽；寫行情到 `.local/` 以外的地方會被拒絕 | [D-002](decisions/D-002.md) 第 7 點 C 批 |
| 補做：測試資料用自編、不存在的股票代號，由固定種子的產生器產生。沒做的話，真實行情可能被當成測試資料提交 | 第一份測試資料 | 產生器同一個種子產生一樣的資料；`tests/fixtures/` 只放產生器的輸出 | [D-002](decisions/D-002.md) 第 7 點 C 批 |
| 補做：伺服器位址執行時才輸入，不寫進程式與設定檔 | 前端第一次連自架的伺服器 | repo 裡沒有伺服器位址；沒輸入位址時程式提示輸入，不用預設值 | [D-002](decisions/D-002.md) 第 7 點 C 批 |
| 補做：push 前請沒參與的 AI 讀一次改動與 PR 文字，專抓「誰在用、幾個人、哪裡開戶」這類敘述句 | 開始寫產品程式（第一個里程碑開工） | 有一個 skill 寫明時機與做法，用一份含敘述句的假改動試過會被抓出來 | [D-002](decisions/D-002.md) 第 7 點 C 批 |
| 補做：CI 掃整段歷史（每個 commit，不只最後的檔案） | 開始寫產品程式（第一個里程碑開工） | CI 用完整的 clone 逐 commit 跑偵測器；故意放進又刪掉的假金鑰會讓 `gate` 紅燈 | [D-002](decisions/D-002.md) 第 7 點 C 批 |
| 補測：Claude 的 hook 在使用者的 Windows 電腦上真的會擋：Bash 與 PowerShell 工具的 exit 2、`onFailure`（Claude Code 2.1.295 以上） | 使用者第一次在自己的電腦上用 Claude Code 開這個 repo | 用不會造成影響的探針各試一次（[quality.md〈平台事實〉](agents/quality.md#平台事實)），結果填進那張表 | B1 的獨立查核（2026-11-29） |
| 補做：拆指令有幾處會平方成長或重複掃。直譯器程式碼的整串比對：一行 156 KB、有兩萬個 `git ` 的輸入要 13 秒；巢狀的 `$(( $(( … )) ))` 每層重掃：20 層 0.67 秒，22 層丟出例外而擋下；heredoc 裡 4,000 個沒關的 `$((` 要 0.5 秒。超過 hook 的時限時靠 `onFailure` 擋下（[已驗](agents/quality.md#平台事實)）。另外「拆不開就當算術」不受深度上限管：8 層 `$( )` 裡的 `$((指令) 2>&1)` 放行，同樣深度的 `$(指令)` 擋下 | 有人遇到 hook 逾時，或下次改 `shell-words.mjs` 的算術與 heredoc | 同樣的輸入 1 秒內跑完；超過深度上限就回報拆不開；當指令拆得開就不再當算術掃一次 | B1 的第二次、第三次獨立查核（2026-11-29） |
| 補做：gh 送出的文字還有幾種執行時才知道內容的寫法放行：`--label`、`--head`、`--homepage`、`gh label create` 這類參數的值是變數或 `$(…)`；shell 會展開、hook 當成字面的字：`$'…'` 的跳脫（`\x40`）、大括號展開、沒加引號的 `~`（`--body ~/x` 送出含使用者名稱的家目錄）與萬用字元（`echo names/* \| gh` 送出檔名）、沒加引號的 heredoc 裡行尾的反斜線；`xargs -I{} sh -c 'gh … {}'` 與 `find -exec gh … {}`（xargs 直接接 gh 有擋）；不生效或失敗的 cd 之後讀錯資料夾的檔（`(cd sub)`、`rm -rf sub; cd sub`、`cd a b`）；`script -qc '…' 檔` 寫檔；刻意的寫法（`git -c core.fsmonitor=…`、`BASH_ENV=…`、`PATH=.:$PATH` 之後的 `ls`、`rg --pre ./test`）；gh 的標準輸入和 hook 以為的不同：大括號包住 gh、外層另有輸入（`echo … \| { gh … -F -; } < 檔`，外層是 heredoc、here-string、`0<` 也一樣），heredoc 接在別的檔案描述子（`3<<'EOF'`），兩個 heredoc 或 here-string（bash 只用最後一個，hook 接起來掃）；shell 讀的腳本和 hook 以為的不同：shell 自己另有 `<`（`echo : \| bash < 檔`、`bash <<'EOF' < 檔`）、一組指令接給 shell（`{ cat 檔; echo; } \| bash`）、cat 另外讀檔（`cat 檔 <<'EOF' \| bash`）；檔名是 `1`、`2`、`nul` 的重導向被當成不寫檔（`> 1` 和 `>&1` 分不出來）；PowerShell 與 cmd（還沒在 Windows 實測）：括號寫法、`Get-Content 檔 \| Write-Output \| gh … -F -`（Write-Output 會把輸入傳下去）、`cmd /c "test & gh …"`（cmd 先找目前資料夾的 `test.bat`）。另外 gh 標準輸入看不到時的擋下訊息不是「請 Claude 自己改寫」那一類，會多一句請使用者自己執行 | 使用者第一次在自己的電腦上用 gh 發 PR 或留言，或下次改 gh 的規則 | 兩次查核的 gh 差異測試（假的 gh 記下真的送出的東西；第二次 100 個情境，這輪修完漏擋 16 個，就是這一列）收進 `tools/hook-fuzz/`、接進 CI，扣掉〈已知的限制〉後漏擋 0；gh 標準輸入看不到時的訊息改成請 Claude 改用 `--body-file` 或有引號的 heredoc | B2 的第一次、第二次、第三次獨立查核（2026-11-29） |
| 補測：改壞了沒有測試發現的地方（變異測試）：檔名、分支名、作者名接受 `leak-ok`，作者名不掃；pre-push 不掃 commit 訊息、committer、tagger，跳過 merge commit，只走第一個 parent；commit-msg 不掃作者、committer；產生清單的網頁不做全形轉半形、不轉小寫、不去符號；MCP 只掃最上層的字串；沒有 BOM 的 UTF-16 檔照讀，pre-push 遇到不認得的物件類型放行，worktree 的共用資料夾不叫 `.git` 也照找，有空白的裝置名稱不限字數，session 開場對格式錯的清單只提醒（第二次查核 58 個改壞存活 8 個，git 子指令與 bash 腳本檔那兩個已補測試）；PowerShell、cmd 模式的「`|` 前面是一組指令」、`<&3`、`<>`、反斜線的路徑（`.\x`）、一組指令的標記殘留到後面的指令、`git … --output`、擋下的訊息文字也沒有測試（第三次查核 26 個改壞存活 8 個）。另外 gh 文字的兩段測試（〈gh 送上 GitHub 的文字與私人字詞清單〉〈gh api 的變數、查詢檔與 -R〉）只看有沒有擋，沒看原因 | 下次改 `tools/leak-scan.mjs`、`tool-rules.mjs` 或 gh 的規則 | 每一種改壞都讓一個測試失敗；那兩段測試改成〔指令, 原因裡的一段字〕 | B2 的第一次、第二次、第三次獨立查核（2026-11-29） |
| 補做：指定式金鑰與高熵字串的漏擋：值含 `$ % * ( ) [ ] { } <`、空白、逗號、分號就不擋；名稱只看最後一段（`API_KEY_2`、`SECRET_KEY_PROD`、`token_value`、`DB_PASS`、`passphrase` 不擋）；網址裡的 `?token=…` 不擋；40 個字的假金鑰約 1% 漏掉 | 第一支要用金鑰的產品程式（例如券商 API 的設定） | 這些例子都擋下，整個 repo 與歷史的誤擋維持 0；動到誤擋率，改之前先和使用者談 | B2 的獨立查核（2026-11-29） |
| 補做：偵測器的邊角：非 UTF-8 的 commit 訊息（Big5）與檔名不擋；gitlink 的路徑不掃；`.env.EXAMPLE`（大寫）不查值；信箱後面黏 `_`、`-`、數字，或 `@` 寫成 `%40` 不擋；使用者路徑的其他寫法不擋（`-I/c/Users/<名>`、`//c/Users/<名>`、`/c//Users/<名>`、`\\wsl$\…\home\<名>`、`\\wsl.localhost\…`、`file:///c%3A/Users/<名>`、`vscode-remote://wsl%2Bubuntu/home/<名>`、`/host_mnt/c/Users/<名>`、`/run/desktop/mnt/host/c/Users/<名>`、`/media/<名>`、`/var/home/<名>`）；反過來，單獨寫的網址路徑裡單一字母的一段接 `users/` 再接一段（`GET` 後面、引號或 `=` 後面的 `/v/` 接 `users/123`）被當成磁碟機誤擋，完整的網址放行 | 下次改 `tools/leak-scan.mjs` 的規則 | 這些例子都照預期擋下或放行，各有測試 | B2 的第一次、第二次獨立查核（2026-11-29） |
| 補做：測試資料位置的規則只管根目錄的 `tests/`：`packages/x/tests`、`test/`、`__tests__` 不管；`tests/test_x.py`、`tests/README.md` 會誤擋；資料寫成 `.mjs` 可以放到 1 MB | 加第一個模組，或第一份測試資料 | 規則跟著 C 批的測試資料產生器重寫，這些例子都有測試 | B2 的獨立查核（2026-11-29） |
| 補做：Read、Grep 這類讀檔工具讀得到使用者電腦上的私人字詞清單（`.local/private-words.txt`）：Claude 的 hook 只管改檔工具、GitHub 工具與指令，讀檔工具不經過 hook。字會出現在對話紀錄，違反「AI 不看明文」；進不了 repo（偵測器照樣擋那些字） | 使用者第一次在自己的電腦上用 Claude Code 開這個 repo | 讀檔工具讀清單的檔會被擋下（hook 或 Claude Code 的權限設定），在使用者的電腦上用不會造成影響的探針試過 | 打開「缺清單就擋」（2026-11-30） |
| 補做：使用者的電腦上，Claude Code 開在 repo 的上一層時，gh 與 GitHub 工具用專案資料夾找清單，找不到 repo 裡的 `.local/private-words.txt`，就擋下並教使用者去建清單（方向對、訊息誤導）；git hook 不受影響，雲端用環境變數也不受影響 | 使用者第一次在自己的電腦上用 gh 或 GitHub 工具 | gh 用指令所在的 repo 找清單，GitHub 工具用 hook 收到的資料夾所在的 repo 找；各有測試 | 打開「缺清單就擋」的第 1 輪查核（2026-11-30） |
| 補做：檔名或分支名稱命中私人字詞時，擋下的訊息會印出那個字（內容命中時不印），字會出現在終端機與對話紀錄 | 下次改擋下的訊息 | 命中私人字詞的檔名與分支名稱只寫位置，測試確認訊息裡沒有那個字 | B2 的獨立查核（2026-11-29） |
| 補做：gh 會順便推分支的指令不查 `core.hooksPath`：`gh pr create`、`gh repo create --source . --push`、`gh repo sync`、`gh pr merge --delete-branch`、`gh pr checkout`。新 clone 沒設 hook 時不會被提醒 | 使用者第一次在自己的電腦上用 gh | 這些指令和 `git push` 一樣先查 `core.hooksPath` | B2 的獨立查核（2026-11-29） |
| 補做：私人字詞清單的一行裡，字後面直接接說明（沒有空白的 `#`、全形的 `＃`、`//`、括號裡的說明）時，整行被當成一個字，那個字就比不到，也沒有提示 | 下次改清單的格式、`parseWordList` 或 `tools/private-words.html` | `--words-status` 與產生清單的網頁對這種行提醒一句（不印出那個字），兩邊各有測試 | B2 的第二次獨立查核（2026-11-29） |
| 補做：清單與執行的零星缺口：`tools/leak-scan.mjs` 判斷「是不是直接執行」出錯時整支不跑、exit 0（只是推斷，沒做出會出錯的環境）；`--hash-words` 在 `git worktree add` 開的工作樹裡找不到清單；工作樹自己有清單時只用自己的，不併主要工作樹的；環境變數 `GIT_DIR` 指到別的 repo 時讀那個 repo 的清單（只會變嚴） | 下次改 `tools/leak-scan.mjs` 的指令列或清單的讀法 | 判斷出錯時照樣執行；`--hash-words` 和 commit 時用同一個方式找清單；各有測試 | B2 的第二次獨立查核（2026-11-29） |
| 補做：偵測器的效能：雲端清單每 MB 約 6 秒；單獨一行的長字串時間呈平方成長（8 萬字 5～7 秒）；`check.mjs --staged` 每次讀 index 裡全部的檔 | 有人遇到 commit 變慢，或第一次提交壓縮過的大檔 | 1 MB 的檔 5 秒內掃完；`--staged` 只讀改到的檔 | B2 的獨立查核（2026-11-29） |

### 已知的限制

發生機率極低、這次不修的問題。接受它、不排時程；修好就刪掉那一列。和技術債分開：技術債有觸發點，到點就要做。

| 限制 | 發生條件 | 影響與避開 | 來源 |
|---|---|---|---|
| Claude 的 hook 看不到用變數、別名或檔案拼出來的指令 | `$CMD push -f`、`eval "$x"`、alias、`source` 檔案、寫成腳本檔再執行、PowerShell 的 `& $exe` | hook 放行；git hook 照樣在 commit 前跑，`main` 的保護規則擋強推 `main`，其他分支的強推只剩這層 hook。指令直接寫出來，不放進變數 | B1 的獨立查核（2026-11-29） |
| 直譯器的程式碼只做整串比對 | `node -e`、`python -c` 這類程式碼用變數組出 git 指令；程式碼從輸入讀、但前面有帶值的參數（`python3 -W ignore <<EOF`、`node -r ./setup.js <<EOF`、`ruby -I lib`）；`python3 /dev/stdin`、`uv run python -c`、`poetry run python -c`、`npx tsx -e`、`awk 'BEGIN { system(…) }'`；或程式碼的同一行寫著 git 指令的文字，給腳本的參數、測試名稱寫著 git 指令（`--test-name-pattern="…git push --force"`、`python -m pytest -k "git add ."`；直接寫 `pytest -k …` 會過） | 前面幾種放行；最後兩種誤擋，擋下的訊息標明是在直譯器的程式碼裡比對到的，請 Claude 改寫那段文字 | B1 的獨立查核（2026-11-29）、第二次、第三次獨立查核 |
| `core.hooksPath` 的檢查查的是指令走過的每個資料夾 | 同一段指令先 cd 到另一個沒設好的 repo、再回來 commit，或 hook 收到的資料夾本身沒設好、指令用 `-C` 到設好的 repo；cd 的目的地是變數又在那裡 commit；不生效的 cd（子 shell、`bash -c`、管線、cd 失敗）後面再用相對路徑；`git clone` 之後馬上 cd 進去 commit；`xargs -I{} git -C {}`、`find -execdir`、`git submodule foreach`、`cmd /c "cd /d … && git commit"`；直譯器裡的 commit | 第一種誤擋：照訊息把那個 repo 設好，或拆成兩段指令。其餘只查得到之前走過的資料夾，或完全不查 | B1 的獨立查核（2026-11-29）、第二次獨立查核 |
| GitHub 的 MCP 工具靠名稱判斷會不會寫檔 | 新出的寫檔工具，名稱裡沒有 file、commit、content 這類字；駝峰寫法的工具名、伺服器名稱不含 github；別的檔案系統 MCP 寫 `.git` | 不會被當成寫檔擋下；反過來，`compare_commits` 這類只讀、名稱有 commit 的工具會被誤擋。送出文字的檢查也靠名稱：開頭或結尾是 get、list、search、read 的算只讀，`mark_all_notifications_read` 也算（不送文字，無害）；`run_secret_scanning` 缺清單時會被擋 | B1 的獨立查核（2026-11-29）、第二次獨立查核、B2 的第二次獨立查核 |
| 解析器看不到的少見寫法 | 包在 `$( )` 裡、`in` 換行寫的 `case`；`$[1<<2]`、`a[1<<2]=x` 之後的行被當成 heredoc；`bash -s -- a b <<EOF`、`bash /dev/stdin <<EOF`、`printf '…' \| bash`、一組指令接給 shell（`{ echo …; echo …; } \| bash` 只看組裡最後一個）；`|` 後面換行再寫 `bash`、中間隔著別的指令（`\| cat \| bash`、`\| tee … \| bash`）、`\| ( bash )`；雙引號裡 `${…:-…}` 的撇號被當成單引號（`"${a:-it's}"; 指令; "${b:-it's}"`）；PowerShell 的 `$a, $b = git …`、`[string]$r = git …`；大括號展開出來的指令與參數（`git push {--force,origin}`、`{git,push,--force}`、`git {reset,--hard}`、`env GIT_CONFIG_COUNT{,}=1 git commit`：解析器不展開大括號，只有私人字詞清單的規則展開） | 放行；git hook 照樣在 commit 前跑。指令直接寫出來。`tools/hook-fuzz/bash-diff.mjs` 預設不算這幾種 | B1 的第二次、第三次獨立查核（2026-11-29）、B2 的第二次、第三次獨立查核 |
| 拆不開就擋的少見寫法 | `"${y//$'\''/}"`（`${…}` 裡的 `$'…'`）、`a[n<<1]=1`、後面沒有另一個 `}` 的 `${x:-{}`；陣列的索引有空白又沒加引號（`(( a[i + 1] = 1 ))`、`x=( a[i + 1] )`、`m[a b]=1`：為了擋 `X[1 + 2]=1 指令`，bash 讀索引時跨過空白，後面的指令照跑） | 誤擋，訊息請 Claude 改寫法（索引拿掉空白或加引號） | B1 的第二次、第三次獨立查核（2026-11-29）、打開「缺清單就擋」（2026-11-30） |
| 不在表裡、或寫法不在表裡的轉手指令 | `parallel`、`busybox sh -c`、`wsl`；`git rebase -x`、`git bisect run`、`git submodule foreach`；cmd 的 `start "標題"`、`start /d`、`call`；PowerShell 的 `Start-Process git -Args push, --force`、`@('push','--force')`、`… \| iex`、`-Method:Put`；表裡的轉手指令用了沒列到的參數寫法：併在一起、最後一個帶值的短參數（`sudo -Hu 使用者`、`timeout -vk 1 5`、`xargs -tn 1`、`strace -fo 檔`、`flock -nw 1`），分開寫的長參數（`nice --adjustment 5`、`ionice --class 3`、`stdbuf --output 0`、`timeout --sig KILL 5`、`unshare --setuid 0`），`su --session-command`、`exec -la 名稱`、`/usr/bin/time -f 格式`、`runuser -u 使用者 指令`（沒有 `--`）；`env -S` 的字串開頭是 env 自己的參數（`env -S "-u X git push --force"`） | 放行；git hook 照樣在 commit 前跑 | B1 的第二次、第三次獨立查核（2026-11-29）、B2 的獨立查核、打開「缺清單就擋」的第 1 輪查核（2026-11-30） |
| 直接寫 `.git/config` 的路徑變形 | `cd .git && echo >> config`、`.git/./config`、`"$(git rev-parse --git-dir)/config"`、`cp x .git/`、編輯器、python 的 `open()` | 放行；之後經 Bash 工具的 commit 會被 `core.hooksPath` 的檢查擋下並提示改回 | B1 的第二次獨立查核（2026-11-29） |
| `gh api graphql` 只看寫出來的查詢 | 查詢的大括號裡夾著 shell 的變數（`"{ $Q }"`，和 GraphQL 的變數分不出來）；查詢裡出現 `createRef` 這類字樣（例如搜尋它）；單引號裡有字面的 `${`（例如留言內容） | 第一種放行；後兩種誤擋，擋下的訊息請 Claude 改寫查詢避開那個字，或把查詢寫進檔案用 `-F query=@檔名` | B1 的第二次、第三次獨立查核（2026-11-29） |
| `git clean` 只看指令上有沒有 `-f` | `git -c clean.requireForce=false clean -d`，或設定檔裡把 `clean.requireForce` 設成 false | 不帶 `-f` 也會刪掉沒追蹤的檔，hook 放行 | B1 的第三次獨立查核（2026-11-29） |
| gh 讀檔送出時，同一段指令裡有別的指令可能改檔就擋；gh 的文字裡有 `$` 加字母或數字就擋；gh 從一組指令接標準輸入就擋 | `npm test && gh pr create --body-file body.md`、`git checkout x && gh …`；單引號裡寫 `$5`、`$HOME` 這類字（拆開後分不出單引號）；拼內文常用的 `{ …; } \| gh … -F -`、`( … ) \| gh … -F -` | 誤擋：照訊息拆成兩段指令，或把文字寫進檔用 `--body-file`。第二次查核的 60 種常見寫法擋了 23 種：只有 gh、git 的唯讀指令、ls、cat、cd 這類的 30 種擋 0 種；`sort`、`uniq` 與帶路徑的程式（`./x`）一律算可能改檔 | B2 的第一次、第二次獨立查核（2026-11-29） |
| pre-push 相信本機的追蹤分支與 git 物件 | origin 換了網址之後推，遠端追蹤分支上的舊 commit 不重掃；`git replace` 換掉檔案內容後，hook 看到的和真的送出的不同 | 放行 | B2 的獨立查核（2026-11-29） |
| 只用 CR 換行的檔被當成一行 | 舊 Mac 格式的檔 | 一個 `leak-ok` 放行整個檔的軟規則 | B2 的獨立查核（2026-11-29） |
| commit-msg 略過 `-m` 訊息裡 `#` 開頭的行 | `git commit -m "# …"` | commit-msg 沒擋，pre-push 會再擋一次，只是晚發現 | B2 的獨立查核（2026-11-29） |
| curl 寫到 GitHub 的判斷只認常見的參數寫法 | `-G` 加上長參數的縮寫（curl 接受 `--nex`、`--conf` 這種縮寫）；只有 `-K 設定檔`，要送的資料寫在設定檔裡 | 放行，送出的內容沒有經過偵測器。送上 GitHub 用 gh 或 GitHub 的 MCP 工具 | B2 的第二次獨立查核（2026-11-29） |
| 直接叫 git 的內部程式送到遠端 | `git-send-pack …`、`"$(git --exec-path)/git-send-pack"`、`/usr/lib/git-core/git-send-pack`、直譯器裡的 send-pack；反過來 `git send-pack --help` 被誤擋 | 放行，不跑 pre-push；commit 時的 git hook 照樣跑過，只是推之前那次再掃沒有 | B2 的第二次獨立查核（2026-11-29） |
| 私人字詞清單的保護看不到的寫法 | 從上層資料夾一路往下讀的指令（`grep -r … .`、`find . -name … -exec cat`、`tar`、`cp -r .`、`rsync`）；會換掉環境的轉手指令（`sudo`、`su`、`runuser`、`pkexec`、`setpriv --reset-env`、`systemd-run`）；名稱不是直接寫出來的別名（`declare -n r=$N` 的 N 從別處來）；名稱先放進變數再用（`r=名稱; printenv "$r"`、`for r in HOME 名稱; do unset "$r"; done`、`declare -n r; r=名稱`、`declare -n r; for r in 名稱; do echo "$r"; done`、`r=名稱; declare -p "$r"`、之後對 r 做算式：`echo $((r))`、`(( r ))`、`${a[r]}`、`[[ r -eq 0 ]]`、`let x=r`、`declare -i n=r`；PowerShell 的 `$n = '名稱'; Remove-Item "Env:$n"`：值只是名稱的設定放行，常見又無害）；`[[ ]]` 裡接在 `||`、`&&` 或換行後面的名稱（`[[ $x -lt 1 || 名稱 -eq 0 ]]`：解析器在那裡切開）；ANSI-C 引號拼出的名稱（`unset $'LEAK\x5fSCAN_WORDS'`）；算式的其他位置（`declare -i n=名稱+1`；陣列的索引：`a[名稱]=1`、`unset 'a[名稱]'`、`read 'a[名稱]'`、`printf -v 'a[名稱]' x`、`declare 'a[名稱]=1'`、`wait -p a[名稱]`；巢狀的 `${` 與 `((`：`${a[${b-名稱}]}`、`$(( ((1+2))*名稱 ))`、`(( x = ((1+2)) + 名稱 ))`；`$[ a[0] + 名稱 ]`、`${x:${#y}:名稱}`）與 `exec {名稱}>/dev/null`（值換成數字，格式不對，git hook 照樣擋）；程式碼用變數拼出名稱或路徑（`'.lo'+'cal'`）、交給子程式再印（`execSync('printenv')`）、`ps e`、腳本檔裡的指令；印出值的其他寫法（awk 的 `ENVIRON`、`jq -n env`、`console.log({...process.env})`、`const {env} = process`、`from os import environ`、`npm run env`、`busybox env`、`php -i`、`cd /proc/self && cat environ`、只有 `*` 的 `cat /proc/1/*`、整段指令寫成一個有空白的字交給 hook 不拆的程式：`parallel "cat /proc/self/environ"`；有空白又不像路徑的字當成文字，不看，commit 訊息才不會誤擋）；大括號展開和 bash 不同的地方（`=` 寫在大括號裡：`export {名稱=v,a}`、`declare -n {r=名稱,x}`、`env {名稱=v,a} 指令`；`$` 加上名稱的一部分、後面才接大括號：`echo $LEAK_SCAN_WORD{S,}` 會印出值；bash 的怪癖：`unset 名稱{},}`、`unset {x},名稱}`、`{S..S}` 這種序列、引號或反斜線裡的 `{ } ,`）；寫在 `=` 後面的資料夾（`--directory=.local`）；沒寫出名稱字母的萬用字元（PowerShell 與 cmd 的 `*`、bash 的 `.*`；為了不誤擋 `sed 's/.*//'` 這類正規式，不算指到 `.local`） | 放行。拿掉環境變數的寫法，缺清單就擋，要同時在工作樹放了清單檔才繞得過；換成自編的值、寫成腳本檔再執行、用變數拼出名稱，一步就繞得過：這層擋的是不小心或順手的寫法，擋不住刻意繞過。讀到的字會出現在對話紀錄，但進不了 repo（偵測器照樣擋那些字） | B2 的獨立查核（2026-11-29）、打開「缺清單就擋」（2026-11-30） |
| 私人字詞清單的規則會誤擋 | 把 `.local` 資料夾或清單的檔名當參數一律擋（`ls .local`、`echo .local/ >> .gitignore`、`test -f .local/private-words.txt`、`grep -rn ".local" docs`、`git grep "private-words.txt"`、`find . -name .local -prune`）；有空白的文字開頭像路徑（`/`、`~`、`./`、`C:\`、`$HOME/`）、結尾是 `/.local` 或清單的檔名（`git commit -m "~/x 的設定移到 docs/.local"`：為了看得到 Windows 有空白的使用者資料夾）；`env -i` 接任何指令（模擬乾淨環境的測試也算）；一個字的大括號展開超過 1024 種（引號裡的 JSON 也算，拆開後分不出有沒有引號）；萬用字元裡寫錯的方括號類別（`[[:[:]x]`、`[[=ab=]`，當成比對得到任何字）；不知道目前在哪個資料夾時，比對得到清單檔名的萬用字元（`cd "$X" && cat *`、`cd /tmp/work && make && cd - && ls *.txt`）；字裡寫著 `$LEAK_SCAN_WORDS`（單引號裡的也是，拆開後分不出）；`((…))`、`$[…]` 裡或 `coproc` 後面寫著清單的環境變數名稱（為了擋 bash 的算式與 coproc；引號與 heredoc 裡的文字也算，例如 commit 訊息 `-m "block (( 名稱 = 1 ))"`），`[[ ]]`、`${…[…]}` 裡沒接在 `$` 後面的那個名稱（索引後面接的預設值 `${a[i]:-名稱}`、取代的樣式裡有 `:` 的 `${x/a:b/名稱}` 也算），`declare -n`、`declare -i` 的值剛好是那個名稱；`${!名稱}` 間接取值一律擋（看不出取的是哪個變數，請 Claude 直接寫出名稱）；`local`、`readonly` 不帶值寫出那個名稱（真的 bash 裡子程式照樣看得到）；直譯器的程式碼寫到 `.local`、`LEAK_SCAN_WORDS`、`process.env`、Ruby 的 `ENV` 這類字（`const { HOME } = process.env`、`{ env: process.env }`、`Object.keys(process.env)`、`{**os.environ}`、`os.environ.copy()`、叫 `ENV` 的變數、測試名稱）；PowerShell 的字串裡寫著 `Env:` 或 `[Environment]::` 加上清單的變數名稱；很長的文字先寫到那兩個名稱、後面又有一大串沒關掉的 `((`（整段文字的算式規則是平方時間：10 萬字約 5 秒，30 萬字以上會超過 hook 的 30 秒時限，逾時就擋）；很大的緊湊 JSON 直接寫在指令上（幾千個物件），展開大括號時用盡堆疊，訊息變成「安全檢查本身出錯」，沒有改用檔案的提示；一個字有 10 組大括號又很長（30 萬字）時要 3 到 4 秒 | 誤擋：照訊息附的方法改寫（搜尋時把點寫成 `\.`、只取需要的環境變數、用 `env -u` 只拿掉要測的變數；萬用字元前面寫出資料夾），不用請使用者動手 | 打開「缺清單就擋」（2026-11-30） |
| 「某某的 iPhone」這條規則兩面都不完整 | 漏擋：「的」後面有空白、前面還接著別的漢字（「在我們家某某的 iPhone」、「請用」「借用」接名字再接裝置），兩個空白，Apple Watch、AirPods。誤擋：一般說法剛好是 2 到 4 個漢字接「的」再接裝置名稱（例如「支援的」「小螢幕的」「看盤用的」「橫向的」後面接 iPhone 或 iPad；第二次查核寫的 53 句擋了 32 句，repo 現有文件有這種寫法的 19 行擋 0 行；沒空白的寫法不限 2 到 4 個字，例如「這個版本支援的」直接接 iPhone 也擋） | 漏擋的放行，名字本身靠私人字詞清單擋。誤擋時改寫句子，把裝置名稱寫在前面（「iPad 橫放時」）；Markdown 不接受 `leak-ok`。iOS 預設的裝置名稱「的」後面有沒有空白待驗證（使用者看一次「設定 > 一般 > 關於本機 > 名稱」），兩種寫法都擋。第一次真的誤擋時再談要不要收窄 | B2 的第一次、第二次、第三次獨立查核（2026-11-29） |

## 已轉出

已經往下走（談成決定、開始做）的項目從〈待處理〉搬到這裡，不刪；項目下一行寫 `→ <下一站的連結>（YYYY-MM-DD）`。

- ✅ 開放給其他使用者的方式：每個人在自己的電腦裝一份，券商帳號、密碼、憑證只存在本機，用作業系統內建的保險箱加密（Windows DPAPI、iOS 鑰匙圈），開發者碰不到；不由開發者架伺服器代管別人的憑證（證交所規範要求憑證不得交由第三人，代管也要負個資責任），不做集中的帳號系統。開放前要補：選授權條款（repo 目前沒有 LICENSE，別人不能合法使用）、一鍵安裝、安裝檔簽章、寫給用戶看的隱私說明、每人自己申請券商 API 的步驟；台新 Nova 是否允許這樣用待查證。來源：開放給其他使用者的評估（2026-11-29）。
  → [D-003](decisions/D-003.md)（2026-11-29）
