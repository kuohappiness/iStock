# 程式品質：本專案的設定

給 `code-quality` skill 讀，寫程式前必讀。這裡只寫對應與連結，通用的做法在 skill 裡；要改檢查工具或 hook 再讀 [hooks-and-tools.md](hooks-and-tools.md)。

## 角色

誰負責什麼、誰用完由誰接，見 [ai-collab.md〈分工〉](../plans/ai-collab.md#2-分工)；模型與等級只寫在[〈模型對照表〉](../plans/ai-collab.md#模型對照表)。skill 裡的角色對應如下：

| 角色 | 由誰擔任 |
|---|---|
| 規劃者 | 主要大腦：寫任務規格、做大的設計 |
| 實作者 | 高風險程式是 Claude；一般程式照分工是 Gemini，它的寫入[暫停](../plans/ai-collab.md#現在到哪一步)時也是 Claude。高風險的送審前先自己跑一輪改壞的檢驗（試行，見〈送審與合併〉） |
| 獨立查核者 | 每次開一個沒參與實作的新 session，審〈高風險範圍〉的改動，最多 2 輪，要第 3 輪先在 PR 說明寫理由並告訴使用者。第一輪審整個 PR；第二輪只審上一輪之後的修正（修正的 diff 與它碰到的地方）。第一輪由 Gemini 和使用者電腦上的 Codex 審同一個 commit，算一輪；第二輪由 Gemini 審；誰不能用時怎麼換，照 [ai-collab.md〈審查與合併〉](../plans/ai-collab.md#6-審查與合併)（[D-018](../decisions/D-018.md)）。[現在暫時](../plans/ai-collab.md#現在到哪一步)兩輪都由 Claude Opus（high）的新代理審。換了人都告訴使用者 |
| 整合者 | 主要大腦：對照規格、核對審查的發現、照〈送審與合併〉合併 |

同一個 agent 檢查自己的成果不算獨立審查，所以驗收條件要先寫成能用程式判斷的句子。困難的除錯照〈卡關時的升級〉。

### 用 Codex 審查

- 在使用者的電腦上跑：開 Remote Control，在已核准的資料夾底下的暫存資料夾 clone 這個公開 repo 的審查分支，用 Codex App 附的 CLI 跑 `codex exec -m gpt-6.2-sol -c model_reasoning_effort=high --sandbox read-only "<審查請求>"`。原本的資料夾不動、不 commit，回報 Codex 的原文。
- 審查請求照 code-quality skill 的範本寫，第一句寫「先讀 AGENTS.md 與 docs/agents/quality.md」。Codex 的發現和其他審查一樣，由整合者逐項核對再修。
- 開跑前先看剩餘額度，低於 30% 就不跑（[額度低於 30% 就換人](../plans/ai-collab.md#額度低於-30-就換人)）：啟動 `codex app-server`（stdin／stdout 的 JSON-RPC），送 `initialize`、`initialized`，再送 `account/rateLimits/read`，看一週那個視窗（`windowDurationMins` 是 10080）的 `usedPercent`。2026-12-23 在使用者的電腦上試過，讀得到、不花模型額度；GitHub 上的審查算不算在同一份裡，回應看不出來，先當成同一份。Gemini 的只有使用者在 Antigravity 的設定裡看得到，請使用者貼題目時順便問一句
- 額度低於 30%、回報額度用完（usage limit）或電腦連不上時，照上方〈角色〉獨立查核者的順序換下一順位，並在回覆使用者時說換了哪個模型、為什麼。

### 用 API 金鑰審查

只用在 leak-read，照 `leak-read` skill 的指令跑。金鑰怎麼保護、失敗怎麼辦見 [hooks-and-tools.md〈用 API 金鑰審查〉](hooks-and-tools.md#用-api-金鑰審查)：exit 3 是沒有金鑰，exit 1 是沒完成；沒完成就改開子代理。

### 送審與合併

骨架回顧的建議 2、6（[skeleton.md〈里程碑的回顧與安全檢查〉](../tasks/results/skeleton.md#里程碑的回顧與安全檢查)）：規則寫了，趕的時候沒照做；每輪修正又帶進新的必修。

- **討論串的推理等級和審查是兩回事**：串用 high 或 xhigh 做，只決定實作的人想多深；審查用哪個模型、哪個等級，一律照上面〈角色〉獨立查核者那一列的順序，不跟著串的等級。
- **送審前先自己改壞一輪**（試行，2026-12-10 起）：實作者把高風險範圍的改動送獨立查核之前，自己挑這次改到的判斷（條件、邊界、錯誤處理、權限）逐一故意改壞，看有沒有測試失敗；沒有測試失敗的（存活）補測試，送審請求寫出試了幾種、存活幾種、補了哪些。用 Opus 做（實作的同一個 session 可以），比讓審查者找便宜。理由是推論、沒量過：骨架第 3 段第一輪審查的改壞檢驗 3b 23 種存活 15 種；第 3、4、5 段的修正又帶進新的必修，各要三到五輪才過。下一個里程碑回顧時比第一輪審查的必修數，沒有變少就拿掉這條。
- **合併同意卡寫獨立查核**：給使用者的合併同意卡一律有一行「獨立查核：做了」或「獨立查核：沒做（原因）」。做了就寫實際用的模型與推理等級、審了幾輪、最後一輪審到哪個 commit；最後一輪之後還有沒送審的修正，也寫出來。規則檔的 PR 寫誰看過、看到哪個 commit；自動合併的 PR 沒有卡，不用寫。
- **四類怎麼審、誰合併**照 [ai-collab.md〈審查與合併〉](../plans/ai-collab.md#6-審查與合併)（[D-017](../decisions/D-017.md)、[D-018](../decisions/D-018.md)）。下面是平常的做法；[現在暫時](../plans/ai-collab.md#現在到哪一步)不叫 Codex 和 Gemini，都開沒參與的 Claude Opus（high）新代理審，一般程式也先給使用者同意卡：
  - **一般程式**：Codex 沒有暫停時，在 PR 留言 `@codex review`，用 `subscribe_pr_activity` 等結果。沒有 P0／P1 就打開 GitHub 的自動合併；有就修好、再留言審第 2 輪，第 2 輪沒有才打開；第 2 輪還有就給使用者同意卡。Codex 一小時沒回覆或額度低於 30% 時，照 [ai-collab.md〈審查與合併〉](../plans/ai-collab.md#6-審查與合併)「Codex 不能審一般程式時」換人。
  - **高風險**：把 [ai-collab.md〈請 Gemini 審〉](../plans/ai-collab.md#請-gemini-審)的第二段填好，請使用者貼給 Gemini，同時照〈用 Codex 審查〉在使用者的電腦上審同一個 commit（電腦不能用就在 PR 留言 `@codex review for` 加具體要求；草稿 PR 留言沒反應，先改成可以審）；兩邊的結果一起核對，寫進 PR 說明的「已審」。第 2 輪用第一段請 Gemini 只審修正。
  - **沒碰〈高風險範圍〉，但動到檢查工具、hook、workflow、skill 或 `.github/`**：照高風險審，合併前給使用者同意卡。
  - **一般文件**：打開自動合併。**規則檔與核心規格**（[清單](../plans/ai-collab.md#清單與指令在哪裡)）：用[同一節](../plans/ai-collab.md#請-gemini-審)的第一段請 Gemini 看一次（換成 Codex 時在 PR 留言 `@codex review for contradictions and gaps in the rules` 加具體要求，不要只留 `@codex review`：那只標 P0／P1，沒回報不等於審過），給使用者同意卡。
  - 留言怎麼寫、為什麼只用 `@codex review` 開頭，見 [ai-collab.md〈在 PR 上叫 Codex 審〉](../plans/ai-collab.md#在-pr-上叫-codex-審)。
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
- 雲端 session 只推自己的分支（接手時是那個 PR 的分支），不直接推 `main`；做完開 PR。
- 雲端 session 的環境由 `.claude/hooks/cloud-setup.mjs` 準備（設 git hook、把 repo 的 hook 接到這台機器、裝固定版本的 Node 26 與 pnpm 並寫進 `CLAUDE_ENV_FILE`、`pnpm install --frozen-lockfile`）。雲端讀不到使用者電腦上的記憶，會影響做法的規則要寫進 repo。

## 檢查指令

每個工具查什麼、CI 有哪些關卡，見 [hooks-and-tools.md〈檢查工具的細節〉](hooks-and-tools.md#檢查工具的細節)。

| 什麼時候 | 跑什麼 |
|---|---|
| 每次提交、推送 | git hook 自動跑 `node tools/check.mjs`、`node tools/status-board.mjs --check` 與資訊外流的檢查。找不到私人字詞清單時一律擋，用 `node tools/leak-scan.mjs --words-status` 看 |
| 推送前的那次提交、寫 PR 文字前 | `leak-read` skill：偵測器抓不到敘述句。沒有發現才在提交訊息最後寫 `Leak-Read: clean`，漏寫推不上去 |
| 改了產品程式 | 下面那一條的 `pnpm` 指令 |
| 新增文件，或改了文件的狀態、技術債、規格的進度 | `node tools/doc-tree.mjs --check`、`node tools/feature-map-sync.mjs`、`node tools/tech-debt.mjs --check`、`node tools/close-check.mjs --check`（CI 會擋） |
| 改了 `docs/feature-map.md` | 再跑 `node tools/project-dashboard/build.mjs --check` |
| 改了 `tools/`、`.githooks/`、`.claude/hooks/` | 先讀 [hooks-and-tools.md](hooks-and-tools.md)；`node --test tests/*.test.mjs`，改到 Claude 的 hook 規則再加差異測試 |

- 產品程式（骨架第 1 段起，`pnpm install --frozen-lockfile` 之後）：`pnpm typecheck`（TypeScript 7，只檢查不輸出）、`pnpm test`（`tools/run-tests.mjs`：repo 裡每個 `.test.ts`（`node_modules`、`.git`、`dist` 與放本機檔的那個資料夾以外），一個都找不到、路徑有 `[ ]` 這類樣式字元或是符號連結就失敗；CI 在 UTC、Asia/Taipei、America/New_York 三個時區各跑一次；只重跑幾個檔時把路徑寫在後面：`node tools/run-tests.mjs <測試檔>…`）、`pnpm e2e`（先 `pnpm build:web`；同一支工具加 `--e2e`，跑每個 `.e2e.ts`，新增的檔會自己找到、不用登記；只跑幾個檔：`pnpm e2e apps/web/e2e/<檔名>.e2e.ts`）、`pnpm check`（`tools/workspace-check.mjs`：模組邊界、每份 `manifest.json` 與進入點的匯出、`adapters/*` 才能是轉接器、`fixtures/` 照檔頭的產生器重新產生逐字比對；`pnpm fixtures:write` 照產生器重寫；不認得的參數 exit 2）。
- 測試資料：`tests/` 裡放得進什麼見 [workflow.md〈資料夾總表〉](../workflow.md#資料夾總表)，任何一層叫 `tests/`、`test/`、`__tests__/` 的都算；`fixtures/` 的檔第一行寫產生器、種子與參數（寫法見 `tools/leak-scan.mjs` 的 `FIXTURE_HEADER`）。測試程式每個檔最多 128 KB、一行最多 1,000 個字，大段的資料放 `fixtures/`。
- 擋錯了的軟規則，在程式檔的同一行寫 `leak-ok: 理由` 放行；Markdown、commit 訊息、分支名稱與 PR 文字不接受，改寫法。
- CI 只在 push 跑；最後一關 `gate` 綠燈，`main` 才合得進去。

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
6. **提交前的檢查本身**：`tools/check.mjs`、`.githooks/`、`.claude/hooks/`；資訊安全靠它擋，壞了會靜靜地放行。
7. **帳務資料的保存與顯示**：庫存、金額從畫面、log、推播或裝置的快取漏出去，就收不回來（✅ 使用者 2026-12-30）。

其餘（畫面、圖表、指標計算）做錯了改版修得回來，照一般的測試做。

改 `packages/model` 的標準資料、`packages/sdk` 的公開型別、模組說明書的格式或 WebSocket 的協定時，照[核心格式 1.7](../plans/core-formats.md#17-版本與相容)判斷相不相容：只加選填的欄位不升版本，改意思、單位、刪掉、改名要升版本，同一個 PR 改核心格式那一節（[D-012](../decisions/D-012.md)）。

## 接新的外部來源

骨架回顧的建議 6：真的來源怎麼壞，和假的不一樣。骨架第 8 段接上真的 `shioaji` 那天修了 15 個 PR（格式只有 3 個，其餘是啟動參數、錯誤訊息、權限）；1 分 K 比對花了四個交易日才過，原因依序是服務沒自動啟動、伺服器自己用完查詢次數、空 K 的格式、斷網沒發現、電腦睡著。

接下一個外部來源（例如另一家券商）時：

1. 轉接器合併後，先在使用者的電腦上排一次握手，過了才開始做依賴它的功能。
2. 握手的清單除了格式（欄位名稱、型別、單位、時區），一定有：拔網路再接回（多久發現、多久接回）、電腦睡眠再醒來、重開服務（服務帳號下起得來、讀得到登入暫存與保管處）、自己的用量（一整天下來有沒有用完查詢次數）。
3. 這個來源在服務帳號下的行為，照下面的「服務帳號 × 使用者電腦上的其他軟體」一條一列寫探針，排在這次握手先驗。

**服務帳號 × 使用者電腦上的其他軟體**：伺服器在 Windows 服務帳號下跑，靠使用者電腦上其他軟體或系統元件的行為（裝在那台的 Tailscale、效能計數器、`shioaji` 這類），一條一列記在這裡。使用者電腦上才有的軟體，排在第一次握手先驗；Windows 內建的，照樣先在 GitHub 的 Windows 執行機上用虛擬服務帳號驗。

| 事實 | 探針 | 環境 | 結果 |
|---|---|---|---|
| Tailscale 在服務帳號下回不回答狀態 | 服務帳號下讀 Funnel 的狀態 | 使用者的電腦，骨架第 8 段（2026-12-03） | 不回答：只回答登入的使用者與 SYSTEM；Funnel 檢查改由 SYSTEM 的排程讀（#69）。GitHub 的執行機沒有 Tailscale，驗不到 |
| 服務帳號讀得到效能計數器 | 服務帳號下取樣伺服器的記憶體與 CPU | 同上 | 要把服務帳號加進 Performance Monitor Users（#70）。第 6 段在執行機上用虛擬服務帳號跑過服務，當時沒有取樣的探針 |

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

[backlog〈技術債〉](../backlog.md#技術債)；在實機上遇到的、要等實機才試得到的放 [backlog〈實機問題〉](../backlog.md#實機問題)，寫法和工具都一樣。發生機率極低、這次不修的，記在 [backlog〈已知的限制〉](../backlog.md#已知的限制)。

- 看：不整張讀。`node tools/in-flight.mjs [要改的路徑…]`（或 `node tools/tech-debt.mjs [路徑…]`）只印到期的列與和那些路徑有關的列；等事件的跑 `node tools/tech-debt.mjs --event <名稱>`。
- 寫：觸發點開頭的標籤照 [backlog〈技術債〉](../backlog.md#技術債)開頭的寫法，CI 跑 `--check`。
- 一段做完時逐項對照規格，見 [workflow.md〈一段做完時〉](../workflow.md#一段做完時)。

## 里程碑

里程碑的定義、順序與各自的功能寫在[功能地圖〈里程碑〉](../feature-map.md#里程碑)（[D-006](../decisions/D-006.md)）。第一個里程碑「能動的骨架」的速度目標：下一個畫面就出價格，150 毫秒內 K 線完整（待驗證）。

里程碑完成時照 code-quality 的 `milestone.md` 做回顧與安全檢查。這個 repo 每次都另外做（骨架回顧的建議 4），結果寫進回顧的檢查表：

- 帶私人字詞清單掃整段歷史：先 `node tools/leak-scan.mjs --words-status` 確認找得到清單，再跑 `node tools/leak-scan.mjs --history`。CI 的 `history` 沒有清單，只比格式。
- `pnpm audit --prod` 與 `pnpm audit`，已知漏洞的個數寫進表。
- GitHub 的 Dependabot 警示：repo 的 Settings → Advanced Security 裡 Dependabot alerts 是開的，Security 分頁沒有還沒處理的警示。雲端用 `gh api` 讀 `dependabot/alerts`：回「disabled」就是沒開，請使用者開；開著時雲端的權限讀不到警示（回「Resource not accessible by integration」，2026-12-10 試過），請使用者看 Security 分頁有沒有還沒處理的。
