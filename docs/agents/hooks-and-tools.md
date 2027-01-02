# hook 與工具維運

改 `tools/`、`.githooks/`、`.claude/hooks/`、`.github/`，或檢查出了問題要查原因時才讀。寫產品程式要守的在 [quality.md](quality.md)。

## 檢查工具的細節

什麼時候跑哪一個見 [quality.md〈檢查指令〉](quality.md#檢查指令)；這裡是每個工具查什麼、怎麼查。

- `node tools/check.mjs`：提交前與 CI 都跑。查資訊外流、還沒填的空格、連到不存在的檔、git hook 的執行權限、鎖檔和裝好的套件（`pnpm-lock.yaml` 和 `node_modules/.pnpm/lock.yaml` 比內容，對不上就要 `pnpm install --frozen-lockfile`；從沒裝過只提醒）、Windows 路徑相容性（保留裝置名、禁用字元、結尾空白或句點、大小寫相撞）、以及最上層的資料夾有沒有寫進 [workflow.md〈資料夾總表〉](../workflow.md#資料夾總表)（漏寫的只看最上層；表裡寫了、repo 裡卻沒有的資料夾也擋）。不用安裝套件，Node 20 以上直接跑。
- `node tools/project-dashboard/build.mjs`：從 `docs/feature-map.md` 產生專案總覽的網頁（[D-006](../decisions/D-006.md)），`--check` 只檢查格式。CI 的 `check` 在分支上產生一次；`.github/workflows/pages.yml` 只在 `main` 跑：`build` 只讀 repo，`deploy` 只有 `pages: write` 與 `id-token: write`、不 checkout，由 `tests/project-dashboard.test.mjs` 守住觸發條件、權限與雜湊。
- `node tools/feature-map-sync.mjs`：只在 CI 跑。功能地圖每列的狀態和管它的規格（說明欄開頭的連結，連到入口或入口裡的一節）對不上就擋，例如規格已合併、那一列還是進行中；連到整份規格、各段寫了狀態行時，進度（例如 5/7）也要和已合併的段數對得上（[workflow.md〈每類文件〉](../workflow.md#每類文件)）。
- `node tools/doc-tree.mjs --check`：只在 CI 跑。子文件和主文件沒有互相連結就擋（[workflow.md〈連結〉](../workflow.md#連結)）；不加 `--check` 印出整棵樹。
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
- CI（`.github/workflows/check.yml`）：只在 push 跑；用到的 action 固定到 commit 的雜湊。`scope` 跑 `node tools/ci-scope.mjs --fetch` 判斷這次推送是否只改純文件（嚴格白名單：`docs/**/*.md`（排除被產品測試直讀的 `docs/plans/core-formats.md`）、`AGENTS.md`、`CLAUDE.md`、`README.md`，皆須為一般檔案且符合 Windows 檔名規則；分支推送比對 `merge-base(origin/main, HEAD)..HEAD`，`main` 比對 `before..HEAD`，任何異常一律失敗閉合跑全套）。`docs` 每次都跑（免裝套件：`tools/check.mjs`、`status-board --check`、`feature-map-sync`、`tech-debt --check`、`close-check --check`、`project-dashboard/build.mjs`），`history` 每次都掃整段歷史。只有明列的七個 job 在純文件改動時跳過，否則全跑：`check` 用 Node 26 與 pnpm 先 `pnpm install --frozen-lockfile` 再跑 `tools/check.mjs`、工具測試、型別檢查與 `pnpm check`，`test` 跑 `pnpm test`（三個時區各一台），`web` 跑打包、掃輸出與 Playwright（測試檔分成 5 份、一份一台），`node22` 用 Node 22 再跑工具測試與 Claude 的 hook 的差異測試（見〈Claude 的 hook〉），`linux-host` 跑 `tools/linux-host-check.mjs`（真的 Docker 上照 `installer/linux/compose.yml` 裝一次，`install` 查權限、停得乾淨、當掉會回來，`update` 查更新、壞掉的新版會換回來；分兩台，約 2～5 分鐘），`windows-test` 在 Windows 的執行機跑 `pnpm test`，`windows` 也在 Windows 跑 `pnpm check`、只有 Windows 跑得到的工具測試、乾淨部署自我檢查與探針；每個 job 都有 `timeout-minutes`，沒有 `continue-on-error`（`tests/status-board.test.mjs` 會查）；最後一關叫 `gate`，`main` 的保護規則要它綠燈才合得進去（`scope`、`docs`、`history` 必到且必過，只有明列的那七個在 `docs_only=true` 時允許 skipped）。新的 job 都要加進 `gate` 的 `needs`（`tests/status-board.test.mjs` 會查）。
- `web` 太慢時：在 `check.yml` 的 `shard` 接著往下寫（`[1, 2, 3, 4, 5, 6]`）就多分一份，共幾份由 GitHub 算、守護測試會查有沒有漏號。不要提高同一台機器上同時跑的檔數：一次跑 3 個檔時有測試沒過（2026-12-26 試過，`tools/run-tests.mjs` 開頭）。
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

2026-12-22 用只有假資料的私人測試倉庫探過（[D-017](../decisions/D-017.md) 第 0 步）。Gemini 的寫入現在暫停（[現在到哪一步](../plans/ai-collab.md#現在到哪一步)），Codex 的雲端不開放。

| 事實 | Gemini（Antigravity 雲端） | Codex 雲端 |
|---|---|---|
| git hook | 先設 `core.hooksPath` 就擋得到：`pre-commit`、`commit-msg` 擋下，`pre-push` 有執行 | 先設 `core.hooksPath`，`pre-commit` 擋得到；其他沒測 |
| hook 設定檔 | `.agents/hooks.json` 不執行（預設的資料夾不是倉庫） | `.codex/hooks.json` 不執行 |
| 開新對話 | 每次都是全新的環境：家目錄裝過的、repo 的 git 設定都不在，`main` 重新抓一份 | 沒測 |
| `gh`、`git` 的外層腳本 | 裝在家目錄、放到 PATH 最前面就擋得到，新開的指令與子代理也用得到；用完整路徑叫 `gh` 仍繞得過 | 裝不起來：工作階段的家目錄唯讀 |
| 沒有歷史的子代理 | 一個主對話依序開兩個，都不知道主對話的內容，不用使用者介入 | 沒測 |
| 在 PR 留言 | 約 5 秒後叫得醒訂閱那個 PR 的 Claude 討論串 | `@codex review` 會回；不是審查的留言沒反應 |
| 提交者名稱 | 取自帳號的設定，寫入前要先設好 | 同左 |

- **Gemini 查 GitHub 檢查結果**用 Actions 的 runs：`gh api "repos/{owner}/{repo}/actions/runs?branch=<分支>"`。它的授權讀不到 check-runs。
- **讀稿的檔**放在 repo 外、它自己的家目錄底下：讀 `/tmp` 會停在權限提示。讀稿用沒有寫檔工具的子代理。
- **它的授權可能改得動 repo 設定、金鑰與自動流程**，所以外層腳本的 `gh` 只放行列出來的寫入（[下面](#gemini-雲端的外層腳本)）。
- **它看不到自己的模型與等級**，接力卡不要求回報。

## Gemini 雲端的外層腳本

Gemini 的雲端不執行 hook 設定檔，git hook 又看不到 `--no-verify`、force push 與 `gh`，所以在它的家目錄裝小腳本 `git`、`gh`、`curl`、`wget`，放在 PATH 最前面：先檢查，過了才叫真的那一支。程式在 `tools/cloud-guard/`，測試是 `tests/cloud-guard.test.mjs`。**裝好不等於開放寫入**：開放與否看 [ai-collab.md〈現在到哪一步〉](../plans/ai-collab.md#現在到哪一步)。

**每個新對話都要重裝**，因為環境是全新的。`.agents/environment.json` 請 Antigravity 在對話開始時自動跑安裝（[Remote Agents 文件](https://antigravity.google/docs/remote-agents)；2026-12-23 在測試倉庫實測：新對話一開始就裝好、在用）；沒跑成時，接力卡與 git hook 會說要裝。

| 要做什麼 | 指令 | 做完會看到 |
|---|---|---|
| 裝，或 `main` 的規則更新後重裝 | `node tools/cloud-guard/install.mjs` | 「裝好了」、規則取自哪個版本；開新的指令後 `command -v git gh` 都指到 `.istock-guard/bin` |
| 看有沒有在用 | `node tools/cloud-guard/install.mjs --status` | 「在用」 |
| 移除 | `node tools/cloud-guard/install.mjs --remove` | 「拿掉了」；開場檔裡加的那一行也拿掉 |

- **安裝做的事**：規則從 `origin/main` 取出來放進 `~/.istock-guard/app/`；在 shell 開場檔（`.bashrc`、`.profile`）最前面加一行 PATH；這個 repo 設 `core.hooksPath`、提交者名稱 `Gemini` 與 GitHub 的 noreply 信箱；記下這個環境本來就有的登入與代理設定（只記編號，不記值），之後多出來的才擋。重跑不重記；環境本來的設定真的換了，先移除再裝。
- **沒裝就擋**：`pre-commit`、`commit-msg`、`pre-push` 與接力卡都查。外層腳本叫真的 git 時帶一個記號，git hook 看不到記號就擋，所以用完整路徑叫 git 也過不了 commit 與 push。認環境時不去猜「這是哪一家的雲端」，反過來只放過已知不用的：Claude（有自己的 hook）、GitHub Actions、Windows、Mac；其他 Linux 一律要裝。猜錯時會多擋，不會漏擋。
- **沒裝好做的 commit，GitHub 上會紅燈**：`commit-msg` 檢查過了會在訊息最後加一行 `Hook-Check: passed`；committer 是 Gemini、Codex 或 repo 擁有者的名稱（沒裝好時 Gemini 用的就是它）卻沒有這一行，`pre-push` 與 CI 的 `history` 都擋。Claude、GitHub 網頁上做的、git 自己做的合併與 revert、別人寫的 cherry-pick 不用；解過衝突的合併要。擋的是不小心，故意自己寫上那一行擋不住。
- **規則不另抄**：先交給 `.claude/hooks/command-rules.mjs`（和 Claude 的 hook 同一套，含送到 GitHub 的文字過外流掃描），`tools/cloud-guard/rules.mjs` 只加它沒有的（下表）。規則用 `origin/main` 的，不讀工作樹裡的；`main` 更新過、或家目錄那一份被改過，commit 與 push 會先要求重裝。
- **真的 `gh` 也是一層包裝**：Gemini 雲端的 `gh` 會再從 PATH 找下一個 `gh`，git 的登入程式也是它。所以叫真的 `gh` 時把外層腳本從 PATH 拿掉，不然會互相叫個不停（2026-12-23 實測遇到，推送卡住）；`gh` 自己叫的 git 不給記號，要 commit、push 會被 git hook 擋。
- **開 PR 要寫 `--head <分支>`**：Gemini 的雲端只抓 `main` 一個分支，推上去之後 `gh pr create` 還是認不出自己的分支，會說要先推送（2026-12-23 實測遇到）。
- **檢查出錯就擋**：規則在另一個程序跑，當掉、15 秒沒跑完、載入失敗、結果讀不懂都不放行。實測用的 `ISTOCK_GUARD_FAULT=crash`（或 `hang`）會讓檢查故意壞掉，只會多擋。
- **擋下的訊息**寫原因與怎麼做，不印被擋的內容，也不印設定的值（可能有憑證）。
- **合併、自動合併、核准全擋**；長期開放寫入時照[第 6 節](../plans/ai-collab.md#6-審查與合併)再決定放行哪幾種。

### 每條規則的去處

| 擋什麼 | 誰擋 |
|---|---|
| 跳過檢查、force push、改 hook 的設定、`git add -A` 這類整批的、`reset --hard`、不跑 pre-push 的推法；`gh` 送出的 PR、issue、留言文字含私人內容，或看不到內容 | 外層腳本，用和 Claude 共用的規則 |
| 直接推 `main`（寫出來的、從目前分支推出來的、`--all`、看不出對象的） | 外層腳本（`git`），加 GitHub 的保護規則：2026-12-23 起 `main` 一定要經過 PR（`.github/ruleset-main.json`） |
| 換掉連線對象或登入程式（遠端不是 GitHub 的 https、`insteadOf`、`credential.helper`、`core.sshCommand`、代理、`GIT_` 變數、`--repo`、`--receive-pack`） | 外層腳本（`git`），push、pull、fetch 前核對；安裝時就有的放行，關掉憑證檢查、mirror、強制更新的設定一律不放行 |
| 從 git 裡再跑別的指令（別名、`rebase --exec`、`submodule foreach`、`bisect run`）、印出登入憑證 | 外層腳本（`git`）。`gh auth git-credential` 只有 git 自己來問才放行 |
| 改保護的檔：`.githooks/`、`.claude/`、`.agents/`、`tools/cloud-guard/`、git hook 會執行的檢查程式 | 外層腳本（`git`）：和 `origin/main` 不一樣時，commit、push 不放行（改檔工具本身攔不到）。清單是 `rules.mjs` 的 `PROTECTED` |
| 用 `gh` 改倉庫設定、保護規則、金鑰、自動流程、直接寫檔、合併、核准、建倉庫、裝擴充、設別名、graphql 的寫入 | 外層腳本（`gh`）：**寫入只放行列出來的**（開 PR 與 issue、改說明、留言、標籤與指派、審查意見、重跑檢查），其他一律擋，GitHub 新出的功能也擋得到。讀不擋，除了印出登入憑證 |
| 提交的內容、檔名、訊息、作者名稱、分支名稱、進度與讀稿結果；找不到私人字詞清單 | git hook（`.githooks/`）加 CI 的 `history`；雲端放一份空的清單（[D-017](../decisions/D-017.md) 第 6 點） |
| 用 `curl`、`wget` 寫 GitHub 的 API；網址或參數放在看不到的地方（`-K`、`--variable`、`wget -i`、`wget -e`） | 外層腳本。抓網頁、讀 GitHub 照樣能用 |
| 自己寫的程式直接打 GitHub 的 API、用完整路徑叫 `gh` 或 `curl`、用完整路徑叫 git 又跳過檢查；還沒裝時跳過檢查 | **擋不住**，見 [backlog〈已知的限制〉](../backlog.md#已知的限制) |
| MCP 工具 | 攔不到；Gemini 的雲端不接 GitHub 的 MCP |

Gemini CLI 不再使用，原本的 `.gemini/` 防護與 `tools/gemini-git.mjs` 已經刪掉。
