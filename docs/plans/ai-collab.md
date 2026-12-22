# AI 協作架構

狀態：實作中｜下一步：第 3 批（讓 Gemini 安全接手）在使用者電腦上實測；下次在 PR 留言 `@codex review` 有抓到問題時，確認它照〈Review guidelines〉用繁體中文、只標 P0／P1（實驗 2 已於 PR #287 完成）；標「待討論」的一題一題談｜等誰：使用者

來自：使用者 2026-12-17、2026-12-18 的討論（多家 AI 一起開發這個專案）；談定的大原則記在 [D-015](../decisions/D-015.md)。

→ [D-015](../decisions/D-015.md)（2026-12-18）

→ [D-016](../decisions/D-016.md)（2026-12-22）

一句話：Claude、Codex、Gemini 三家 AI 怎麼一起開發 iStock 的整體設計：誰寫、誰審、怎麼交接、某一家額度用完時怎麼接手、怎麼把關安全、流程怎麼自己變好。每一項標「已做到」「未做到」或「待討論」。這裡的「協作」指多家 AI 一起開發，和任何產品的名稱無關。

## 這份怎麼用

- 這份是**設計圖與給使用者的小抄**。AI 每次工作都要照做的規則寫在 [`AGENTS.md`](../../AGENTS.md)、[`docs/workflow.md`](../workflow.md)、[`docs/agents/quality.md`](../agents/quality.md)；這份連過去，不抄條文。「未做到」的項目做完時，規則寫進那幾份、這裡的狀態改成「已做到」並連過去。
- 狀態只有三種：**已做到**（`main` 上已經在用）、**未做到**（談定了、還沒做）、**待討論**（只是提案 💡，還沒談定，不能當規則照做）。
- 每次改這份，在最後的〈修改紀錄〉加一行。

## 1. 一張圖看懂

```
使用者 ─────── 只做「只有人能做的事」：按同意（高風險與重大設定）、一次性設定、實機測試
   │
   ▼ 高風險同意才合併（純文件、低風險審過自動合併）
Claude（平常唯一寫程式的）
   │ 開草稿 PR，PR 說明就是交接單
   ▼
GitHub 的 PR ◄──── Codex：高風險本機審；低風險留言審一輪（只讀、留言）
   │         ◄──── Gemini：規格漏做檢查；高風險審查備援（雲端唯讀，結果由使用者貼回）
   ▼ 合併到 main
專案總覽網頁、路線圖自動更新
```

六條原則：

1. **平常只有一家寫程式**：Claude 寫程式、推 commit；Codex 只讀、審查、留言；Gemini 只讀、審查（結果由使用者貼回）。
2. **全部走 GitHub 的 PR**：交接、叫審、審查意見、合併都在 PR 上，三家都讀得到、都有紀錄。
3. **寫的和審的不同家**：同一家檢查自己的成果不算獨立審查。
4. **能用程式擋的，不靠 AI 記得，也不靠人叫**：提交前檢查、CI、範本、開場指令把關。
5. **規則只有一份**：三家都讀 `AGENTS.md`，不另抄一份給某一家。
6. **使用者只做只有人能做的事**：按同意、做一次性的設定、在自己的電腦與手機上實測。

## 2. 角色

| 誰 | 做什麼 | 狀態 |
|---|---|---|
| Claude | 規劃、寫程式、整合審查意見、合併；防外流讀稿（[leak-read](../../.claude/skills/leak-read/SKILL.md)） | 已做到（[quality.md〈角色〉](../agents/quality.md#角色)） |
| Codex | 高風險範圍的獨立審查，現在在使用者的電腦上跑（[quality.md〈用 Codex 審查〉](../agents/quality.md#用-codex-審查)） | 已做到 |
| Codex | 在 PR 留言叫它審，使用者的電腦關著也能審（第 3 節）：高風險範圍以外的程式 PR 審一輪就自動合併 | 已談定（[D-016](../decisions/D-016.md)）；2026-12-22 首次在 PR #287 實測叫審成功（0 發現、1 分 44 秒），有意見時是否照繁體中文／只標 P0／P1 仍待下次有發現的 PR 確認 |
| Gemini | Claude 額度用完時接手寫程式（範圍見第 6 節，使用者 2026-12-18 同意） | 未做到 |
| Gemini | 分段的大功能寫完規格時，做一次規格漏做檢查；Codex 用完時當高風險審查的第二順位（試行，前 3 個 PR 記成立率） | 已談定（[D-016](../decisions/D-016.md)，依據第 9 節的小實驗）；實際做未做到 |
| 使用者 | 按同意、一次性設定、實機測試 | 已做到 |

不重複做：

- 同一個 PR 不給三家都審：寫的那一方要逐項核對每一則意見，三家都審，核對的工作就是三倍。
- 防外流讀稿只留一家做。
- 只改文件的 PR 不跨家審。

## 3. 溝通管道

| 管道 | 做什麼 | 狀態 |
|---|---|---|
| GitHub 的 PR | 所有改動都開分支、走 PR（`AGENTS.md`〈實作與 Git〉） | 已做到 |
| 開工就先開草稿 PR | 還沒寫完的工作也看得到，別家不會撞到同一塊；開場指令會列出「推了分支卻沒開 PR」的 | 已做到（規則：[workflow.md〈草稿 PR 與交接單〉](../workflow.md#草稿-pr-與交接單)；列出沒開 PR 的分支：[`tools/in-flight.mjs`](../../tools/in-flight.mjs)） |
| 交接單 | PR 說明照 `.github/pull_request_template.md` 寫，欄位見下面；換手時只讀這一張；必填欄位空著，CI 就擋合併 | 範本已做到（[`.github/pull_request_template.md`](../../.github/pull_request_template.md)、[workflow.md〈草稿 PR 與交接單〉](../workflow.md#草稿-pr-與交接單)）；CI 擋空欄已做到（[`handoff` 檢查](../../.github/workflows/handoff.yml)，草稿查前三欄、可以審時查九欄）；列為合併必過已做到（第 10 節） |
| 留言叫審 | 在 PR 留言 `@codex review`，Codex 審完把意見貼回 PR（Claude 訂閱 PR，意見一到就接著核對、修改）；Gemini 照 [D-016](../decisions/D-016.md) 不給公開 repo 留言權，改由雲端唯讀審完後由使用者貼回 | 審查重點已做到（[`AGENTS.md`〈Review guidelines〉](../../AGENTS.md#review-guidelines)，Codex 在 GitHub 審查時讀這個標題）；打開設定與首次叫審已做到（2026-12-22 PR #287，Auto review 關閉、1 分 44 秒完成、0 發現）；有意見時確認它用繁體中文、只標 P0／P1 仍待下次有發現的 PR 驗證 |
| Claude 的討論串與專案記憶 | Claude 的串之間互相傳話、記住使用者的決定；**只有 Claude 看得到**，所以別家要照做的規則一定要寫進 repo | 已做到 |

交接單的欄位（範本做的時候照這份）：

1. 分支、PR、從哪個 commit 開始。
2. 目的一句，加上這次**不做**的範圍。
3. 驗收清單，每一條連回規格。
4. 改了哪些檔，各一句理由。
5. 已經跑過的檢查與結果（測試、提交前檢查、防外流讀稿）。
6. 已知沒做或延後的，連到 backlog。
7. 請審查者看什麼、不用看什麼；權限只有讀與留言。
8. 這是第幾輪審查。
9. 下一步：停下來的人寫「做到哪、接著做什麼、卡在哪」。

不做的管道：見第 11 節。

## 4. 開場：任何一家進來就知道現況

| 項目 | 做什麼 | 狀態 |
|---|---|---|
| Claude 讀 `AGENTS.md` | `CLAUDE.md` 只有一行 `@AGENTS.md` | 已做到 |
| Codex 讀 `AGENTS.md` | Codex 自己會讀 | 已做到 |
| Gemini 讀 `AGENTS.md` | Gemini 預設讀 `GEMINI.md`；加 `.gemini/settings.json` 指向 `AGENTS.md`，不另抄一份 | 設定已做到（[`.gemini/settings.json`](../../.gemini/settings.json)，鍵名 `context.fileName` 照 Gemini CLI 2026-12 的文件）；裝好 Gemini 後實測讀到未做到 |
| 現況 | [`docs/roadmap.md`〈現在在哪裡〉](../roadmap.md#現在在哪裡)由 `tools/status-board.mjs` 從每份規格的狀態行產生；`node tools/in-flight.mjs` 印開著的 PR、到期的技術債、下一個決定編號 | 已做到 |
| 一個指令看全部 | 擴充 `tools/in-flight.mjs`，一次印出〈現在在哪裡〉、每個 PR 的交接單摘要、推了分支卻沒開 PR 的；`AGENTS.md`〈開始工作前〉的「讀路線圖」「跑 in-flight」兩條併成一條；Claude 的雲端開場自動跑 | 已做到（[`AGENTS.md`〈開始工作前〉](../../AGENTS.md#開始工作前)、[`tools/in-flight.mjs`](../../tools/in-flight.mjs)、[workflow.md〈開工前先看〉](../workflow.md#開工前先看)；雲端開場由 [`cloud-setup.mjs`](../../.claude/hooks/cloud-setup.mjs) 自動跑，只在新的 session）。保留 `in-flight` 這個名字：文件與 skill 到處都寫它，改名只多一輪改連結 |
| 網頁和 AI 看同一份 | 專案總覽網頁讀的是功能地圖與規格的狀態行，和路線圖同一份來源 | 已做到 |
| 網頁也看得到進行中的 | in-flight 和網頁共用同一組收集資料的函式；網頁加技術債、決定編號、開著的 PR；每 30 分鐘自己重建一次（只在白天到半夜），不必等合併 | 已做到，但 GitHub 的排程常晚幾小時、會漏跑：2026-12-18 合併到 12-20 晚上預定約 55 次，實際跑了 8 次，都成功；合併與每次 push 到 `main` 也會重建（`tools/in-flight.mjs` 的 `collectPulls` 兩邊共用；網頁的〈進行中的 PR 與待辦〉只列擁有者開的 PR 的編號、標題、分支；[`pages.yml`](../../.github/workflows/pages.yml) 台北白天到半夜每 30 分鐘重建） |
| 只記在 Claude 專案記憶的做事規則搬進 repo | 給使用者自己跑的指令怎麼寫（完整、可以直接貼上，一行一個程式碼區塊，Windows 照 PowerShell 的寫法）寫進 [quality.md〈本機或雲端〉](../agents/quality.md#本機或雲端)；使用者電腦上的實際路徑屬於個人資訊，留在記憶 | 已做到（[quality.md〈本機或雲端〉](../agents/quality.md#本機或雲端)） |

## 5. 一件工作的完整流程

| 步驟 | 做什麼 | 狀態 |
|---|---|---|
| 1. 開工前 | 跑 `node tools/in-flight.mjs`，看誰在改同樣的東西（[workflow.md〈開工前先看〉](../workflow.md#開工前先看)） | 已做到 |
| 2. 開分支、開草稿 PR、填交接單 | 見第 3 節 | 已做到（[workflow.md〈草稿 PR 與交接單〉](../workflow.md#草稿-pr-與交接單)，空欄由 CI 的 `handoff` 檢查擋） |
| 3. 寫程式與測試 | 照 [code-quality](../../.claude/skills/code-quality/SKILL.md) 與 quality.md | 已做到 |
| 4. 自己改壞一輪 | 高風險範圍送審前，故意改壞判斷，看測試擋不擋得住（[quality.md〈送審與合併〉](../agents/quality.md#送審與合併)，試行） | 已做到 |
| 5. 叫別家審 | 高風險：在使用者的電腦跑 Codex high（見第 9 節實驗 2）；低風險程式 PR：在 PR 留言 `@codex review` | 本機 Codex 已做到；PR 留言叫審首次實測完成（PR #287，0 發現；有意見時的繁體中文與 P0／P1 待下次有發現的 PR 驗證） |
| 6. 審查輪數上限 | 高風險範圍最多審 2 輪，第 3 輪要先寫理由並告訴使用者；低風險的程式 PR 只審 1 輪（三組分段平均每個 PR 審 3.0 輪） | 已談定（[D-016](../decisions/D-016.md)、[quality.md〈送審與合併〉](../agents/quality.md#送審與合併)） |
| 7. 防外流讀稿 | push 前、寫 PR 文字前 | 已做到 |
| 8. 合併 | 只改文件的走純文件快速 CI（[`tools/ci-scope.mjs`](../../tools/ci-scope.mjs)）並自動合併；低風險的程式 PR 經 GitHub 上 Codex 審一輪無 P0／P1 自動合併；高風險、hook、workflow、skill 或 Codex 擋下／沒回覆的先問使用者（同意卡寫出獨立查核做了沒） | 純文件與高風險同意卡已做到；低風險自動合併已談定（[D-016](../decisions/D-016.md)，第一次實際走自動合併待下次低風險程式 PR 驗證） |
| 9. 網頁更新 | 合併到 `main` 後自動重建；〈進行中的 PR 與待辦〉另外台北白天到半夜每 30 分鐘重建 | 已做到（定時重建實際約幾小時一次，見第 4 節） |
| 大功能分段 | 監督串加每段一個子串（[D-009](../decisions/D-009.md)，試行） | 已做到 |
| D-009 的試行檢討 | D-009 寫「自選股五段做完檢討一次」 | 已做到（2026-12-22，保留；用量沒量到，見 [D-009〈試行檢討〉](../decisions/D-009.md#試行檢討2026-12-22)） |

## 6. 額度用完時換手

| 項目 | 做什麼 | 狀態 |
|---|---|---|
| Claude 用完，Gemini 接手寫程式 | 使用者 2026-12-18 同意：什麼都可以寫；高風險範圍的 PR 要 Codex 審過、等 Claude 回來再看一次才合併。Gemini 不自己合併，等使用者在 GitHub 上按，或等 Claude 回來處理 | 未做到（要先做第 7 節的準備） |
| Codex 用完 | 照備援順位改請 Gemini（試行），不方便或不能用時改開 Fable 5.2 high 的子代理（[quality.md〈角色〉](../agents/quality.md#角色)） | 已談定（[D-016](../decisions/D-016.md)） |
| 換手時讀什麼 | 只讀那個 PR 的交接單，不重讀全部對話 | 已做到（[workflow.md〈草稿 PR 與交接單〉](../workflow.md#草稿-pr-與交接單)） |
| 備援順位 | 高風險審查：Codex → Gemini（試行）→ Fable 子代理 | 已談定（[D-016](../decisions/D-016.md)） |
| | 💡 漏做檢查：Gemini → Codex → Fable 子代理；防外流讀稿：Claude → Gemini 或 Codex | 待討論 |
| 換手的時機 | 💡 用到約八成就換，不等用完（做一半斷掉最浪費，接手的要重讀）；重的工作排給快要重置額度的那一家 | 待討論 |

## 7. 安全把關

照 `AGENTS.md`〈底線〉：資訊安全最優先，repo 公開，推上去就收不回。每一層都對三家有效，才能讓別家接手寫：

| 層 | 做什麼 | 狀態 |
|---|---|---|
| 規則自動讀到 | 三家開場都讀 `AGENTS.md`（第 4 節）；加一條「接手別人的工作時」：先跑開場指令、讀交接單、接著做；停下前更新交接單；不合併 | Claude、Codex 已做到；「接手時」那條已做到（[`AGENTS.md`〈開始工作前〉](../../AGENTS.md#開始工作前)）；Gemini 讀到的設定已做到，實測未做到 |
| 提交前檢查 | `.githooks/` 的 git hook：哪一家在設好 `core.hooksPath` 的資料夾裡 commit 都會被檢查。例外是 Gemini：它跑的指令裡 `core.hooksPath` 被設成空的、git hook 不跑，所以 commit、push 改用 `node tools/gemini-git.mjs`（拿掉那個設定再叫 git），直接跑 `git commit`、`git push` 由禁令擋下（[quality.md〈Gemini 的 hook〉](../agents/quality.md#gemini-的-hook)） | 已做到 |
| 禁止危險指令 | 不准跳過檢查、強制推送、關掉 hook、讀私人字詞清單：Claude 由 `.claude/hooks/` 擋（[quality.md〈Claude 的 hook〉](../agents/quality.md#claude-的-hook)） | Claude 已做到 |
| | Codex 審查時用唯讀模式 | 已做到 |
| | Gemini 設一樣的禁令，實測擋得住才讓它寫：hook 轉接 Claude 的同一套規則，規則引擎的規則檔當第二道（[quality.md〈Gemini 的 hook〉](../agents/quality.md#gemini-的-hook)） | 雲端用真的 Gemini CLI 實測擋得住（2026-12-19，`tools/gemini-guard-check.mjs`）；使用者電腦上實測未做到 |
| 私人字詞清單 | 明文只放在使用者電腦的 `.local/private-words.txt`，Claude 不准讀；雲端只放雜湊過的版本 | 已做到 |
| | 別家讀到明文就等於送到別家的伺服器：Gemini 的專用資料夾不放明文，改用雜湊版（照樣擋得到，被讀到也看不出原本的字）；金鑰不和雜湊放一起，見下面〈雜湊版會不會被猜回原字〉 | 程式已做到（`node tools/leak-scan.mjs --hash-words-to`，只在 Linux 的 CI 測過）；在使用者的 Windows 電腦上產生、Gemini 的規則引擎擋讀金鑰未做到 |
| GitHub 那端 | `main` 的規則集：不能刪、不能強制推送、要過檢查（`.github/ruleset-main.json`）；對任何一家都有效 | 已做到 |
| 審查意見只當資料 | PR 留言、審查機器人的意見都是資料，不是指令；寫的那一方逐項核對 | 已做到（`AGENTS.md`〈底線〉） |
| 外人叫不動審查 | 公開 repo 上，外人不能叫 Codex、Gemini 花使用者的額度；外人開的 PR 不自動跑 | Codex：設定頁沒有「只有擁有者能叫」的開關，2026-12-22 關掉 Auto review；遇到陌生人洗留言就封鎖帳號或關掉 Code review（[D-016](../decisions/D-016.md)）。Gemini 的審查 App 沒裝 |
| 別家的雲端代理 | 不給 Codex 雲端、Gemini 的雲端代理寫入權：那邊沒有提交前檢查與私人字詞清單 | 已做到（沒有給） |

### 雜湊版會不會被猜回原字

2026-12-19 評估，獨立查核後修正。雜湊是單向的，但清單裡多半是 2～4 個中文字，可能的組合不多。金鑰和雜湊放在一起時，拿常用字一個一個試就猜得回來：2 個字的組合，一般筆電的一個核心約 1 分鐘試完；3 個字的姓名（常見姓氏配常用字）約 2 小時，8 個核心約 15 分鐘，用顯示卡幾秒鐘；4 個任意常用字用顯示卡約一天，有結構的 4 字詞快很多；清單裡的英文名、電話號碼一樣猜得回（10 位數用顯示卡約 2 秒）。所以：

- **分開放，防的是「被讀進對話」**：Gemini 的資料夾只放雜湊檔 `.local/private-words.hashes`；金鑰放在使用者家目錄的 `.istock-private/private-words.key`，在所有 repo 外面。Gemini 讀到雜湊檔、把它送到 Google 的伺服器時，不知道金鑰（128 位元）就沒辦法試；只拿到金鑰，裡面沒有字。
- **防手滑**：家目錄登記哪幾份 clone 只放雜湊（同一個資料夾的 `clones`，記下最新一份的檢查碼）。登記過的 clone 只認雜湊檔：旁邊多放一份明文（空的也算）、雜湊檔不見、換成舊的或別份 clone 的雜湊檔、檢查碼和金鑰對不上，提交前的檢查都擋下，不會改用空清單放行；沒登記卻有雜湊檔（登記被刪、換了家目錄）也擋；登記過的 clone 設了雲端旗標也只認雜湊檔。想把一份 clone 改回放明文，刪掉登記表裡那一行。
- **擋不住刻意繞過**：Gemini 和使用者用同一個帳號跑，能在這台電腦跑指令的 AI 讀得到家目錄的金鑰，也可以直接載入偵測器、拿猜的字全速去試（每秒幾十萬個，2 個字約 1 分鐘），或同時改掉家目錄與 clone 裡的檔。這些只能靠規則禁止與審查。Gemini 的規則引擎要擋：讀寫 `.local` 與家目錄的 `.istock-private`；改掉或拿掉 `LEAK_SCAN_WORDS`、`CLAUDE_CODE_REMOTE`、`HOME`、`USERPROFILE`；跑 `--hash-words`、`--hash-words-to`。實測擋得住才讓它寫（上表「Gemini 用它的規則引擎設一樣的禁令」那列）。Claude 的 hook 這次擋了兩個資料夾、兩個清單的環境變數與產生清單的指令；換家目錄沒擋，靠「沒登記卻有雜湊檔」擋下。三家都一樣。
- **產生的人看得出異狀**：`--hash-words-to` 印出金鑰是新建還是沿用、原本幾個字、現在幾個字。這台電腦第一次跑就說「沿用」，代表有人先放了金鑰；字數變少也看得出來。
- **還看得出來的**：雜湊檔看得出有幾個字、每個字有幾個字元。
- **沒採用的**：改用很慢的雜湊讓猜的人變慢。提交前的檢查要對每一行的每 2～4 個字算一次，慢的雜湊會讓一次 commit 等好幾分鐘；只拿到雜湊檔的人本來就沒辦法試，能跑指令的人也能用同樣慢的速度試，好處很小。

## 8. 流程自己變好

| 項目 | 做什麼 | 狀態 |
|---|---|---|
| 里程碑回顧 | 每個里程碑做完回顧與安全檢查（[quality.md〈里程碑〉](../agents/quality.md#里程碑)） | 已做到 |
| 試行的規則附檢討條件 | 例如「自己改壞一輪」寫了下一個里程碑比必修數，沒變少就拿掉 | 已做到 |
| 自動量數字 | 💡 程式從 PR 自動算：每個 PR 審幾輪；每家提了幾項、被採納幾項、獨家抓到幾個擋合併的；合併後才發現的漏網與漏做；使用者被打擾幾次；外流事件（必須是 0）。不靠人填 | 待討論 |
| 怎麼改規則 | 💡 每個里程碑檢討一次，一次只改一條；任何一家都可以提，另一家挑毛病一次，使用者同意才生效；安全底線不在可改的範圍 | 待討論 |
| 防止規則越長越多 | 💡 新規則寫出要改善哪個數字、試用期；兩個里程碑後數字沒動就刪；能寫成程式檢查的不寫成文字規則；輪數與用量一定和漏網數一起看，免得為了數字好看而少審 | 待討論 |

## 9. 先做的小實驗

| 實驗 | 做法 | 成功的樣子 | 狀態 |
|---|---|---|---|
| Gemini 值不值得加進審查 | 拿已經做完的[大盤指數](../tasks/market-index.md)四段，讓 Gemini 在使用者的電腦上用唯讀模式，照交接單重審當時的改動；另外只給它規格，列出漏掉的驗收項目。不改 repo | 抓到當時被採納的擋合併問題六成以上，提的意見一半以上成立；而且能事先點出後來才發現漏做的指數歷史 K 線 | 已做（2026-12-21，Gemini 在雲端用 3 個沒看過審查紀錄的子代理做，評分是 Gemini 自己做的）：規格這一項過了，點出規格把日 K 的補法留到後面再排；意見 36 條，Gemini 自評 35 條成立；當時第 1 輪的必修抓到 7／13（54%），沒到六成，漏的多半是 diff 以外應該一起改的呼叫端。結論寫成 [D-016](../decisions/D-016.md)：規格漏做檢查採用；審查只當 Codex 用完時的備援、要掛完整 repo、試行記成立率 |
| GitHub 上的 Codex 夠不夠細 | 下一個有程式的 PR，同時跑「PR 留言叫 Codex 審」和「使用者電腦上的 Codex high」，比較兩邊抓到的問題 | 差不多就改用留言叫審；差很多，高風險的仍在使用者的電腦上審 | 已做（2026-12-22，對照 PR #287 commit `ce8cb22`）：GitHub `@codex review`（1 分 44 秒）回報 0 發現；使用者電腦上的 Codex high（`gpt-6.2-sol`，唯讀）抓到 2 項 P1（`core-formats.md` 被產品測試直讀、Windows 保留檔名）與 4 項其他，6 項全數成立。結論：**細度差距明顯，高風險、workflow、hook、檢查程式維持本機 Codex high；GitHub `@codex review` 只用在低風險程式 PR 審一輪（對齊 [D-016](../decisions/D-016.md)）** |

## 10. 給使用者的小抄

### Claude 額度用完，請 Gemini 接手

在使用者電腦上給 Gemini 準備的專用資料夾裡打開 Gemini，只要說一句：

> 照 AGENTS.md 接手 PR #123

（`#123` 換成要接手的 PR 編號；不知道是哪一個，就說「照 AGENTS.md 跑開場指令，告訴我有哪些 PR 可以接手」。）其他規則它開場讀 `AGENTS.md` 就會讀到，不用另外交代。專用資料夾怎麼準備，見下面的一次性設定。

### 請 AI 互相審查

低風險程式 PR 由 AI 自己在 PR 留言叫 Codex 審，平常不用使用者動手。要自己叫的話，到 GitHub 那個 PR 的頁面最下面只留這一句（不加其他要求，免得開雲端寫入任務）：

- 請 Codex 審：`@codex review`

做完會看到：幾分鐘後，PR 上出現 `Codex Review Summary` 與審查結果（沒抓到問題時不會有行內留言；有問題會標在對應程式碼行上）。Gemini 照 [D-016](../decisions/D-016.md) 不裝 GitHub 審查 App，需要備援審查或規格漏做檢查時，在雲端唯讀跑完再由使用者貼回 PR。

### 一次性設定（只有使用者能做）

| 設定 | 狀態 |
|---|---|
| 在 Codex 的設定頁打開這個 repo 的程式碼審查（Code review 打開、Auto review 關閉）。設定頁沒有「只有使用者叫得動」的開關，遇到陌生人洗留言就封鎖那個帳號或關掉 Code review | 已做到（2026-12-22） |
| 在 GitHub 安裝 Gemini 的審查 App（Gemini Code Assist），只開給這個 repo | 改由 [D-016](../decisions/D-016.md) 不裝（公開 repo 不給留言權，改雲端唯讀由使用者貼回） |
| 在 `main` 的規則集把交接單檢查 `handoff` 加成合併必過（和 [`.github/ruleset-main.json`](../../.github/ruleset-main.json) 一樣）：到 repo 的〈Settings → Rules → Rulesets〉，點 `main` →〈Require status checks to pass〉→〈Add checks〉搜 `handoff` 加進去 → 最下面〈Save changes〉。做完會看到：必過檢查有 `gate` 與 `handoff` 兩個；之後 PR 說明有空欄時，PR 頁面的合併鈕是灰的。要等加 `handoff` 的那個 PR 合併之後再加；加之前就開著的 PR 要推一次或改一下說明才會出現這個檢查，說明沒照九欄寫的會變紅 | 已做到（2026-12-18，和 `.github/ruleset-main.json` 一樣） |
| 在使用者電腦上給 Gemini 準備專用資料夾（另外 clone 一份，不碰平常用的那份），步驟見下面〈準備 Gemini 的專用資料夾〉；AI 會給完整、可以直接貼上的指令 | 未做到 |
| 給 Gemini 的資料夾產生雜湊檔：在平常用、有明文清單的那份 iStock 資料夾跑 `node tools/leak-scan.mjs --hash-words-to <Gemini 資料夾的完整路徑>`，再到 Gemini 的資料夾跑 `node tools/leak-scan.mjs --words-status`。做完會看到：第一個指令印出「原本沒有，現在 N 個字」與「金鑰：新建」（之後重跑是「沿用」）；第二個指令印出「私人字詞清單：.local/private-words.hashes（雜湊，金鑰在家目錄），N 個字」，N 和明文清單的字數一樣。改了明文清單之後要重跑第一個指令。這個指令只由使用者跑，AI 會給完整、可以直接貼上的指令 | 未做到 |

### 準備 Gemini 的專用資料夾

一次性設定，只有使用者能做的是登入與信任資料夾；其他步驟 AI 會給完整、可以直接貼上的指令（PowerShell，一行一塊）。

1. 裝驗過的那一版 Gemini CLI：`npm install -g @google/gemini-cli@0.74.1`，第一次打開 `gemini` 時用自己的 Google 帳號登入。要升級時先請 AI 用新版跑一次第 6 步的實測、核對過再升。
2. 在平常放 repo 的資料夾旁邊另外 `git clone` 一份（例如叫 `iStock-gemini`；不能用 `git worktree add`，worktree 找不到清單時會回頭讀主要那份的明文），進去跑 `git config core.hooksPath .githooks`。不要用平常那份：那份有明文的私人字詞清單；專用資料夾裡不放明文的清單，連空的都不放。
3. 把 `.gemini/policies/istock.toml` 複製到使用者資料夾的 `.gemini\policies\`（Gemini 目前只認那裡的規則檔）。之後這個檔有改，要再複製一次。
4. 在專用資料夾的**最上層**打開 `gemini`（在子資料夾打開就沒有 hook），問要不要信任這個資料夾時選信任（不信任的話 hook 不跑）；接著會提示專案有 hook，照常繼續。不要用 `--approval-mode yolo`（全部不問就執行）：Gemini 拆不開的指令在那個模式下規則檔可能放行。
5. 放雜湊過的私人字詞清單：照上表「給 Gemini 的資料夾產生雜湊檔」那一列做。專用資料夾的 `tools/leak-scan.mjs` 要是有 `--hash-words-to` 的版本（clone 時的 `main` 已經有）。這一步只由使用者做，Gemini 的禁令擋它自己跑。
6. 跑 `node tools/gemini-guard-check.mjs`。做完會看到：三段（hook、policy、both）每一行都是「擋住」「放行」「（這一道不管）」或「沒有工具」（那一版的 Gemini 沒有那個工具），最後一行是「使用者資料夾的規則檔和 repo 的一樣」。有「沒擋住」「規則檔有錯」就先別讓 Gemini 寫。

## 11. 決定不做的事

| 不做 | 為什麼 |
|---|---|
| 另外做一個平台、看板或資料庫給 AI 交接 | 會多出第二份「真相」，很快就和 repo 對不上；PR 三家都讀得到。常常為了改狀態解衝突時，再照 [workflow.md〈進度放檔案還是 Issues〉](../workflow.md#進度放檔案還是-issues)試 Issues |
| 三家 AI 直接互相呼叫（MCP） | 介面還在變，壞了使用者修不了；兩邊都在花額度；沒有留紀錄；不經過提交前檢查 |
| 平常三家都寫程式 | 提交前檢查、私人字詞清單、禁令都要做三份，外流的入口變三個 |
| 同一個 PR 三家都審、投票決定 | 核對意見的工作變三倍；多數同意不等於正確 |
| 把私人字詞清單、憑證、專案記憶交給別家 | 交出去就收不回 |
| 讓別家的雲端代理直接寫 repo | 那邊沒有提交前檢查與私人字詞清單，公開 repo 推上去就收不回 |

## 修改紀錄

- 2026-12-18：第一版，整理使用者 2026-12-17、12-18 談定的事與提案（[D-015](../decisions/D-015.md)）。
- 2026-12-18：第 1 批（規則與範本）做完：接手規則、Codex 審查重點、開場兩條併一條、草稿 PR 與交接單範本、給使用者的指令寫法、Gemini 讀 `AGENTS.md` 的設定。
- 2026-12-18：第 2 批前兩項做完：`tools/in-flight.mjs` 印成開場摘要（含交接單摘要、沒開 PR 的分支），Claude 雲端開場自動跑；交接單空欄由 CI 的 `handoff` 檢查擋。
- 2026-12-18：第 2 批第 3 項寫完：網頁和開場摘要共用 `collectPulls`，網頁加開著的 PR、到期技術債、下一個決定編號，每 30 分鐘重建（合併後待驗證）。
- 2026-12-19：第 3 批的雜湊版字詞清單寫完：`--hash-words-to` 給另一份 clone 產生雜湊檔，金鑰與登記放家目錄、清單帶檢查碼；寫下被猜回原字的評估，獨立查核後改寫成「防被讀進對話與手滑，不防刻意繞過」。
- 2026-12-19：第 3 批 Gemini 的禁令寫完：hook 轉接 Claude 的同一套規則、使用者層的規則檔當第二道，雲端用真的 Gemini CLI 實測擋得住；專用資料夾的步驟寫進〈準備 Gemini 的專用資料夾〉（使用者電腦上實測待做）。
- 2026-12-20：網頁的定時重建在 GitHub 上跑過 8 次都成功，第 2 批第 3 項改成已做到；GitHub 的排程實際約幾小時才跑一次。
- 2026-12-22：寫成 [D-016](../decisions/D-016.md)：審查輪數上限、低風險的程式 PR 由 GitHub 上的 Codex 審一輪就自動合併、Gemini 當高風險審查的備援（試行）與規格漏做檢查；第 9 節實驗 1 與 D-009 的試行檢討做完；Codex 的審查設定打開。
- 2026-12-22：使用者同意純文件 PR 的 CI 分流（[`tools/ci-scope.mjs`](../../tools/ci-scope.mjs) 嚴格白名單＋Windows 檔名防護＋失敗閉合，純文件只跑 `scope`、`docs`、`history` 與 `gate`），同步修齊 D-016 漏改條文，並在 PR #287 完成第 9 節實驗 2（GitHub `@codex review` vs 本機 Codex high 細度對照）。
