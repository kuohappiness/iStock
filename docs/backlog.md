# Backlog

AI 只讀〈待處理〉。每類文件怎麼用見 [workflow.md](workflow.md)。

## 待處理

新點子、待決問題寫在這裡，保留原意與來源；一項一個三級標題，或一行一項。

- 💡 成長條件「有第二個 AI 可以查核，高風險範圍也不是空的」已經到了（Fable 5.2 當獨立查核者，見 [quality.md〈角色〉](agents/quality.md#角色)）：第一次設定收尾後，照模板來源 `growth/second-ai.md` 加合併前的獨立審查與討論稿的做法。來源：第一次設定第 5 題（2026-11-28）。
- 💬 提交前的檢查在本機可以不提交就關掉：把 `.githooks/pre-commit` 改名或清空，Claude 的 hook 就把這個 repo 當成「不用這套檢查」放行，git 也不跑。要不要改成「repo 的 HEAD 裡有這個檔、工作樹裡卻沒有或是空的就擋」，要改 D-002，等使用者決定。來源：B1 的第二次獨立查核（2026-11-29）。

### 行情來源與資料服務：開工前要確認的事

來自：[產品願景與架構藍圖〈待確認事項與下一步〉](plans/product-vision.md#8-待確認事項與下一步)

- 💬 台新 Nova API：即時行情是不是用 WebSocket 推播、頻率限制、是否收費（開發文件頁讀不到）。需向台新確認，或在測試環境實測。
- 💬 台新 Core API 的訂閱上限是 50 還是 500，兩份官方文件寫的不一樣。
- 💬 永豐、台新 API 是否收費，官方文件都沒寫。
- 💬 FinLab：條款對自架伺服器使用與資料分享的限制；各方案的每日下載額度。
- 💬 伺服器自架（例如迷你電腦）還是放台灣機房的雲端主機。

### 技術債

延後的測試開頭寫「補測：」，延後的功能寫「補做：」（[quality.md〈測試分兩類〉](agents/quality.md#測試分兩類)）。開始一件工作或改到相關區域前先看這張表，觸發點到了，連同完成條件一起帶進那次工作；處理完刪掉那一列。

| 項目與影響 | 觸發點 | 完成條件 | 來源 |
|---|---|---|---|
| 補做：log 與錯誤訊息自動遮蔽金鑰與帳號；錄下來的行情只能寫進 `.local/`。沒做的話，錯誤訊息貼進文件或 PR 就外流 | 第一支會寫 log 或錄行情的產品程式 | 測試證明金鑰與帳號的樣式在 log 裡被遮蔽；寫行情到 `.local/` 以外的地方會被拒絕 | [D-002](decisions/D-002.md) 第 7 點 C 批 |
| 補做：測試資料用自編、不存在的股票代號，由固定種子的產生器產生。沒做的話，真實行情可能被當成測試資料提交 | 第一份測試資料 | 產生器同一個種子產生一樣的資料；`tests/fixtures/` 只放產生器的輸出 | [D-002](decisions/D-002.md) 第 7 點 C 批 |
| 補做：伺服器位址執行時才輸入，不寫進程式與設定檔 | 前端第一次連自架的伺服器 | repo 裡沒有伺服器位址；沒輸入位址時程式提示輸入，不用預設值 | [D-002](decisions/D-002.md) 第 7 點 C 批 |
| 補做：push 前請沒參與的 AI 讀一次改動與 PR 文字，專抓「誰在用、幾個人、哪裡開戶」這類敘述句 | 開始寫產品程式（第一個里程碑開工） | 有一個 skill 寫明時機與做法，用一份含敘述句的假改動試過會被抓出來 | [D-002](decisions/D-002.md) 第 7 點 C 批 |
| 補做：CI 掃整段歷史（每個 commit，不只最後的檔案） | 開始寫產品程式（第一個里程碑開工） | CI 用完整的 clone 逐 commit 跑偵測器；故意放進又刪掉的假金鑰會讓 `gate` 紅燈 | [D-002](decisions/D-002.md) 第 7 點 C 批 |
| 補做：cherry-pick、rebase、revert、merge 做出的 commit 不跑 pre-commit，只有 B1 時這些 commit 沒人掃 | B2（pre-push 的偵測器）合併 | pre-push 擋得下 cherry-pick 進來、含假金鑰的 commit 的測試通過，然後刪掉這一列 | B1 的獨立查核（2026-11-29） |
| 補測：Claude 的 hook 在使用者的 Windows 電腦上真的會擋：Bash 與 PowerShell 工具的 exit 2、`onFailure`（Claude Code 2.1.295 以上） | 使用者第一次在自己的電腦上用 Claude Code 開這個 repo | 用不會造成影響的探針各試一次（[quality.md〈平台事實〉](agents/quality.md#平台事實)），結果填進那張表 | B1 的獨立查核（2026-11-29） |
| 補測：hook 的測試只確認「有擋」，沒確認擋下的原因；擋錯原因時看不出來 | 下次改 `.claude/hooks/command-rules.mjs` 的規則 | 擋下的表格每列附上預期原因的關鍵字，逐列比對 | B1 的獨立查核（2026-11-29） |
| 補測：兩種差異測試（真的 bash 加假的 git 對 hook；真的 git 跑 commit 與 push 的參數對 hook）還在查核者的暫存資料夾，沒收進測試 | 下次改 `shell-words.mjs` 或 `command-rules.mjs` 的規則 | `tests/` 裡有固定種子的這兩種差異測試，漏擋 0，跑完在 10 秒內 | B1 的第二次獨立查核（2026-11-29） |
| 補做：`curl -G … --data-urlencode`（只讀的查詢）與 `gh gist clone` 被當成寫入擋下 | 有人被這兩種誤擋到，或下次改 `inspectHttp`、`inspectGh` | 這兩種放行、寫入的寫法照樣擋的測試通過 | B1 的第二次獨立查核（2026-11-29） |
| 補做：直譯器程式碼的整串比對會平方成長：一行 156 KB、有兩萬個 `git ` 的輸入要 13 秒，超過 hook 的時限時靠 `onFailure` 擋下 | 有人遇到 hook 逾時 | 同樣的輸入 1 秒內跑完 | B1 的第二次獨立查核（2026-11-29） |

### 已知的限制

發生機率極低、這次不修的問題。接受它、不排時程；修好就刪掉那一列。和技術債分開：技術債有觸發點，到點就要做。

| 限制 | 發生條件 | 影響與避開 | 來源 |
|---|---|---|---|
| Claude 的 hook 看不到用變數、別名或檔案拼出來的指令 | `$CMD push -f`、`eval "$x"`、alias、`source` 檔案、寫成腳本檔再執行、PowerShell 的 `& $exe` | hook 放行；git hook 照樣在 commit 前跑，`main` 的保護規則擋強推 `main`，其他分支的強推只剩這層 hook。指令直接寫出來，不放進變數 | B1 的獨立查核（2026-11-29） |
| 直譯器的程式碼只做整串比對 | `node -e`、`python -c` 這類程式碼用變數組出 git 指令；程式碼從輸入讀、但前面有帶值的參數（`python3 -W ignore <<EOF`、`node -r ./setup.js <<EOF`、`ruby -I lib`）；`python3 /dev/stdin`、`uv run python -c`、`poetry run python -c`、`npx tsx -e`、`awk 'BEGIN { system(…) }'`；或程式碼的同一行寫著 git 指令的文字，給腳本的參數、測試名稱寫著 git 指令（`--test-name-pattern="…git push --force"`、`pytest -k "git add ."`） | 前面幾種放行；最後兩種誤擋，把那段文字放進檔案再讀 | B1 的獨立查核（2026-11-29）、第二次獨立查核 |
| `core.hooksPath` 的檢查查的是指令走過的每個資料夾 | 同一段指令先 cd 到另一個沒設好的 repo、再回來 commit，或 hook 收到的資料夾本身沒設好、指令用 `-C` 到設好的 repo；cd 的目的地是變數又在那裡 commit；不生效的 cd（子 shell、`bash -c`、管線、cd 失敗）後面再用相對路徑；`git clone` 之後馬上 cd 進去 commit；`xargs -I{} git -C {}`、`find -execdir`、`git submodule foreach`、`cmd /c "cd /d … && git commit"`；直譯器裡的 commit | 第一種誤擋：照訊息把那個 repo 設好，或拆成兩段指令。其餘只查得到之前走過的資料夾，或完全不查 | B1 的獨立查核（2026-11-29）、第二次獨立查核 |
| GitHub 的 MCP 工具靠名稱判斷會不會寫檔 | 新出的寫檔工具，名稱裡沒有 file、commit、content 這類字；駝峰寫法的工具名、伺服器名稱不含 github；別的檔案系統 MCP 寫 `.git` | 不會被當成寫檔擋下；反過來，`compare_commits` 這類只讀、名稱有 commit 的工具會被誤擋 | B1 的獨立查核（2026-11-29）、第二次獨立查核 |
| 解析器看不到的少見寫法 | `$(((1)) && 指令)`；`case` 的 `in` 換行寫；`$[1<<2]`、`a[1<<2]=x` 之後的行被當成 heredoc；`bash -s -- a b <<EOF`、`bash /dev/stdin <<EOF`、`printf '…' \| bash`；`${x:-{}`；陣列元素的指派寫在指令前面（`arr[0]=1 git push --force`） | 放行；git hook 照樣在 commit 前跑。指令直接寫出來 | B1 的第二次獨立查核（2026-11-29） |
| 拆不開就擋的少見寫法 | `"${y//$'\''/}"`（`${…}` 裡的 `$'…'`）、`a[n<<1]=1` | 誤擋，訊息請 Claude 改寫法 | B1 的第二次獨立查核（2026-11-29） |
| 不在表裡、或寫法不在表裡的轉手指令 | `parallel`、`busybox sh -c`、`wsl`；`git rebase -x`、`git bisect run`、`git submodule foreach`；cmd 的 `start "標題"`、`start /d`、`call`；PowerShell 的 `Start-Process git -Args push, --force`、`@('push','--force')`、`… \| iex`、`-Method:Put` | 放行；git hook 照樣在 commit 前跑 | B1 的第二次獨立查核（2026-11-29） |
| 直接寫 `.git/config` 的路徑變形 | `cd .git && echo >> config`、`.git/./config`、`"$(git rev-parse --git-dir)/config"`、`cp x .git/`、編輯器、python 的 `open()` | 放行；之後經 Bash 工具的 commit 會被 `core.hooksPath` 的檢查擋下並提示改回 | B1 的第二次獨立查核（2026-11-29） |
| `gh api graphql` 只看寫出來的查詢 | 查詢的大括號裡夾著 shell 的變數（`"{ $Q }"`，和 GraphQL 的變數分不出來）；查詢裡出現 `createRef` 這類字樣（例如搜尋它） | 前者放行；後者誤擋，改寫查詢避開那個字 | B1 的第二次獨立查核（2026-11-29） |

## 已轉出

已經往下走（談成決定、開始做）的項目從〈待處理〉搬到這裡，不刪；項目下一行寫 `→ <下一站的連結>（YYYY-MM-DD）`。
