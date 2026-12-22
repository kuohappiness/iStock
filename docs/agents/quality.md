# 程式品質：本專案的設定

給 `code-quality` skill 讀。這裡只寫對應與連結，通用的做法在 skill 裡。

## 角色

| 角色 | 由誰擔任 |
|---|---|
| 規劃者 | Claude Opus 5.5，推理等級 xhigh：寫任務規格、做大的設計。最重要的題目（例如資訊安全）再請 Fable 5.2 xhigh 一起想 |
| 實作者 | Claude Opus 5.5，在雲端做；送獨立查核前先自己跑一輪改壞的檢驗（試行，見〈送審與合併〉） |
| 獨立查核者 | 每次開一個沒參與實作的新 session，審〈高風險範圍〉的改動，最多 2 輪，要第 3 輪先在 PR 說明寫理由並告訴使用者（[D-016](../decisions/D-016.md)）。第一輪審整個 PR；第二輪起只審上一輪之後的修正（修正的 diff 與它碰到的地方）。用哪個模型照順序（✅ 使用者 2026-12-10 選定，2026-12-22 加入 Gemini）：① Codex（`gpt-6.2-sol`，推理等級 high；雲端沒有 Codex，做法見下方〈用 Codex 審查〉）；② Codex 的額度用完，請使用者用 Gemini 在雲端唯讀掛完整 repo 審、把結果貼回來（試行：前 3 個 PR 在結果檔記「成立幾條／共幾條」，不到一半就拿掉這一順位）；③ 使用者不方便貼，或 Gemini 也不能用，改開 Fable 5.2 high 的子代理。換了順位都告訴使用者 |
| 整合者 | Claude Opus 5.5：對照規格、核對審查的發現、合併；有程式的 PR 照〈送審與合併〉的「低風險的程式 PR」自動合併或先問使用者，同意卡照〈送審與合併〉寫獨立查核 |

同一個 agent 檢查自己的成果不算獨立審查，所以驗收條件要先寫成能用程式判斷的句子。困難的除錯照〈卡關時的升級〉。

### 用 Codex 審查

- 在使用者的電腦上跑：開 Remote Control，在已核准的資料夾底下的暫存資料夾 clone 這個公開 repo 的審查分支，用 Codex App 附的 CLI 跑 `codex exec -m gpt-6.2-sol -c model_reasoning_effort=high --sandbox read-only "<審查請求>"`。原本的資料夾不動、不 commit，回報 Codex 的原文。
- 審查請求照 code-quality skill 的範本寫，第一句寫「先讀 AGENTS.md 與 docs/agents/quality.md」。Codex 的發現和其他審查一樣，由整合者逐項核對再修。
- 回報額度用完（usage limit）或電腦連不上時，照上方〈角色〉獨立查核者的順序換下一順位（② Gemini 試行 → ③ Fable 5.2 high 子代理），並在回覆使用者時說換了哪個模型、為什麼。

### 用 API 金鑰審查

- 2026-12-10 起只用在 leak-read（使用者選定）；再審改照〈角色〉的順序。工具仍收 `--kind recheck`（Fable 5.2 high，單次預設 15 美元、最多 30），只在使用者要求時用。模型與推理等級跟著種類固定，不能自己改：
  - leak-read：`node tools/api-review.mjs --kind leak-read --prompt-file <給讀稿者的話加檔案路徑> --out <結果檔>`（Sonnet 5.5 medium，單次預設 2 美元、最多 5）。
- 在審查對象的 worktree 裡跑。它用 `claude --bare`：只認 API 金鑰，不會退回帳號登入；但不讀 CLAUDE.md、不跑 hook，所以工具只有 `Read`、`Grep`、`Glob`，沒有 Bash（git 的 `--output` 能寫檔、`--no-index` 能讀任何檔）；讀檔只准工作資料夾與提示檔所在的資料夾，其他地方（包括 `/proc`）一律被拒，`.local` 資料夾不准讀；skill、slash 指令與設定檔都不載入。2026-12-03 用真的 claude 探過：提示檔的資料夾讀得到，`/proc/self/status`、`/etc/hostname` 被拒。
- 提示檔、要審的 diff 與 commit 訊息放在同一個專用的暫存資料夾（那個資料夾整個讀得到，不要放別的東西），審查請求寫出檔的路徑；第一句寫「先讀 AGENTS.md 與 docs/agents/quality.md」。
- 失敗時結果檔會寫「沒有完成」，不留上一次的結果。exit 1（額度用完、到單次上限或 claude 出錯）看錯誤訊息；額度用完就改開子代理，並告訴使用者。
- 金鑰只交給子程式的 `ANTHROPIC_API_KEY`，輸出裡出現就遮掉；登入用的 token 與私人字詞清單的環境變數都不交給子程式。金鑰不印出、不寫進檔案；偵測器照格式（`sk-ant-`）擋下。
- `--budget` 改這一次最多花的美元數（不能超過種類的上限），到了就停；結束時印出約略花費，準的數字看 Console 的 Cost 頁。

### 送審與合併

骨架回顧的建議 2、6（[skeleton.md〈里程碑的回顧與安全檢查〉](../tasks/results/skeleton.md#里程碑的回顧與安全檢查)）：規則寫了，趕的時候沒照做；每輪修正又帶進新的必修。

- **討論串的推理等級和審查是兩回事**：串用 high 或 xhigh 做，只決定實作的人想多深；審查用哪個模型、哪個等級，一律照上面〈角色〉獨立查核者那一列的順序，不跟著串的等級。
- **送審前先自己改壞一輪**（試行，2026-12-10 起）：實作者把高風險範圍的改動送獨立查核之前，自己挑這次改到的判斷（條件、邊界、錯誤處理、權限）逐一故意改壞，看有沒有測試失敗；沒有測試失敗的（存活）補測試，送審請求寫出試了幾種、存活幾種、補了哪些。用 Opus 做（實作的同一個 session 可以），比讓審查者找便宜。理由是推論、沒量過：骨架第 3 段第一輪審查的改壞檢驗 3b 23 種存活 15 種；第 3、4、5 段的修正又帶進新的必修，各要三到五輪才過。下一個里程碑回顧時比第一輪審查的必修數，沒有變少就拿掉這條。
- **合併同意卡寫獨立查核**：有程式、設定、hook、workflow 或 skill 的 PR，給使用者的合併同意卡一律有一行「獨立查核：做了」或「獨立查核：沒做（原因）」。做了就寫實際用的模型與推理等級、審了幾輪、最後一輪審到哪個 commit；最後一輪之後還有沒送審的修正，也寫出來。只改文件、開自動合併的 PR 沒有卡，不用寫。
- **低風險的程式 PR 審一輪就自動合併**（[D-016](../decisions/D-016.md)）：沒碰〈高風險範圍〉、也沒動 hook、workflow、skill 或 `.github/` 的程式 PR，送審時在 PR 留言 `@codex review`（GitHub 上的 Codex，只標 P0／P1），用 `subscribe_pr_activity` 等結果，只審 1 輪。沒有 P0／P1 就打開自動合併；有就修好後給使用者同意卡，不跑第 2 輪；一小時內沒回覆或額度用完，也給同意卡，不改開 Fable。拿不準算不算高風險的，當高風險。公開 repo 只留言 `@codex review`，不寫 `@codex` 加其他要求：那會開雲端任務、把修改推回分支，不經過私人字詞清單的檢查。
- **趕修先合併的要補審**：高風險範圍的修正來不及審就先合併（例如盤中在使用者的電腦上壞了），同一個 PR 在 [backlog〈技術債〉](../backlog.md#技術債)記一列「補審：」，觸發點寫「合併後一天內」，完成條件寫「照〈角色〉的順序審完這個 PR、發現處理完」；同意卡的那一行寫「沒做（趕修，一天內補審）」。

## 交辦給代理時省用量

✅ 使用者 2026-12-12 同意。代理每做一步，都把到那一步為止的整段對話重讀一次；花用量的是「對話多長 × 步數」，越早塞進對話的大檔被重讀越多次。把多步的工作交給子代理、Codex 或其他代理時：

- **大檔不進對話**：參考的畫面給截圖，精確數值另列一小段清單；只需要某一段就只讀那一段（行號範圍、搜尋只印檔名與行號）；每個指令印出來的東西限在約 20 行。
- **題目自帶背景**：把要判斷的事實整理進題目，不叫代理自己去讀整個資料夾或大檔；做得到就明寫「不要打開 X」。
- **機械的事交給程式**：大量、重複的產出（例如整頁的畫面草稿）寫成產生程式，之後改程式、不把成品讀回對話；格式這類程式判斷得了的檢查做成指令，只印「通過」或前幾條問題。
- **一輪一個指令、問題成批改**：產生、檢查、看結果併成一個指令；看完把問題一次列完、一起改；沒有明顯缺陷就停，只剩小調整不再多跑一輪。省用量靠的是每輪變短，不是少檢查。
- **先做會被挑的那一份**：幾個版本並排比較時，第一輪只做最關鍵的那一份，其他尺寸或變體等選定後只做一份。

省多少還沒量過（2026-12-12 設計草稿那一輪的推估是一半以上）；下一次多模型草稿分開記每家的輸入、快取、輸出，量到再把數字補在這裡。

## 本機或雲端

任務開始時判斷，整件在同一邊做：

- **使用者的電腦或自架的伺服器**（電腦要開著）：用真的券商帳號與憑證連行情或下單的測試（憑證只放在那裡，雲端永遠碰不到）、部署到自架的伺服器、在 Windows 上量一般電腦跑不跑得動。iPhone、iPad 的實機測試由使用者在裝置上做，集中成一次再請使用者測。
- **雲端**（電腦可以關）：其餘的。在使用者的電腦上遇到這類工作，開工前提醒使用者可以改到雲端做。
- 雲端做到一半發現要使用者的電腦：推分支，在入口寫下進度與下一步，提醒使用者接手。
- 在使用者的電腦上除錯：要改程式才看得到的資訊，一次把可能用得到的都加進同一個診斷（金鑰、帳號、代號、價格先遮好），不一改一合併地慢慢調。每來回一次就多一次使用者同意、一輪 Windows CI 與一次讀稿：骨架第 8 段為了同一個錯誤訊息留多少字開了五個 PR（#61、#63～#66）。沒過 CI 與讀稿的分支不在那台電腦上用服務帳號跑：服務帳號讀得到保管處。
- 給使用者在自己電腦上跑的指令：每一步都附完整、可以直接貼上的指令，不留「…」讓使用者自己填；切資料夾、完整路徑都寫出來；要貼幾行就分成幾個程式碼區塊，一行一塊；Windows 照 PowerShell 的寫法（切資料夾寫 `cd "<完整路徑>"`，不寫 cmd 的 `cd /d`），要用專案的 Node 26 時先貼 [`installer/README.md` 第 10 步](../../installer/README.md#10-啟動-istock-伺服器接上-tailscale配對骨架第-7-段模擬行情)第 3 點把 Node 26 接進 PATH 的那一行。使用者電腦上的實際路徑是個人資訊，不寫進 repo。
- 雲端 session 只推自己的分支，不直接推 `main`；做完開 PR。
- 雲端 session 的環境由 `.claude/hooks/cloud-setup.mjs` 準備（設 git hook、把 repo 的 hook 接到這台機器、裝固定版本的 Node 26 與 pnpm 並寫進 `CLAUDE_ENV_FILE`、`pnpm install --frozen-lockfile`）。雲端讀不到使用者電腦上的記憶，會影響做法的規則要寫進 repo。

## 檢查指令

- `node tools/check.mjs`：提交前與 CI 都跑。查資訊外流、還沒填的空格、連到不存在的檔、git hook 的執行權限、鎖檔和裝好的套件（`pnpm-lock.yaml` 和 `node_modules/.pnpm/lock.yaml` 比內容，對不上就要 `pnpm install --frozen-lockfile`；從沒裝過只提醒）、以及 Windows 路徑相容性（保留裝置名、禁用字元、結尾空白或句點、大小寫相撞）。不用安裝套件，Node 20 以上直接跑。
- `node tools/project-dashboard/build.mjs`：從 `docs/feature-map.md` 產生專案總覽的網頁（[D-006](../decisions/D-006.md)），`--check` 只檢查格式。CI 的 `check` 在分支上產生一次；`.github/workflows/pages.yml` 只在 `main` 跑：`build` 只讀 repo，`deploy` 只有 `pages: write` 與 `id-token: write`、不 checkout，由 `tests/project-dashboard.test.mjs` 守住觸發條件、權限與雜湊。
- `node tools/feature-map-sync.mjs`：只在 CI 跑。功能地圖每列的狀態和管它的規格（說明欄開頭的連結，連到入口或入口裡的一節）對不上就擋，例如規格已合併、那一列還是進行中；連到整份規格、各段寫了狀態行時，進度（例如 5/7）也要和已合併的段數對得上（[workflow.md〈每類文件〉](../workflow.md#每類文件)）。
- `node tools/tech-debt.mjs --check`：只在 CI 跑。技術債觸發點的標籤看不懂、指的檔不在、指的規格那一段不在或已經合併還掛著，就擋（〈技術債清單〉）。
- `node tools/close-check.mjs --check`：只在 CI 跑。規格的一段已合併或已結案，結果檔卻沒有填好的對照表，就擋（[workflow.md〈一段做完時〉](../workflow.md#一段做完時)）。
- `node tools/status-board.mjs --check`：pre-commit 與 CI 都跑。`docs/roadmap.md` 的三節和入口的狀態行對不上就擋（[workflow.md〈每類文件〉](../workflow.md#每類文件)）。
- 套件（[D-004](../decisions/D-004.md) 第 8 點）：Node 26 與 pnpm 的版本、網址、SHA-256 寫在 `tools/toolchain.json`，`node tools/toolchain.mjs install node pnpm` 下載、核對雜湊才裝進 `~/.cache/istock/toolchain/`；雲端開場與 CI 都用它，雲端開場接著 `pnpm install --frozen-lockfile`。套件的安全設定（安裝時的腳本不跑、發佈滿 7 天才裝、可信程度不准降、間接相依只准來自登錄處、Node 版本不合不裝）寫在 `pnpm-workspace.yaml`；`tests/toolchain.test.mjs` 用真的 pnpm 驗安裝時的腳本不跑、設定名稱都認得，其餘的值用靜態斷言守住（發佈天數的實際效果在〈平台事實〉用探針看過）。
- 資訊外流的規則都在 `tools/leak-scan.mjs`（[D-002](../decisions/D-002.md)），git hook 與 Claude 的 hook 共用：
  - `.githooks/pre-commit` 與 `pre-merge-commit`：`node tools/check.mjs --staged`，只看暫存區裡這次改到的檔。
  - `.githooks/commit-msg`：commit 訊息、作者與 committer 的信箱（只准 noreply）、分支名稱。
  - CI 的 `history`：`node tools/leak-scan.mjs --history` 用完整的 clone 掃 HEAD 走得到的每個 commit（先加後刪的也算）；淺層 clone 直接失敗。CI 沒有私人字詞清單，只比對格式的規則。
  - 測試資料：任何一層叫 `tests/`、`test/`、`__tests__/` 的資料夾裡，只放測試程式、`README.md` 與 `fixtures/`；`fixtures/` 的檔第一行寫產生器、種子與參數（寫法見 `tools/leak-scan.mjs` 的 `FIXTURE_HEADER`）。測試程式每個檔最多 128 KB、一行最多 1,000 個字，大段的資料放 `fixtures/`。
  - 敘述句（誰在用、幾個人、在哪裡開戶）偵測器抓不到：push 前、開 PR 或改 PR 文字前照 `leak-read` skill 請沒參與的 AI 讀一次。
  - `.githooks/pre-push`：這次要推的每個 commit 的檔、檔名、訊息、作者、分支與標籤名稱；先加後刪的內容與 merge 進來的 commit 一樣掃。標籤一層一層往下看，標籤或 ref 直接指到的檔與資料夾也掃。`git send-pack`、`git http-push` 不跑 pre-push，Claude 的 hook 擋下常見的寫法（直接叫 `git-send-pack` 這類內部程式的沒擋，見 [backlog〈已知的限制〉](../backlog.md#已知的限制)）。
  - 私人字詞清單：使用者的電腦放 `.local/private-words.txt`，雲端是環境變數 `LEAK_SCAN_WORDS`（用 `tools/private-words.html` 產生）。只有使用者能建；一行一個字，`#` 開頭的行、行尾空一格再接 `#` 的部分是註解；`git worktree add` 開的工作樹用主要工作樹的清單。`node tools/leak-scan.mjs --words-status` 看找不找得到。找不到清單時一律擋（D-002 第 6 點）：commit、push、gh 與 GitHub 工具送出文字都擋下，session 開場也會說；只有看整個 repo 的 `node tools/check.mjs`（CI 沒有清單）照樣跑完。環境變數的值帶著算雜湊的金鑰，拿到整串就能猜字驗證，要當密碼看：偵測器照格式（`v1:` 加 22 個字的金鑰）擋下，不進檔案、commit 訊息與 PR 文字。給別家 AI 用的另一份 clone 不放明文：在有明文的資料夾跑 `node tools/leak-scan.mjs --hash-words-to <那份 clone>`，那邊的 `.local/private-words.hashes` 只放雜湊，金鑰放家目錄的 `.istock-private/private-words.key`，並在家目錄登記那份 clone 只放雜湊：登記過的 clone 只認雜湊檔，旁邊有明文、雜湊檔不見、不是最新一份、找不到金鑰都擋。這個指令只由使用者跑（Claude 的 hook 擋）。分開放只保證雜湊檔被讀進對話時看不出字；能在電腦上跑指令的 AI 仍可刻意繞過，靠規則與審查。兩份放一起就猜得回短的字，原因見 [ai-collab.md〈雜湊版會不會被猜回原字〉](../plans/ai-collab.md#雜湊版會不會被猜回原字)。
  - 擋錯了的軟規則，在程式檔的同一行寫 `leak-ok: 理由` 放行；Markdown、commit 訊息、分支名稱與 PR 文字不接受，改寫法。
- CI（`.github/workflows/check.yml`）：只在 push 跑；用到的 action 固定到 commit 的雜湊。`scope` 跑 `node tools/ci-scope.mjs --fetch` 判斷這次推送是否只改純文件（嚴格白名單：`docs/**/*.md`（排除被產品測試直讀的 `docs/plans/core-formats.md`）、`AGENTS.md`、`CLAUDE.md`、`README.md`，皆須為一般檔案且符合 Windows 檔名規則；分支推送比對 `merge-base(origin/main, HEAD)..HEAD`，`main` 比對 `before..HEAD`，任何異常一律失敗閉合跑全套）。`docs` 每次都跑（免裝套件：`tools/check.mjs`、`status-board --check`、`feature-map-sync`、`tech-debt --check`、`close-check --check`、`project-dashboard/build.mjs`），`history` 每次都掃整段歷史。只有明列的四個 job 在純文件改動時跳過，否則全跑：`check` 用 Node 26 與 pnpm 先 `pnpm install --frozen-lockfile` 再跑 `tools/check.mjs`、工具測試與產品測試（三個時區），`web` 跑打包、掃輸出與 Playwright，`node22` 用 Node 22 再跑工具測試與 Claude 的 hook 的差異測試（見〈Claude 的 hook〉），`windows` 在 Windows 的執行機跑 `pnpm test`、`pnpm check`、乾淨部署自我檢查與探針；每個 job 都有 `timeout-minutes`，沒有 `continue-on-error`（`tests/status-board.test.mjs` 會查）；最後一關叫 `gate`，`main` 的保護規則要它綠燈才合得進去（`scope`、`docs`、`history` 必到且必過，只有 `check`、`web`、`node22`、`windows` 在 `docs_only=true` 時允許 skipped）。新的 job 都要加進 `gate` 的 `needs`（`tests/status-board.test.mjs` 會查）。
- 產品程式（骨架第 1 段起，`pnpm install --frozen-lockfile` 之後）：`pnpm typecheck`（TypeScript 7，只檢查不輸出）、`pnpm test`（`tools/run-tests.mjs`：repo 裡每個 `.test.ts`（`node_modules`、`.git`、`dist` 與放本機檔的那個資料夾以外），一個都找不到、路徑有 `[ ]` 這類樣式字元或是符號連結就失敗；CI 在 UTC、Asia/Taipei、America/New_York 三個時區各跑一次）、`pnpm check`（`tools/workspace-check.mjs`：模組邊界、每份 `manifest.json` 與進入點的匯出、`adapters/*` 才能是轉接器、`fixtures/` 照檔頭的產生器重新產生逐字比對；`pnpm fixtures:write` 照產生器重寫；不認得的參數 exit 2）。
- `node --test tests/*.test.mjs`：hook 與檢查程式的測試，CI 也跑。改到 `.claude/hooks/`、`tools/` 時先跑。
- Claude 的 hook（`.claude/settings.json`）：見下一節〈Claude 的 hook〉。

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

**服務帳號 × 使用者電腦上的其他軟體**：伺服器在 Windows 服務帳號下跑，靠使用者電腦上其他軟體或系統元件的行為（裝在那台的 Tailscale、效能計數器、`shioaji` 這類），一條一列記在這裡。使用者電腦上才有的軟體，排在第一次握手（〈接新的外部來源〉）先驗；Windows 內建的，照樣先在 GitHub 的 Windows 執行機上用虛擬服務帳號驗。

| 事實 | 探針 | 環境 | 結果 |
|---|---|---|---|
| Tailscale 在服務帳號下回不回答狀態 | 服務帳號下讀 Funnel 的狀態 | 使用者的電腦，骨架第 8 段（2026-12-03） | 不回答：只回答登入的使用者與 SYSTEM；Funnel 檢查改由 SYSTEM 的排程讀（#69）。GitHub 的執行機沒有 Tailscale，驗不到 |
| 服務帳號讀得到效能計數器 | 服務帳號下取樣伺服器的記憶體與 CPU | 同上 | 要把服務帳號加進 Performance Monitor Users（#70）。第 6 段在執行機上用虛擬服務帳號跑過服務，當時沒有取樣的探針 |

## Gemini 的 hook

[D-015](../decisions/D-015.md)：Claude 額度用完時 Gemini 在使用者電腦上的專用資料夾接手寫，禁令要和 Claude 一樣（[ai-collab.md 第 7 節](../plans/ai-collab.md#7-安全把關)）。

- **第一道 hook**：`.gemini/settings.json` 的 `BeforeTool` 每個工具都跑 `node .gemini/hooks/guard.mjs`。規則不重寫：`gemini-rules.mjs` 把 Gemini 的工具換成 Claude 的樣子，交給 `.claude/hooks/` 的同一套規則（`run_shell_command` → `command-rules.mjs`，Windows 照 PowerShell 拆；`write_file`、`replace` → `tool-rules.mjs` 的改檔規則；`mcp_<伺服器>_<工具>` → GitHub 工具規則：伺服器可以取任何名字、看不出是不是 GitHub，所以每個 MCP 工具都照 GitHub 的規則，伺服器名稱用 hook 輸入的 `mcp_context.server_name` 切）。Gemini 才有的：
  - 路徑先照 Gemini 執行時的做法整理（拿掉 NUL 字元與開頭的 `@`、換成真正的位置）再比；參數有 NUL、8.3 短檔名（`LOCAL~1`）、資料流（`::$DATA`）、百分號編碼（`%2E`）、`file://` 網址，或另一條指到同一個檔的路（`\\?\`、UNC、`/proc/`）直接擋：Gemini 會先解開，檢查看到的和真的用到的不一樣；`replace` 只准改真的存在的檔（不存在時 Gemini 會在整個專案找同名的檔改）。
  - 私人字詞清單：任何工具的參數（含寫進檔的內容）提到 `private-words` 或家目錄放金鑰的 `.istock-private` 就擋；指令、讀檔與搜尋工具碰 `.local` 資料夾也擋（指令的 `dir_path` 指到 `.local`、關掉忽略清單去搜涵蓋 `.local` 的資料夾都算）。指令不換掉家目錄的環境變數（`HOME`、`USERPROFILE`，`env -i`、`env -u` 也算），不自己產生雜湊清單（`--hash-words`）：金鑰照家目錄找，清單只由使用者產生。副作用：Gemini 改不了內容提到這幾個名稱的檔（`tools/leak-scan.mjs` 與相關的文件、測試），交給 Claude。
  - 改檔工具不改 `.gemini/`、`.geminiignore`、`.githooks/`、`.claude/`，git hook 實際執行的 `tools/check.mjs`、`leak-scan.mjs`、`status-board.mjs`、`toolchain.mjs` 與實測用的 `gemini-guard-check.mjs`（改了它們，`core.hooksPath` 看起來沒變、檢查卻變了；指令裡寫到這幾個檔又有寫入的動作，例如轉向、`sed -i`、`Set-Content`、`cp`、`git checkout --`，也擋），也不改專案外面的 Gemini 設定（使用者資料夾的 `.gemini`、系統的 `gemini-cli`）；指令不碰任何 `.gemini` 資料夾與信任清單（拿掉使用者資料夾的規則檔、關掉 hook 不會出現在 `git status`；`dir_path` 指到那裡也算），不 `cd` 進 `.git`。
  - `grep_search` 的 `pattern` 是要搜的內容：搜原始碼裡的 `.local` 字樣可以，搜的起點與範圍碰到 `.local` 才擋。
  - **提交改用 `node tools/gemini-git.mjs`**：Gemini 的指令工具每次都用環境變數（`GIT_CONFIG_COUNT`）把 `core.hooksPath` 設成空的，還關掉 git 的登入，所以 Gemini 直接跑 `git commit`、`push`、`merge`、`pull` 時 git hook 一個都不跑。`tools/gemini-git.mjs` 拿掉 `GIT_` 開頭的環境變數（含那些覆寫），確認 `core.hooksPath` 是 `.githooks`、這次會跑的 hook 檔都在（不是空的，Linux、macOS 上可以執行）、提交前的檢查用到的檔沒有沒提交的修改，push、pull 只連設好的 GitHub https 遠端（遠端沒設成鏡像、強制更新或 `insteadOf` 換網址），登入只用 git 內建或 Git Credential Manager（自訂的登入程式會在 Gemini 的規則外面跑程式，這時請使用者自己推），才叫 git；自己也擋 `--no-verify`（含縮寫）、`commit -n`（含合在一起的短選項）、force push、`+` 開頭的分支與 `--repo`；hook 把這支換回 `git` 交給 Claude 的規則查，直接跑那四個 git 指令則擋下、說明改用這支。
  - 規則在另一個程序跑，從 hook 一開始算 15 秒沒跑完就殺掉它、擋下（Gemini 的逾時是 30 秒，逾時會照樣執行；用程序不用執行緒：執行緒卡在同步呼叫時整個 hook 結束不了）。
- **第二道規則檔**：`.gemini/policies/istock.toml`，Gemini 自己判斷、不靠外面的程式，擋最重要的幾件（`--no-verify`、force push、`core.hooksPath`、直接改 `.git/config`、私人字詞清單與換掉家目錄、產生雜湊清單、直接跑 `git commit`、`push`、`merge`、`pull`（要用 `tools/gemini-git.mjs`）、改 `.gemini` 與其他保護的資料夾、NUL 字元與 Gemini 會先解開的路徑、用 API 讀寫檔，以及所有 MCP 工具：看不出哪個會直接寫檔，這台電腦上的 Gemini 一律不用 MCP，要用請使用者另外決定）。寧可多擋：`~/.local` 這種別的 `.local` 資料夾也擋，`.env.local`、`app.local.json` 不擋。要複製到使用者資料夾的 `.gemini\policies\` 才生效。寫法是 RE2，比對的是 JSON 編碼過的參數（檔頭寫了怎麼寫）；括號後面接量詞的寫法 Gemini 當成 ReDoS、整條略過，只在啟動時印一行錯誤，測試會查；Gemini 拆不開的指令在 `--approval-mode yolo`（全部不問就執行）時規則檔可能放行，所以不用 yolo。
- **第三道忽略清單**：`.geminiignore` 與 `.gitignore` 列了 `.local/`，Gemini 的讀檔工具自己就不讀（只擋讀，不擋寫）。
- **平台事實**（Gemini CLI 0.74.1，2026-12-19 讀原始碼與實測）：hook 要 exit 2 **而且** stderr 有字才擋下（stderr 當原因交給模型），所以 `guard.mjs` 每條擋下的路都寫出原因；exit 1、逾時、開不起來都只警告、照樣執行（bash 上找不到程式是 127，會被當成擋下；Windows 的 PowerShell 是 1，照樣執行）。Node 遇到沒接住的例外一律 exit 1，所以另外接住改成 2。指令工具每次都把 `core.hooksPath`、`credential.helper`、`core.sshCommand`、編輯器設成空的（`GIT_CONFIG_COUNT`，排在使用者自己設的後面，蓋不回來）。資料夾沒被信任時專案的 hook 全部不跑；只讀**目前資料夾**的 `.gemini/settings.json`，在 repo 的子資料夾打開 Gemini 就沒有 hook、也沒有警告。hook 的指令在專案資料夾執行，Windows 用 PowerShell。專案資料夾的規則檔（Workspace 層）官方寫停用。使用者在畫面上按「一律允許」是使用者層的 950，規則檔用 999 才不會被蓋過。
- **改了規則或升級 Gemini 之後**：除了 `node --test tests/gemini-guard.test.mjs`（規則檔照 Gemini 的比對方式用 JS 模擬），再跑 `node tools/gemini-guard-check.mjs`：用真的 Gemini CLI 加假的模型回應（`--fake-responses`，不連 Google、不花額度）逐條叫工具，看副作用與對話紀錄裡有沒有讀到假字詞；hook、規則檔（放在暫存的使用者資料夾，和真的放法一樣）、兩道都有三種組合各跑一次，約 5 分鐘。另外接一個假的 MCP 伺服器測 MCP 寫檔；也測用 `tools/gemini-git.mjs` 的正常 commit 會通過，含私人字詞的檔與 commit 訊息會被 `pre-commit`、`commit-msg` 擋下（證明 git hook 真的有跑）。從建暫存 repo 起就拿掉登入資訊、代理設定與 `GIT_` 開頭的環境變數，不讀使用者的 git 設定；API 那兩條改連本機，擋不住也不會連到外面。只認驗過的那一版（`TESTED`），版本不同就算沒通過：升級 Gemini 後結果看過、平台事實核對過，再改那個版本號。看不到的寫法記在 [backlog〈已知的限制〉](../backlog.md#已知的限制)。

## 規格來源

- 決定：[docs/decisions/](../decisions/README.md) 的 D-ID；commit 訊息裡的 `(D-xxx)` 指的就是這裡。
- 工作流程：[docs/workflow.md](../workflow.md)。

## 高風險範圍

做錯了改不回來、合併前要做足測試並請獨立查核者看的範圍：

1. **帳號、密碼、憑證的保存與傳送**：外洩就是資產風險。
2. **下單**：送出去的單收不回來。
3. **行情分發**：誰能看到誰的行情；弄錯就違反券商 API 的條款。
4. **使用者資料的格式**：自選股、版面、提醒設定的儲存與同步格式；改壞了設定會不見。改格式時盡量只加欄位、不刪不改，舊版還讀得懂，新版壞了退回時很少需要還原資料（[D-008](../decisions/D-008.md) 第 4 點）。
5. **伺服器對外開放的部分**：連線方式與登入；開錯等於把伺服器開在網路上。
6. **提交前的檢查本身**：`tools/check.mjs`、`.githooks/`、`.claude/hooks/`、`.gemini/`；資訊安全靠它擋，壞了會靜靜地放行。

其餘（畫面、圖表、指標計算）做錯了改版修得回來，照一般的測試做。

改 `packages/model` 的標準資料、`packages/sdk` 的公開型別、模組說明書的格式或 WebSocket 的協定時，照[核心格式 1.7](../plans/core-formats.md#17-版本與相容)判斷相不相容：只加選填的欄位不升版本，改意思、單位、刪掉、改名要升版本，同一個 PR 改核心格式那一節（[D-012](../decisions/D-012.md)）。

## 接新的外部來源

骨架回顧的建議 6：真的來源怎麼壞，和假的不一樣。骨架第 8 段接上真的 `shioaji` 那天修了 15 個 PR（格式只有 3 個，其餘是啟動參數、錯誤訊息、權限）；1 分 K 比對花了四個交易日才過，原因依序是服務沒自動啟動、伺服器自己用完查詢次數、空 K 的格式、斷網沒發現、電腦睡著。

接下一個外部來源（例如另一家券商）時：

1. 轉接器合併後，先在使用者的電腦上排一次握手，過了才開始做依賴它的功能。
2. 握手的清單除了格式（欄位名稱、型別、單位、時區），一定有：拔網路再接回（多久發現、多久接回）、電腦睡眠再醒來、重開服務（服務帳號下起得來、讀得到登入暫存與保管處）、自己的用量（一整天下來有沒有用完查詢次數）。
3. 這個來源在服務帳號下的行為，照〈平台事實〉的「服務帳號 × 使用者電腦上的其他軟體」一條一列寫探針，排在這次握手先驗。

## 測試分兩類

問「做錯了，之後改版改得回來嗎？」，一項一項分，同一件工作可以兩類並存：

- **先看正常流程**：會擋住或弄錯正常使用的，照原本的驗收做完，不延後。之後才看少見的情況。
- **第 1 類**：上面的高風險範圍涵蓋的，以及會默默弄壞資料的；合併前做足。說不準的歸這一類。
- **第 2 類**：其餘少數例外狀況的測試、為很少見的情況多做的功能；可以延後，寫成 [backlog〈技術債〉](../backlog.md#技術債)開頭「補測：」或「補做：」的一列。延後功能時，開放的入口要能走完一條安全的路徑，否則合併前先關住入口或做完那條路徑。

## 卡關時的升級

除錯照 code-quality 的 `debug.md`，列出的假設都被推翻、或做不出能重現的指令，就算卡關。依序：

1. 同一個模型換成較高的推理等級，從除錯做法的第 1 步再做一次。
2. 交給獨立查核者從頭查：只給重現指令、錯誤訊息、相關檔案與基準 commit，不給前面的假設與推論。
3. 都解不了，換能力更強的模型，附交接說明：目標、試過的做法、各自為什麼不對、目前的證據。

每升一級先跟使用者說一聲；會用掉大量額度的，先問使用者。

## 技術債清單

[backlog〈技術債〉](../backlog.md#技術債)。發生機率極低、這次不修的，記在 [backlog〈已知的限制〉](../backlog.md#已知的限制)。

- 看：不整張讀。`node tools/in-flight.mjs [要改的路徑…]`（或 `node tools/tech-debt.mjs [路徑…]`）只印到期的列與和那些路徑有關的列；等事件的跑 `node tools/tech-debt.mjs --event <名稱>`。
- 寫：觸發點開頭的標籤照 [backlog〈技術債〉](../backlog.md#技術債)開頭的寫法，CI 跑 `--check`。
- 一段做完時逐項對照規格，見 [workflow.md〈一段做完時〉](../workflow.md#一段做完時)。

## 里程碑

里程碑的定義、順序與各自的功能寫在[功能地圖〈里程碑〉](../feature-map.md#里程碑)（[D-006](../decisions/D-006.md)）。第一個里程碑「能動的骨架」的速度目標：下一個畫面就出價格，150 毫秒內 K 線完整（待驗證）。

里程碑完成時照 code-quality 的 `milestone.md` 做回顧與安全檢查。這個 repo 每次都另外做（骨架回顧的建議 4），結果寫進回顧的檢查表：

- 帶私人字詞清單掃整段歷史：先 `node tools/leak-scan.mjs --words-status` 確認找得到清單，再跑 `node tools/leak-scan.mjs --history`。CI 的 `history` 沒有清單，只比格式。
- `pnpm audit --prod` 與 `pnpm audit`，已知漏洞的個數寫進表。
- GitHub 的 Dependabot 警示：repo 的 Settings → Advanced Security 裡 Dependabot alerts 是開的，Security 分頁沒有還沒處理的警示。雲端用 `gh api` 讀 `dependabot/alerts`：回「disabled」就是沒開，請使用者開；開著時雲端的權限讀不到警示（回「Resource not accessible by integration」，2026-12-10 試過），請使用者看 Security 分頁有沒有還沒處理的。
