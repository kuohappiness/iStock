# 專案總覽網頁

狀態：已合併｜完成：專案總覽網頁每次合併到 main 自動發佈（PR #36）｜等誰：—

來自：[D-006](../decisions/D-006.md)

一句話：一頁公開的網頁看得到 iStock 全部的功能、狀態、里程碑與進度，資料只來自 [功能地圖](../feature-map.md)，每次合併到 `main` 自動更新。

## 和不做比較

- **不做**：看全局要翻藍圖、backlog、骨架的規格與狀態板；狀態板只有進行中的三、四列，未來的功能看不到，也沒有一處說得出整體做到哪。
- **做的代價**：多一份要維護的 `docs/feature-map.md`、一支工具、一個 workflow。解法：功能的狀態只寫在功能地圖（其他文件連過去），改功能的 PR 順手改那一列；格式錯了 CI 擋下；工具只用 Node 內建的模組，沒有套件要更新。
- **更小的做法**：只寫功能地圖的 Markdown、不產生網頁。看得到全部，但算不出、畫不出進度，在手機上的大表格也難讀；工具只有幾百行，差距明顯，所以做網頁。

## 範圍

| 做的 | 檔 |
|---|---|
| 功能地圖：里程碑一張表，每個群組一張功能表 | `docs/feature-map.md` |
| 產生網頁、檢查格式（和專案無關，可以搬走） | `tools/project-dashboard/build.mjs`、同資料夾的 `README.md` |
| 測試 | `tests/project-dashboard.test.mjs`、`tests/module-map.test.mjs` |
| 模組地圖（iStock 自己的，見〈模組地圖〉） | `tools/module-map.mjs` |
| 分支上檢查格式 | `.github/workflows/check.yml` 的 `check` 加一步 `build.mjs --check` |
| 合併後產生並發佈 | `.github/workflows/pages.yml` |

不做（延後）：

- 網頁的畫面設計照 [backlog〈待處理〉](../backlog.md#待處理)的「樣式模組」一起做；這一版只求清楚、手機上不跑版。
- 歷史趨勢（每週的進度變化）：要存每次的結果，等有需要再談。
- 搬到其他專案的實際操作：第二個專案要用時再做，[README](../../tools/project-dashboard/README.md) 寫了步驟。

## 格式與算法

照 [README〈功能地圖的格式〉〈進度怎麼算〉](../../tools/project-dashboard/README.md#功能地圖的格式)，那裡是唯一的一份。

## 安全

網頁是公開的，所以照 [D-002](../decisions/D-002.md) 看：

- 內容只來自 repo 裡過了提交前檢查的文件（功能地圖與入口的狀態行），工具本身不加任何資料；不讀 `git remote`（本機的 remote 網址可能帶帳號或代理的位址）。`--repo-url` 只收 https、不含 `@` 的網址。
- 網頁不載入外部的檔；CSP 只准這頁自己的 style 與 script（雜湊）；文字一律跳脫、連結只認 http、https 與 repo 裡的相對路徑；`noindex`；不送 referrer。
- workflow 預設沒有權限：產生網頁的 job 只能讀 repo，發佈的 job 只能寫 Pages、不拿 repo 的程式來跑；只在 `main` 跑；action 固定到 commit 的雜湊；不用任何 secret。`github-pages` 環境只准 `main` 發佈（待驗，見〈平台事實〉）。

## 模組地圖

狀態：已合併｜2026-12-10 加

使用者想一眼看到現在有哪些模組；手寫的架構圖會和程式脫節，所以從 repo 裡的檔自動產生，每次合併跟著網頁一起重畫。

- **不做**：要知道有哪些模組得翻 `modules/`、`adapters/` 的資料夾或[藍圖的分層圖](../plans/product-vision.md)，藍圖畫的是目標，不是現在有的；手機上也看不到。
- **做法**：`tools/module-map.mjs` 讀 `modules/*`、`adapters/*` 的 `manifest.json`（名稱、跑在哪、提供什麼、要什麼資料）與 `apps/*`、`packages/*` 的 `package.json`（名稱、`description`、用到哪些 iStock 自己的套件），由上到下分成外殼、畫面模組、主題、運算模組、核心服務、轉接器、共用底層。外殼、核心服務、共用底層標成「不是模組」、畫虛線框。手機寬度不顯示每個模組的長說明，只留名稱、路徑、提供什麼與要什麼資料。
- `build.mjs` 看到旁邊有 `module-map.mjs` 才加這一節（和「正在做的工作」一樣），工具搬到別的專案時不用帶；說明書讀不到時 `--check` 失敗，CI 在分支上就擋下。
- 新增一個模組不用改這支：說明書寫了 `provides` 就自動分到對的層；不屬於畫面、主題、運算、轉接器的進「其他模組」。`apps/` 底下新的 app 預設當外殼。
- 驗收：`node --test tests/module-map.test.mjs`（分層、問題回報、網頁上每個模組都在、repo 裡每個模組剛好出現一次）；P-1 的跳脫測試加上模組地圖的每個欄位；P-3 加看模組地圖：1200、390、320 寬都沒有橫向捲動、沒有主控台錯誤（2026-12-10 本機通過）。

## 驗收

必過（CI）：

- P-1 `node --test tests/project-dashboard.test.mjs` 通過：格式的每一種錯誤都報出來；進度的算法（整數算、無條件捨去）；每個欄位都跳脫、連結只有白名單；CSP 整串比對；不讀 git remote、`--source` 不收 repo 外面的檔；「正在做的工作」讀得到狀態行、連結接對；workflow 的觸發條件、權限、環境、雜湊與時限，多了也算錯。
- P-2 `check` job 對 repo 的功能地圖真的產生一次網頁。

AI 自己看：

- P-3 用 Playwright 開產生的網頁，電腦寬度（1200）與手機寬度（390）都沒有橫向捲動、主控台沒有錯誤（CSP 沒擋到自己的 style 與 script），篩選按鈕有效。

合併後：

- P-4 照順序：① 合併**之前**，使用者在 repo 的 Settings → Pages 把 Source 選成「GitHub Actions」（AI 的權限讀不到這個設定）；② 看 Settings → Environments 的 `github-pages`，「Deployment branches and tags」只有 `main`（看不到這個環境就按 New environment 建一個叫 `github-pages` 的，分支只選 `main`）；③ 合併，`main` 上的 Pages 綠燈、網頁打得開、和功能地圖一致；④ 在 iOS 的 Safari 開一次（AI 這裡只有 Chromium）。

## 平台事實

| 事實 | 探針 | 結果 |
|---|---|---|
| `github-pages` 環境只准 `main` 發佈，分支上改了 `pages.yml` 也發佈不了 | P-4 ②：看環境的分支限制 | 設成只准 `main`；分支上實際試發佈沒做 |
| Pages 的 Source 選「GitHub Actions」之前合併，第一次的 deploy 會失敗 | 不試，照 P-4 的順序先打開 | — |
| meta 的 CSP 在 iOS 的 Safari 一樣擋得住、也不擋自己的 style 與 script | P-4 ④ | 不擋自己的：iOS 的 Safari 顯示正常；擋不擋得住外來的沒試 |

## 結果

- P-1、P-2：本機通過（2026-12-01）。
- 第一輪獨立審查（Fable 5.2 xhigh，看 a4238d8）：要修 2、建議 6、可不改 7。處理：
  - 要修：第二個里程碑的改動還沒有使用者明確同意，從決定拿掉，改記 backlog〈待處理〉；測試補上改壞的寫法（workflow 多給權限或觸發條件、每個欄位的跳脫、CSP 整串、捨去、格式檢查）。
  - 建議：`--source` 只收 repo 裡的檔；百分比改用整數算；規格補平台事實與 P-4 的順序；D-006 寫明它是 D-002 第 7 點的例外，`quality.md` 補上新的檢查；CI 在分支上真的產生一次網頁，測試涵蓋「正在做的工作」；表在二級標題前、里程碑的狀態和功能不一致、沒有群組、里程碑欄空白、標題順序都會報錯。
  - 可不改，順手修了：320 寬度的橫向捲動、`_site/` 加進 `.gitignore`、環境變數組錯網址的訊息、步數最多 6 位數。其餘（少見的連結寫法、「正在做的工作」的順序與時間格式、`--out` 不清空、註解用字、搬到別的專案時同名的狀態板工具）不改。
- 第二輪審查（Fable 5.2 high，只看 a4238d8..84100be 的修正）：要修 0、建議 4、可不改 7。處理：分支名稱帶 `@` 時 CI 會紅（逐段編碼）；測試補上「Markdown 前面的文字」的跳脫與 `on:` 空行後加的觸發條件、最上層的鍵；第二個里程碑在功能地圖寫明等談定再排；README、workflow 的註解與 D-006 跟上（分支限制改寫成待驗）；可不改的也修了：重複名稱的檢查順序、群組的表沒有列、在根目錄跑測試的誤報、`..` 開頭的資料夾名稱、P-4 ② 看不到環境時怎麼辦。其餘（`progressOf` 直接呼叫的邊界、無害的變異）不改。
- P-3：本機通過：兩種寬度都沒有橫向捲動、沒有主控台錯誤，「進行中」篩選後剩 10 項（2026-12-01）。
- P-4：① ② 合併前設好；③ PR #36 合併後 `main` 上的 Pages 兩個 job 都成功（雲端連不到 github.io，AI 沒打開看）；④ iOS 的 Safari 顯示正常（2026-12-01）。網址在 repo 的 Settings → Pages。
