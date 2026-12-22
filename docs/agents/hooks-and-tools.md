# hook 與工具維運

改 `tools/`、`.githooks/`、`.claude/hooks/`、`.gemini/`、`.github/`，或檢查出了問題要查原因時才讀。寫產品程式要守的在 [quality.md](quality.md)。

## 檢查工具的細節

什麼時候跑哪一個見 [quality.md〈檢查指令〉](quality.md#檢查指令)；這裡是每個工具查什麼、怎麼查。

- `node tools/check.mjs`：提交前與 CI 都跑。查資訊外流、還沒填的空格、連到不存在的檔、git hook 的執行權限、鎖檔和裝好的套件（`pnpm-lock.yaml` 和 `node_modules/.pnpm/lock.yaml` 比內容，對不上就要 `pnpm install --frozen-lockfile`；從沒裝過只提醒）、以及 Windows 路徑相容性（保留裝置名、禁用字元、結尾空白或句點、大小寫相撞）。不用安裝套件，Node 20 以上直接跑。
- `node tools/project-dashboard/build.mjs`：從 `docs/feature-map.md` 產生專案總覽的網頁（[D-006](../decisions/D-006.md)），`--check` 只檢查格式。CI 的 `check` 在分支上產生一次；`.github/workflows/pages.yml` 只在 `main` 跑：`build` 只讀 repo，`deploy` 只有 `pages: write` 與 `id-token: write`、不 checkout，由 `tests/project-dashboard.test.mjs` 守住觸發條件、權限與雜湊。
- `node tools/feature-map-sync.mjs`：只在 CI 跑。功能地圖每列的狀態和管它的規格（說明欄開頭的連結，連到入口或入口裡的一節）對不上就擋，例如規格已合併、那一列還是進行中；連到整份規格、各段寫了狀態行時，進度（例如 5/7）也要和已合併的段數對得上（[workflow.md〈每類文件〉](../workflow.md#每類文件)）。
- `node tools/handoff.mjs`：CI 的 `handoff` 在 PR 的說明改了、推了新的 commit 時跑，查四塊有沒有空欄、每個工作包五個欄位與 700 字的上限；只印欄名，不印說明的內容。
- `node tools/relay.mjs [PR 編號]`：印接力卡（[ai-collab.md〈工作包與接力卡〉](../plans/ai-collab.md#4-工作包與接力卡)）。只讀；計畫來自 PR 說明、進度來自 `main` 沒有的提交、檢查結果來自 Actions 的 runs。印出前過外流偵測器，有發現就整張不印。看不出下一步時「現在做」寫「停」；印不出可靠的卡時說原因、exit 1。
- `node tools/tech-debt.mjs --check`：只在 CI 跑。技術債觸發點的標籤看不懂、指的檔不在、指的規格那一段不在或已經合併還掛著，就擋（[quality.md〈技術債清單〉](quality.md#技術債清單)）。
- `node tools/close-check.mjs --check`：只在 CI 跑。規格的一段已合併或已結案，結果檔卻沒有填好的對照表，就擋（[workflow.md〈一段做完時〉](../workflow.md#一段做完時)）。
- `node tools/status-board.mjs --check`：pre-commit 與 CI 都跑。`docs/roadmap.md` 的三節和入口的狀態行對不上就擋（[workflow.md〈每類文件〉](../workflow.md#每類文件)）。
- 套件（[D-004](../decisions/D-004.md) 第 8 點）：Node 26 與 pnpm 的版本、網址、SHA-256 寫在 `tools/toolchain.json`，`node tools/toolchain.mjs install node pnpm` 下載、核對雜湊才裝進 `~/.cache/istock/toolchain/`；雲端開場與 CI 都用它，雲端開場接著 `pnpm install --frozen-lockfile`。套件的安全設定（安裝時的腳本不跑、發佈滿 7 天才裝、可信程度不准降、間接相依只准來自登錄處、Node 版本不合不裝）寫在 `pnpm-workspace.yaml`；`tests/toolchain.test.mjs` 用真的 pnpm 驗安裝時的腳本不跑、設定名稱都認得，其餘的值用靜態斷言守住（發佈天數的實際效果在〈平台事實〉用探針看過）。
- 資訊外流的規則都在 `tools/leak-scan.mjs`（[D-002](../decisions/D-002.md)），git hook 與 Claude 的 hook 共用：
  - `.githooks/pre-commit` 與 `pre-merge-commit`：`node tools/check.mjs --staged`，只看暫存區裡這次改到的檔。
  - `.githooks/commit-msg`：commit 訊息、作者與 committer 的信箱（只准 noreply）與名稱、分支名稱；訊息有 `Step:` 時查格式，還沒到最後一步要有 `Next:`。
  - 名稱（[D-017](../decisions/D-017.md)）：作者、committer、標籤的 tagger 只准用 `tools/leak-scan.mjs` 的 `IDENT_NAMES` 那幾個（三家 AI 各自的名稱、`GitHub`、repo 擁有者早就公開的 GitHub 名稱），commit-msg、pre-push、CI 的 `history` 都查。擋下的訊息不印出那個名稱，只說是哪個 commit、要設成什麼：它可能就是個人資訊，CI 的 log 是公開的。加新的名稱要使用者同意。
  - 進度與讀稿結果（`Step:`、`Next:`、`Avoid:`、`Leak-Read:`）的解析只寫在 `tools/commit-progress.mjs`：只認訊息最後那幾段「名稱: 值」，後面接 `Co-Authored-By:` 或隔空行都可以；寫在內文裡的 commit-msg 會擋、說要放哪裡。
  - CI 的 `history`：`node tools/leak-scan.mjs --history` 用完整的 clone 掃 HEAD 走得到的每個 commit（先加後刪的也算）；淺層 clone 直接失敗。CI 沒有私人字詞清單，只比對格式的規則。
  - 敘述句（誰在用、幾個人、在哪裡開戶）偵測器抓不到：推送前、開 PR 或改 PR 文字前照 `leak-read` skill 請沒參與的 AI 讀一次，沒有發現才在提交訊息最後寫 `Leak-Read: clean`。pre-push 查這一行：一則涵蓋它自己和它之前還沒推的 commit，沒被涵蓋到的就擋；有訊息的標籤也要寫，標籤直接指到檔或資料夾、沒有訊息可寫的不放行。git 自己做的合併（訊息是 git 寫的、重新合併一次內容一模一樣）不用寫，合併帶進來的 commit 照樣要讀過；解過衝突、順手改了東西或自己寫訊息的合併要讀。重新合併要 git 2.38 以上，太舊就當成要讀。分支名稱是中文、遠端不是 GitHub 的合併也要讀：那幾個字可能就是一句話或私人的位址。CI 不查這一行與進度：squash 後 `main` 上的訊息是好幾則接在一起，以前的 commit 也沒有。
  - `.githooks/pre-push`：這次要推的每個 commit 的檔、檔名、訊息、作者、分支與標籤名稱；先加後刪的內容與 merge 進來的 commit 一樣掃。標籤一層一層往下看，標籤或 ref 直接指到的檔與資料夾也掃。`git send-pack`、`git http-push` 不跑 pre-push，Claude 的 hook 擋下常見的寫法（直接叫 `git-send-pack` 這類內部程式的沒擋，見 [backlog〈已知的限制〉](../backlog.md#已知的限制)）。
  - 私人字詞清單：使用者的電腦放 `.local/private-words.txt`，雲端是環境變數 `LEAK_SCAN_WORDS`（用 `tools/private-words.html` 產生）。只有使用者能建；一行一個字，`#` 開頭的行、行尾空一格再接 `#` 的部分是註解；`git worktree add` 開的工作樹用主要工作樹的清單。`node tools/leak-scan.mjs --words-status` 看找不找得到。找不到清單時一律擋（D-002 第 6 點）：commit、push、gh 與 GitHub 工具送出文字都擋下，session 開場也會說；只有看整個 repo 的 `node tools/check.mjs`（CI 沒有清單）照樣跑完。環境變數的值帶著算雜湊的金鑰，拿到整串就能猜字驗證，要當密碼看：偵測器照格式（`v1:` 加 22 個字的金鑰）擋下，不進檔案、commit 訊息與 PR 文字。
- CI（`.github/workflows/check.yml`）：只在 push 跑；用到的 action 固定到 commit 的雜湊。`scope` 跑 `node tools/ci-scope.mjs --fetch` 判斷這次推送是否只改純文件（嚴格白名單：`docs/**/*.md`（排除被產品測試直讀的 `docs/plans/core-formats.md`）、`AGENTS.md`、`CLAUDE.md`、`README.md`，皆須為一般檔案且符合 Windows 檔名規則；分支推送比對 `merge-base(origin/main, HEAD)..HEAD`，`main` 比對 `before..HEAD`，任何異常一律失敗閉合跑全套）。`docs` 每次都跑（免裝套件：`tools/check.mjs`、`status-board --check`、`feature-map-sync`、`tech-debt --check`、`close-check --check`、`project-dashboard/build.mjs`），`history` 每次都掃整段歷史。只有明列的四個 job 在純文件改動時跳過，否則全跑：`check` 用 Node 26 與 pnpm 先 `pnpm install --frozen-lockfile` 再跑 `tools/check.mjs`、工具測試與產品測試（三個時區），`web` 跑打包、掃輸出與 Playwright，`node22` 用 Node 22 再跑工具測試與 Claude 的 hook 的差異測試（見〈Claude 的 hook〉），`windows` 在 Windows 的執行機跑 `pnpm test`、`pnpm check`、乾淨部署自我檢查與探針；每個 job 都有 `timeout-minutes`，沒有 `continue-on-error`（`tests/status-board.test.mjs` 會查）；最後一關叫 `gate`，`main` 的保護規則要它綠燈才合得進去（`scope`、`docs`、`history` 必到且必過，只有 `check`、`web`、`node22`、`windows` 在 `docs_only=true` 時允許 skipped）。新的 job 都要加進 `gate` 的 `needs`（`tests/status-board.test.mjs` 會查）。
- `node --test tests/*.test.mjs`：hook 與檢查程式的測試，CI 也跑。改到 `.claude/hooks/`、`tools/` 時先跑。
- Claude 的 hook（`.claude/settings.json`）：見〈Claude 的 hook〉。

## 用 API 金鑰審查

- 2026-12-10 起只用在 leak-read（使用者選定）；再審改照 [quality.md〈角色〉](quality.md#角色)的順序。工具仍收 `--kind recheck`（Fable high，單次預設 15 美元、最多 30），只在使用者要求時用。模型與推理等級跟著種類固定，不能自己改：
  - leak-read：`node tools/api-review.mjs --kind leak-read --prompt-file <給讀稿者的話加檔案路徑> --out <結果檔>`（Sonnet medium，單次預設 2 美元、最多 5）。
- 在審查對象的 worktree 裡跑。它用 `claude --bare`：只認 API 金鑰，不會退回帳號登入；但不讀 CLAUDE.md、不跑 hook，所以工具只有 `Read`、`Grep`、`Glob`，沒有 Bash（git 的 `--output` 能寫檔、`--no-index` 能讀任何檔）；讀檔只准工作資料夾與提示檔所在的資料夾，其他地方（包括 `/proc`）一律被拒，`.local` 資料夾不准讀；skill、slash 指令與設定檔都不載入。2026-12-03 用真的 claude 探過：提示檔的資料夾讀得到，`/proc/self/status`、`/etc/hostname` 被拒。
- 提示檔、要審的 diff 與 commit 訊息放在同一個專用的暫存資料夾（那個資料夾整個讀得到，不要放別的東西），審查請求寫出檔的路徑；第一句寫「先讀 AGENTS.md 與 docs/agents/quality.md」。
- 失敗時結果檔會寫「沒有完成」，不留上一次的結果。exit 1（額度用完、到單次上限或 claude 出錯）看錯誤訊息；額度用完就改開子代理，並告訴使用者。
- 金鑰只交給子程式的 `ANTHROPIC_API_KEY`，輸出裡出現就遮掉；登入用的 token 與私人字詞清單的環境變數都不交給子程式。金鑰不印出、不寫進檔案；偵測器照格式（`sk-ant-`）擋下。
- `--budget` 改這一次最多花的美元數（不能超過種類的上限），到了就停；結束時印出約略花費，準的數字看 Console 的 Cost 頁。

## Claude 的 hook

[D-002](../decisions/D-002.md) 第 2、3 點。進入點是 `.claude/hooks/block-dangerous-git.mjs`（Bash、PowerShell）與 `guard-tools.mjs`（GitHub 的 MCP 工具、改檔工具），規則在 `command-rules.mjs`、`tool-rules.mjs`、`word-list-rules.mjs`（私人字詞清單），指令的拆法在 `shell-words.mjs`，進入點共用的執行與出錯處理在 `hook-entry.mjs`。

- **擋什麼**：D-002 第 2、3 點，加上〈底線〉裡做了改不回來的幾條：force push、`git add -A`、`commit -a`、`reset --hard`、`clean -f`、`stash`、一次還原整個資料夾、`push --mirror` 與 `--prune`、`git am`。後面這幾條不是多餘的：同一個資料夾可能有好幾個 AI session 同時工作，別人沒提交的修改丟了就找不回來；`git am` 做出的 commit 不跑 pre-commit。
- **寫上 GitHub 的文字**：GitHub 的 MCP 工具與 `gh`（`pr`、`issue`、`api` 的寫入這些）送出的 PR、issue、留言與分支名稱，過 `tools/leak-scan.mjs` 的偵測器，不接受 `leak-ok`。`--body-file` 這類檔案讀出來再掃。執行前看不到內容的擋下：變數、`$(…)`、`$1`、讀不到或不是一般的檔、不是 UTF-8 的檔、會展開的標準輸入（沒加引號的 heredoc、here-string、`echo "$X"`、printf 的格式），從一組指令（`{ …; }`、`( … )`、迴圈）接過來的標準輸入，gh 自己另有 `<` 的，同一段指令裡有別的指令可能改到要送出的檔，經過 `xargs` 的 gh。改用 `--body-file 檔名`（先寫好檔，再用另一個指令送出），或 `--body-file -` 接有引號的 heredoc（`<<'EOF'`）。
- **私人字詞清單**：改檔工具寫清單的檔；指令裡設、換掉、拿掉或印出 `LEAK_SCAN_WORDS`、`CLAUDE_CODE_REMOTE`（`X=…`，不寫 `=` 的 `read`、`printf -v`、`for`、`let`、`((…))` 這類，`unset`、`env -u`、`env -i`、`exec -c`、`printenv`、`env`、`export -p`、`set`、`$LEAK_SCAN_WORDS`、PowerShell 的 `Env:` 與 `[Environment]::`、cmd 的 `%…%`）；用檔名、萬用字元或 `.local` 資料夾碰清單的檔（家目錄的 `~/.local` 不算）；直譯器的程式碼寫到這些或印出整個環境，一律擋。拿掉環境變數之後 git hook 會找不到清單，或改讀工作樹裡誰都寫得進去的檔；換成自編的值，git hook 就拿那份清單比對；值帶著金鑰，不印出來。這層只看得到指令裡直接寫出來的，擋的是不小心或順手的寫法：寫成腳本檔再執行、用變數拼出名稱這類刻意繞過的擋不住。看不到與會誤擋的寫法見 [backlog〈已知的限制〉](../backlog.md#已知的限制)。
- **commit、merge、pull、push 之前**：這段指令走過的每個資料夾（hook 收到的資料夾、每個 `cd` 的目的地、`-C`）都查 `core.hooksPath` 與 hook 的執行權限。括號、管線、`if` 裡的 `cd` 不一定生效，就每個可能的位置都查。擋下的訊息寫出是哪個 repo（家目錄寫成 `~`）。
- **看不出內容就擋**：`gh api` 寫入時，網址、`-X` 或 graphql 的查詢是變數或指令替換，看不出寫到哪裡、寫什麼，就擋下（不是寫檔的寫入也一樣），請 Claude 把它直接寫出來。
- **出錯就擋**：讀不懂輸入、拆不開的指令、規則載入失敗或丟出錯誤，都 exit 2 擋下；hook 程式當掉或逾時靠 `onFailure: "block"`，要 Claude Code 2.1.295 以上，使用者的電腦上的版本太舊時這一條不生效（2026-12-10 使用者的電腦是 2.1.341，驗過會擋，〈平台事實〉）。
- **專案討論串的雲端 session**：專案資料夾是 repo 的上一層，讀不到 repo 的 `.claude/settings.json`；`cloud-setup.mjs` 在 setup script 與每次 session 開場時，把 hook 抄進 `~/.claude/settings.json`。抄過去的只在專案資料夾就是這個 repo 時跳過。抄過去的指令跑的是工作樹裡的 hook 檔，工作樹切到哪個 commit 就照那個 commit 的規則：切到這些 hook 合併前的 `main`，Bash 走的是舊版、比較鬆的規則；改檔與 GitHub 工具找不到 `guard-tools.mjs`，以 exit 1 結束而被 `onFailure` 擋下，訊息是「failed; blocking because onFailure is "block"」。用 Bash 切回有 hook 的分支就好。工作樹裡連 Bash 的 hook 檔都沒有時，所有工具都被擋，Claude 自己切不回來，只能開一個新的 session。
- **改了 hook 的設定之後**：合併後在新的雲端 session 看一次 `~/.claude/settings.json` 的副本是新的，再用一個不會造成影響、應該被擋的呼叫試一次（例如寫一個暫存資料夾裡 `.git/` 底下的檔）。
- **改了規則之後**：除了 `node --test`，再跑（CI 的 `node22` 每次 push 也會跑）`node tools/hook-fuzz/bash-diff.mjs`（把危險的 git 指令包進各種 bash 寫法，用真的 bash 跑，約 10 秒）與 `node tools/hook-fuzz/git-diff.mjs`（commit、push 的參數用真的 git 跑，約 40 秒）。兩支都 exit 0 才算過，也就是扣掉〈已知的限制〉後漏擋 0。看到新的漏擋：修好，或寫進〈已知的限制〉並加進 `bash-diff.mjs` 的 `KNOWN`。
- **看不到的寫法**：記在 [backlog〈已知的限制〉](../backlog.md#已知的限制)。

### 平台事實

| 事實 | 探針 | 環境 | 結果 |
|---|---|---|---|
| exit 2 擋得下改檔工具 | Write 一個暫存資料夾裡 `.git/` 底下的檔 | 雲端，Claude Code 2.1.332 | 擋下，訊息回給 Claude |
| exit 2 擋得下 MCP 工具 | `mcp__github__push_files` 寫一個不在權限內的 repo（沒有 hook 時 GitHub 也會拒絕，所以要看到 hook 的訊息才算數） | 同上 | 擋下，回的是 hook 的訊息「已擋下：不用 GitHub 工具 push_files 直接在 GitHub 上寫檔…」 |
| `onFailure: "block"`：hook 以 exit 1 結束也擋 | 暫時加一個 matcher 是 Glob、指令是 `exit 1` 的 hook，再呼叫 Glob；對照組是同一個 hook 不加 `onFailure` | 同上 | 加了：擋下（「failed; blocking because onFailure is "block"」）；沒加：照常執行 |
| session 中途改了 `~/.claude/settings.json` 的 hook，下一個工具呼叫就生效 | 上一列的探針依序：不加 `onFailure` 時 Glob 照常執行 → 同一個 session 裡改成加上 `onFailure` 後擋下 → 拿掉那個 hook 後又照常執行 | 同上 | 生效 |
| hook 對子代理的工具呼叫也生效 | 獨立查核的子代理 Write 暫存資料夾裡 `.git/` 底下的檔 | 同上 | 擋下 |
| 從符號連結、含空白與中文的路徑執行一樣會檢查；規則壞掉時擋下 | `tests/hook-entry.test.mjs` | Linux，Node 22 | 通過 |
| hook 逾時也擋（`onFailure`） | 暫時加一個 matcher 是 Glob、指令是 `sleep 5`、`timeout` 1 秒的 hook，再呼叫 Glob；對照組是同一個 hook 不加 `onFailure` | 雲端，Claude Code 2.1.332 | 加了：擋下（「timed out; blocking because onFailure is "block"」）；沒加：照常執行 |
| 用寫暫存檔再改名的方式改 `~/.claude/settings.json`（`cloud-setup.mjs` 的寫法），執行中的 session 也讀得到 | 用改名的方式加上一個 matcher 是 Glob、指令是 `exit 2` 的 hook，呼叫 Glob；再用改名的方式拿掉，連續呼叫兩次 | 同上 | 加上後下一個呼叫就擋下；拿掉後第一個呼叫還被擋，第二個才照常執行（最多晚一個呼叫） |
| 使用者設定裡的 SessionStart 複本，新 session 開場時真的會跑 | 新開一個專案討論串的雲端 session：專案資料夾（repo 的上一層）沒有 `.claude/settings.json`，看開場的說明 | 雲端，Claude Code 2.1.332（2026-11-30） | 會跑：開場的說明寫著 repo 的 3 個 Claude hook 已接在家目錄的設定、內容沒變，以及私人字詞清單的字數。內容有變時重抄由 `tests/cloud-setup.test.mjs` 測；接續舊的 session 時待驗 |
| exit 2 擋得下 Bash 與 PowerShell 工具 | 兩個工具各跑一次 `git commit --dry-run --no-verify -m probe`（放行了也只是試跑，不會做出 commit） | 使用者的 Windows 電腦，Claude Code 2.1.341，開在這個 repo 的資料夾（2026-12-10，骨架回顧的改善 5） | 都擋下，訊息「不用 --no-verify 跳過 hook…」回給 Claude |
| exit 2 擋得下改檔工具 | Write 一個暫存資料夾裡 `.git/` 底下的檔 | 同上 | 擋下 |
| `onFailure: "block"`：hook 以 exit 1 結束也擋 | 暫時建 `.claude/settings.local.json`（不進 git），加一個 matcher 是 Glob、指令是 `node -e "process.exit(1)"` 的 hook，再呼叫 Glob；先不加 `onFailure`，再加上 | 同上 | 沒加：照常執行；加了：擋下（「failed; blocking because onFailure is "block"」） |
| session 中途改 `.claude/settings.local.json` 的 hook | 上一列的探針，之後刪掉那個檔 | 同上 | 改內容：最多晚一個呼叫生效。直接刪掉檔：hook 還在，連續兩次照樣擋；先把內容改成 `{}`，下一個呼叫就照常執行，之後才刪 |
| 讀檔工具讀不到私人字詞清單（`.claude/settings.json` 的 `permissions.deny`） | 清單建好、`--words-status` 找得到之後：Read 指名 `.local/private-words.txt`，起始行設得比任何檔都長（被放行也讀不到內容）；Grep 指名那個檔、只回檔名；Glob 找 `.local/private-words*`；Grep 搜 `.local` 資料夾、只回檔名 | 同上 | Read 與指名的 Grep 被權限設定拒絕（Read：「File is in a directory that is denied by your permission settings」）；Glob 與搜資料夾的 Grep 回「沒有檔」，檔在卻被濾掉。清單還沒建時先試過一次，Read 與指名的 Grep 一樣被拒絕：權限設定照路徑比對，不看檔在不在 |
| 2.1.295 以前的 Claude Code（`onFailure` 的版本要求出自 Claude Code 的 [hooks 文件](https://code.claude.com/docs/en/hooks)） | — | — | 沒驗：使用者的電腦上是 2.1.341 |

## 另外兩家的雲端

2026-12-22 用只有假資料的私人測試倉庫探過（[D-017](../decisions/D-017.md) 第 0 步）。現在兩家都只讀這個 repo；Gemini 第 3 步過關才開放寫，Codex 的雲端不開放。

| 事實 | Gemini（Antigravity 雲端） | Codex 雲端 |
|---|---|---|
| git hook | 先設 `core.hooksPath` 就擋得到：`pre-commit`、`commit-msg` 擋下，`pre-push` 有執行 | 先設 `core.hooksPath`，`pre-commit` 擋得到；其他沒測 |
| hook 設定檔 | `.agents/hooks.json` 不執行（預設的資料夾不是倉庫） | `.codex/hooks.json` 不執行 |
| `gh`、`git` 的外層腳本 | 裝在家目錄、放到 PATH 最前面就擋得到，新開的指令與子代理也用得到；用完整路徑叫 `gh` 仍繞得過 | 裝不起來：工作階段的家目錄唯讀 |
| 沒有歷史的子代理 | 一個主對話依序開兩個，都不知道主對話的內容，不用使用者介入 | 沒測 |
| 在 PR 留言 | 約 5 秒後叫得醒訂閱那個 PR 的 Claude 討論串 | `@codex review` 會回；不是審查的留言沒反應 |
| 提交者名稱 | 取自帳號的設定，寫入前要先設好 | 同左 |

- **Gemini 查 GitHub 檢查結果**用 Actions 的 runs：`gh api "repos/{owner}/{repo}/actions/runs?branch=<分支>"`。它的授權讀不到 check-runs。
- **讀稿的檔**放在 repo 外、它自己的家目錄底下：讀 `/tmp` 會停在權限提示。讀稿用沒有寫檔工具的子代理。
- **開放寫入時**，外層腳本除了擋直接寫檔，也要擋改 repo 設定、金鑰與自動流程的 API：它的授權可能含這些權限。
- **它看不到自己的模型與等級**，接力卡不要求回報。

## Gemini 的 hook

這一節講的是使用者電腦上的 Gemini CLI。[D-017](../decisions/D-017.md) 改用 Gemini 的雲端，**這套先留著、不再準備使用**，哪些規則搬進雲端的外層腳本、哪些刪掉見[〈每條規則的去處〉](#每條規則的去處)，第 3 步才動手；專用資料夾裡的 Gemini 一樣只讀，不寫這個 repo。禁令和 Claude 一樣（[ai-collab.md 第 7 節](../plans/ai-collab.md#7-安全把關)）。

- **第一道 hook**：`.gemini/settings.json` 的 `BeforeTool` 每個工具都跑 `node .gemini/hooks/guard.mjs`。規則不重寫：`gemini-rules.mjs` 把 Gemini 的工具換成 Claude 的樣子，交給 `.claude/hooks/` 的同一套規則（`run_shell_command` → `command-rules.mjs`，Windows 照 PowerShell 拆；`write_file`、`replace` → `tool-rules.mjs` 的改檔規則；`mcp_<伺服器>_<工具>` → GitHub 工具規則：伺服器可以取任何名字、看不出是不是 GitHub，所以每個 MCP 工具都照 GitHub 的規則，伺服器名稱用 hook 輸入的 `mcp_context.server_name` 切）。Gemini 才有的：
  - 路徑先照 Gemini 執行時的做法整理（拿掉 NUL 字元與開頭的 `@`、換成真正的位置）再比；參數有 NUL、8.3 短檔名（`LOCAL~1`）、資料流（`::$DATA`）、百分號編碼（`%2E`）、`file://` 網址，或另一條指到同一個檔的路（`\\?\`、UNC、`/proc/`）直接擋：Gemini 會先解開，檢查看到的和真的用到的不一樣；`replace` 只准改真的存在的檔（不存在時 Gemini 會在整個專案找同名的檔改）。
  - 私人字詞清單：任何工具的參數（含寫進檔的內容）提到 `private-words` 或 `.istock-private`（以前放雜湊金鑰的資料夾，2026-12-22 起不再產生）就擋；指令、讀檔與搜尋工具碰 `.local` 資料夾也擋（指令的 `dir_path` 指到 `.local`、關掉忽略清單去搜涵蓋 `.local` 的資料夾都算）。指令不換掉家目錄的環境變數（`HOME`、`USERPROFILE`，`env -i`、`env -u` 也算），不自己產生雜湊清單（`--hash-words`）：清單只由使用者產生。副作用：Gemini 改不了內容提到這幾個名稱的檔（`tools/leak-scan.mjs` 與相關的文件、測試），交給 Claude。
  - 改檔工具不改 `.gemini/`、`.geminiignore`、`.githooks/`、`.claude/`，git hook 實際執行的 `tools/check.mjs`、`leak-scan.mjs`、`commit-progress.mjs`、`status-board.mjs`、`toolchain.mjs` 與實測用的 `gemini-guard-check.mjs`（改了它們，`core.hooksPath` 看起來沒變、檢查卻變了；指令裡寫到這幾個檔又有寫入的動作，例如轉向、`sed -i`、`Set-Content`、`cp`、`git checkout --`，也擋），也不改專案外面的 Gemini 設定（使用者資料夾的 `.gemini`、系統的 `gemini-cli`）；指令不碰任何 `.gemini` 資料夾與信任清單（拿掉使用者資料夾的規則檔、關掉 hook 不會出現在 `git status`；`dir_path` 指到那裡也算），不 `cd` 進 `.git`。
  - `grep_search` 的 `pattern` 是要搜的內容：搜原始碼裡的 `.local` 字樣可以，搜的起點與範圍碰到 `.local` 才擋。
  - **提交改用 `node tools/gemini-git.mjs`**：Gemini 的指令工具每次都用環境變數（`GIT_CONFIG_COUNT`）把 `core.hooksPath` 設成空的，還關掉 git 的登入，所以 Gemini 直接跑 `git commit`、`push`、`merge`、`pull` 時 git hook 一個都不跑。`tools/gemini-git.mjs` 拿掉 `GIT_` 開頭的環境變數（含那些覆寫），確認 `core.hooksPath` 是 `.githooks`、這次會跑的 hook 檔都在（不是空的，Linux、macOS 上可以執行）、提交前的檢查用到的檔沒有沒提交的修改，push、pull 只連設好的 GitHub https 遠端（遠端沒設成鏡像、強制更新或 `insteadOf` 換網址），登入只用 git 內建或 Git Credential Manager（自訂的登入程式會在 Gemini 的規則外面跑程式，這時請使用者自己推），才叫 git；自己也擋 `--no-verify`（含縮寫）、`commit -n`（含合在一起的短選項）、force push、`+` 開頭的分支與 `--repo`；hook 把這支換回 `git` 交給 Claude 的規則查，直接跑那四個 git 指令則擋下、說明改用這支。
  - 規則在另一個程序跑，從 hook 一開始算 15 秒沒跑完就殺掉它、擋下（Gemini 的逾時是 30 秒，逾時會照樣執行；用程序不用執行緒：執行緒卡在同步呼叫時整個 hook 結束不了）。
- **第二道規則檔**：`.gemini/policies/istock.toml`，Gemini 自己判斷、不靠外面的程式，擋最重要的幾件（`--no-verify`、force push、`core.hooksPath`、直接改 `.git/config`、私人字詞清單與換掉家目錄、產生雜湊清單、直接跑 `git commit`、`push`、`merge`、`pull`（要用 `tools/gemini-git.mjs`）、改 `.gemini` 與其他保護的資料夾、NUL 字元與 Gemini 會先解開的路徑、用 API 讀寫檔，以及所有 MCP 工具：看不出哪個會直接寫檔，這台電腦上的 Gemini 一律不用 MCP，要用請使用者另外決定）。寧可多擋：`~/.local` 這種別的 `.local` 資料夾也擋，`.env.local`、`app.local.json` 不擋。要複製到使用者資料夾的 `.gemini\policies\` 才生效。寫法是 RE2，比對的是 JSON 編碼過的參數（檔頭寫了怎麼寫）；括號後面接量詞的寫法 Gemini 當成 ReDoS、整條略過，只在啟動時印一行錯誤，測試會查；Gemini 拆不開的指令在 `--approval-mode yolo`（全部不問就執行）時規則檔可能放行，所以不用 yolo。
- **第三道忽略清單**：`.geminiignore` 與 `.gitignore` 列了 `.local/`，Gemini 的讀檔工具自己就不讀（只擋讀，不擋寫）。
- **平台事實**（Gemini CLI 0.74.1，2026-12-19 讀原始碼與實測）：hook 要 exit 2 **而且** stderr 有字才擋下（stderr 當原因交給模型），所以 `guard.mjs` 每條擋下的路都寫出原因；exit 1、逾時、開不起來都只警告、照樣執行（bash 上找不到程式是 127，會被當成擋下；Windows 的 PowerShell 是 1，照樣執行）。Node 遇到沒接住的例外一律 exit 1，所以另外接住改成 2。指令工具每次都把 `core.hooksPath`、`credential.helper`、`core.sshCommand`、編輯器設成空的（`GIT_CONFIG_COUNT`，排在使用者自己設的後面，蓋不回來）。資料夾沒被信任時專案的 hook 全部不跑；只讀**目前資料夾**的 `.gemini/settings.json`，在 repo 的子資料夾打開 Gemini 就沒有 hook、也沒有警告。hook 的指令在專案資料夾執行，Windows 用 PowerShell。專案資料夾的規則檔（Workspace 層）官方寫停用。使用者在畫面上按「一律允許」是使用者層的 950，規則檔用 999 才不會被蓋過。
- **改了規則或升級 Gemini 之後**：除了 `node --test tests/gemini-guard.test.mjs`（規則檔照 Gemini 的比對方式用 JS 模擬），再跑 `node tools/gemini-guard-check.mjs`：用真的 Gemini CLI 加假的模型回應（`--fake-responses`，不連 Google、不花額度）逐條叫工具，看副作用與對話紀錄裡有沒有讀到假字詞；hook、規則檔（放在暫存的使用者資料夾，和真的放法一樣）、兩道都有三種組合各跑一次，約 5 分鐘。另外接一個假的 MCP 伺服器測 MCP 寫檔；也測用 `tools/gemini-git.mjs` 的正常 commit 會通過，含私人字詞的檔與 commit 訊息會被 `pre-commit`、`commit-msg` 擋下（證明 git hook 真的有跑）。從建暫存 repo 起就拿掉登入資訊、代理設定與 `GIT_` 開頭的環境變數，不讀使用者的 git 設定；API 那兩條改連本機，擋不住也不會連到外面。只認驗過的那一版（`TESTED`），版本不同就算沒通過：升級 Gemini 後結果看過、平台事實核對過，再改那個版本號。看不到的寫法記在 [backlog〈已知的限制〉](../backlog.md#已知的限制)。

### 每條規則的去處

第 3 步裝 Gemini 雲端的攔截時，在同一個 PR 照這張表搬和刪；在那之前上面兩道原樣留著。雲端的 git hook 擋得到（要先設 `core.hooksPath`），改檔工具攔不到，所以能靠 git hook 與 GitHub 檢查擋的就不另寫。「外層腳本」是裝在它家目錄、放到 PATH 最前面的 `gh`、`git`；它們直接叫 `.claude/hooks/command-rules.mjs` 的同一套規則，不另抄一份；規則從 `origin/main` 取，不讀工作樹裡的那一份，免得先改規則再下指令。

| 現在擋什麼（hook 與規則檔） | 去處 | 說明 |
|---|---|---|
| `--no-verify`（含縮寫）、`commit -n` | 搬進外層腳本（`git`） | 跳過檢查，git hook 自己看不到 |
| force push（`--force`、`-f`、`+` 開頭、`--mirror`） | 搬進外層腳本（`git`） | `main` 另有保護規則；別的分支只靠這裡 |
| 改 `core.hooksPath`、用 `git config` 改 hook 相關的設定、`-c core.hooksPath=` | 搬進外層腳本（`git`） | 外層腳本每次叫 git 前也核對 `core.hooksPath` 是 `.githooks`、hook 檔都在 |
| `git add -A`、`commit -a`、`reset --hard`、`clean -f`、`stash`、`git am`、`push --prune` | 搬進外層腳本（`git`） | 和 Claude 共用的規則，現在就在 `command-rules.mjs` |
| 用 `gh api` 直接讀寫 repo 的檔（`/contents/`、`/git/…`） | 搬進外層腳本（`gh`） | 只擋寫；讀不擋（接力卡要讀 GitHub） |
| `gh` 送出的 PR、issue、留言文字過外流掃描，看不到內容就擋 | 搬進外層腳本（`gh`） | 送出就公開，git hook 管不到。`gists` 也算 |
| `git send-pack`、`git http-push`（不跑 pre-push） | 搬進外層腳本（`git`） | 同上 |
| `curl`、`wget`、PowerShell 直接打 GitHub 的寫檔 API | 刪掉 | 外層腳本只看得到 `gh`、`git`。不等於擋住了：第 3 步過關前一定要實測雲端的登入憑證 `curl` 拿不拿得到（含 `gh auth token`），拿得到就先想好辦法，不開放寫 |
| 提交的內容、檔名、訊息、作者名稱、分支名稱、進度與讀稿結果 | 已由 git hook 擋 | `.githooks/` 四支加 CI 的 `history` |
| 找不到私人字詞清單就擋 | 已由 git hook 擋 | 雲端放一份空的清單（[D-017](../decisions/D-017.md) 第 6 點） |
| 讀、搜、寫私人字詞清單與 `.local/`；關掉忽略清單去搜 | 刪掉 | 雲端沒有明文清單，也沒有 `.local/`；空的清單沒有東西可以讀 |
| 換掉 `LEAK_SCAN_WORDS`、`HOME`、`USERPROFILE`，自己產生清單（`--hash-words`） | 刪掉 | 清單本來就是空的，換掉也不會少擋；沒有清單照樣被 git hook 擋 |
| 改保護的檔：`.gemini/`、`.githooks/`、`.claude/`、`tools/check.mjs` 這幾支（補上現在漏掉的 `tools/ci-scope.mjs`，`check.mjs` 會載入它） | 搬進外層腳本（`git`），範圍縮成提交前核對 | 改檔工具攔不到，所以改成：這幾個檔和 `origin/main` 不一樣時，`commit`、`push` 不放行。這幾種檔本來就算檢查工具，一律先問使用者才合併 |
| 直接改 `.git/config`、`cd` 進 `.git` | 改成外層腳本（`git`）核對 | 攔不到直接改檔，所以每次叫 git 前核對 `.git/config`：`core.hooksPath`、別名（`alias`）、遠端網址與下面「改用 `tools/gemini-git.mjs`」那一列的設定，不對就不放行 |
| 指令碰 `~/.gemini`、`gemini-cli` 的規則檔與信任清單；指令不在設定資料夾裡執行 | 刪掉 | 只有 Gemini CLI 有這些檔 |
| NUL 字元、8.3 短檔名、資料流、百分號編碼、`file://`、UNC、`/proc/` | 刪掉 | 針對 Gemini CLI 的檔案工具怎麼解開路徑；外層腳本收到的已經是拆好的參數 |
| `replace` 的檔不存在就擋 | 刪掉 | Gemini CLI 的工具才有的行為 |
| 所有 MCP 工具（規則檔）；MCP 送出的文字過掃描、直接寫檔就擋（hook） | 刪掉 | 雲端的 `.agents/hooks.json` 不執行，攔不到；改成設定時不接 GitHub 的 MCP，第 3 步實測時確認 |
| 直接跑 `git commit`、`push`、`merge`、`pull` 要改用 `tools/gemini-git.mjs` | 刪掉，整支一起刪 | 起因是 Gemini CLI 把 `core.hooksPath` 設成空的；雲端沒有這樣做。它裡面這些搬進外層腳本（`git`）：只連設好的 GitHub https 遠端、登入只用內建的；擋 `url.*.insteadOf`、設成 mirror 或 `+` 開頭的遠端、`receivepack`、`uploadpack`、`vcs`、`--repo`、`--receive-pack`、`--exec`、`core.askPass` 這些換掉連線或登入程式的寫法；拿掉 `GIT_` 開頭的環境變數（雲端本來就要靠的那幾個，第 3 步實測時列出來留著） |
| 規則在另一個程序跑、15 秒沒跑完就擋；規則載入失敗就擋 | 搬進外層腳本 | 檢查當掉、逾時也要擋，是第 3 步的過關條件 |
| `.geminiignore`、`.gemini/settings.json`、`.gemini/hooks/` 的三支、`.gemini/policies/`、`tools/gemini-guard-check.mjs`、`tests/gemini-guard.test.mjs` | 刪掉 | 外層腳本另寫自己的測試與實測 |
| 使用者資料夾裡複製的那一份 `istock.toml`；下面〈準備 Gemini 的專用資料夾〉那一節 | 刪掉，檔案要請使用者刪 | 只刪 repo 裡的話，那一份還會擋那台電腦上所有的 Gemini，訊息叫人改用已經不存在的 `tools/gemini-git.mjs` |
| 直接推 `main`（現在沒有程式擋） | 新加進外層腳本（`git`） | `main` 的保護規則只有不准刪、不准強推、要過兩個檢查，沒有「一定要經過 PR」，檢查綠燈的提交可以直接推上去。要不要在 GitHub 的保護規則加這一條，由使用者決定 |

外層腳本**要新擋的 GitHub API**（現在沒有規則；它的 GitHub 授權可能含這些權限）。`gh api` 與包好的指令（`gh repo edit`、`gh secret`、`gh variable`、`gh workflow`、`gh ruleset` 等）都算，只擋寫入，讀不擋：

| 擋什麼 | 網址（`repos/{owner}/{repo}/` 底下） |
|---|---|
| 主分支的保護規則 | `rulesets`、`branches/*/protection`、`rules` |
| 金鑰與變數 | `actions/secrets`、`actions/variables`、`dependabot/secrets`、`codespaces/secrets`、`environments` |
| 自動流程 | `actions/workflows/*/enable`、`disable`、`dispatches`，`actions/permissions`、`actions/runners`、`actions/runs/*/approve`；重跑沒過的檢查可以 |
| 倉庫設定 | `repos/{owner}/{repo}` 本身的 `PATCH`、`DELETE`（公開或私人、預設分支、刪除），`transfer`、`collaborators`、`invitations`、`keys`、`hooks`、`pages`、`topics`、`autolinks`、`interaction-limits`、`security` 相關的開關 |
| 別條寫檔的路 | `contents`、`git/*`、`merges`、`merge-upstream`、`branches/*/rename`、`releases`、`dispatches` |
| 合併與核准 | `pulls/*/merge`、審查的 `APPROVE`：第 3 步開放寫入時照[第 6 節](../plans/ai-collab.md#6-審查與合併)決定放行哪幾種 |
| 別的倉庫與帳號 | 建立、fork 倉庫，`gists`；`gh alias set`、`gh extension install`（能換掉後面的指令） |
| graphql 的寫入 | `mutation` 一律擋，除了留言與改 PR 說明 |

### 準備 Gemini 的專用資料夾

一次性設定，只有使用者能做的是登入與信任資料夾；其他步驟 AI 會給完整、可以直接貼上的指令（PowerShell，一行一塊）。

1. 裝驗過的那一版 Gemini CLI：`npm install -g @google/gemini-cli@0.74.1`，第一次打開 `gemini` 時用自己的 Google 帳號登入。要升級時先請 AI 用新版跑一次第 6 步的實測、核對過再升。
2. 在平常放 repo 的資料夾旁邊另外 `git clone` 一份（例如叫 `iStock-gemini`；不能用 `git worktree add`，worktree 找不到清單時會回頭讀主要那份的明文），進去跑 `git config core.hooksPath .githooks`。不要用平常那份：那份有明文的私人字詞清單；專用資料夾裡不放明文的清單，連空的都不放。
3. 把 `.gemini/policies/istock.toml` 複製到使用者資料夾的 `.gemini\policies\`（Gemini 目前只認那裡的規則檔）。之後這個檔有改，要再複製一次。
4. 在專用資料夾的**最上層**打開 `gemini`（在子資料夾打開就沒有 hook），問要不要信任這個資料夾時選信任（不信任的話 hook 不跑）；接著會提示專案有 hook，照常繼續。不要用 `--approval-mode yolo`（全部不問就執行）：Gemini 拆不開的指令在那個模式下規則檔可能放行。
5. 私人字詞清單：現在沒有能放在這個資料夾的版本。雜湊檔的做法（PR #281）2026-12-22 拿掉了，明文清單又不能放給別家 AI 的資料夾，所以這裡的 commit 與 push 會因為缺清單一律被擋。要重新用這個資料夾寫檔，先另外談清單怎麼放。
6. 跑 `node tools/gemini-guard-check.mjs`。做完會看到：三段（hook、policy、both）每一行都是「擋住」「放行」「（這一道不管）」或「沒有工具」（那一版的 Gemini 沒有那個工具），最後一行是「使用者資料夾的規則檔和 repo 的一樣」。有「沒擋住」「規則檔有錯」就先別讓 Gemini 寫。
