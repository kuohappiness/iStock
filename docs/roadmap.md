# 開發現況

開工只讀〈現在在哪裡〉。每類文件怎麼用見 [workflow.md](workflow.md)。

〈現在在哪裡〉〈等觸發點〉〈已完成〉由 `node tools/status-board.mjs` 從 `docs/tasks/`、`docs/plans/` 每份入口的狀態行產生，不手改：改入口的狀態行，再跑工具。

## 現在在哪裡

| 工作 | 狀態 | 下一步 | 等誰 | 入口 |
|---|---|---|---|---|
| 核心格式草案：標準資料模型與模組說明書 | 規劃中 | 第 4 步的骨架用它跑過、量過速度，改好再寫成決定 | AI（第 4 步） | [入口](plans/core-formats.md) |
| 產品願景與架構藍圖 | 規劃中 | 第 4 步「能動的骨架」照[規格](tasks/skeleton.md)開工 | AI | [入口](plans/product-vision.md) |
| 畫面設計 | 討論中 | 和使用者逐一談各畫面的細節，談定的寫進〈談定、還沒做〉，做完搬進〈現在的樣子〉 | 使用者 | [入口](plans/ui-design.md) |
| 全市場 1 分 K：每天存、往前回補、放進 K 棒資料模組 | 實作中 | M3 第一次試跑做完（流量見〈結果〉），收盤後改用五成；設好同步的資料夾，再量最早的日子與硬碟用量 | 使用者（更新、設定同步的資料夾）、AI | [入口](tasks/minute-kbars.md) |
| 第一個里程碑：能動的骨架 | 實作中 | 回顧的改善建議一項一項做；收尾的第 1、2、4 項 | AI | [入口](tasks/skeleton.md) |
| 行情停了卻沒斷線：核心自己發現、重連 | 實作中 | 雲端寫好程式與測試、獨立查核；之後一個交易日在基準機上看 log 驗證 | AI | [入口](tasks/stale-feed.md) |

## 等觸發點

| 工作 | 觸發點 | 入口 |
|---|---|---|
| 參考 Shioaji Pro 的優化計畫 | 2026-12-07 每週額度重置後，照〈第一步〉逐點評估輸給 Shioaji Pro 或還沒證明贏的地方 | [入口](plans/shioaji-pro-optimization.md) |

## 已完成

最新的在最上面，由 `node tools/status-board.mjs` 產生。

| 日期 | 工作 |
|---|---|
| 2026-12-10 | **第一版第一批：每天看盤一定用到的五件事**：第一批五件事做完、盤中實機驗過，開始天天用；核心格式草案的寫回交給骨架收尾（已合併，[入口](tasks/first-release-batch1.md)） |
| 2026-12-08 | **每個週期自訂多條均線（均線模組）**：每個週期自訂多條均線（MA、EMA），設定跟著使用者走；效能（MA-8）的筆電量測與 iPhone、iPad 上看一次記在 backlog 技術債（已合併，[入口](tasks/ma-lines.md)） |
| 2026-12-07 | **FinLab 轉接器：多年日 K 與除權息**：登入與 Python 環境留給 FinLab 模組群；範圍改變，補日 K 與除權息改由交易所的資料提供，程式已刪（已結案，[入口](tasks/finlab-adapter.md)） |
| 2026-12-07 | **證交所與櫃買中心的公開資料轉接器：多年日 K 與除權息**：洗乾淨的日 K 與價格調整做成 K 棒資料模組，放上私人 repo，每天自動更新（已合併，[入口](tasks/twse-tpex-adapter.md)） |
| 2026-12-01 | **專案總覽網頁**：專案總覽網頁每次合併到 main 自動發佈（PR #36）（已合併，[入口](tasks/project-dashboard.md)） |

## 更早的已完成

狀態板改由 `tools/status-board.mjs` 產生（2026-11-30）之前手寫的列，最新的在最上面；工具不動這一節，也不再加列。

| 日期 | 工作 |
|---|---|
| 2026-11-30 | 資訊外流防範措施：打開「缺清單就擋」，補上私人字詞清單的保護（不拿掉、不印出清單的環境變數；萬用字元、`.local` 資料夾與直譯器的程式碼也擋）。C 批跟著產品程式做，記在 [backlog 的技術債](backlog.md#技術債) |
| 2026-11-30 | 開工前規劃的第 3 步：核心格式的草案（標準資料模型、模組說明書、轉接器的能力宣告），和第 2 步同時進行，再補上 D-004 定的寫法；還是草案，第 4 步的骨架跑過再定案（[核心格式草案](plans/core-formats.md)、[PR #14](https://github.com/kuohappiness/iStock/pull/14)） |
| 2026-11-30 | 開工前規劃的第 2 步：技術選型。前後端都用 TypeScript，伺服器 Node.js、前端 Svelte 5、SQLite、經 Tailscale 連回、pnpm workspace；兩個模型各自想一輪後合併，沒參與的審查者與 Codex 審過，並在雲端量過各執行環境的記憶體（[D-004](decisions/D-004.md)、[PR #11](https://github.com/kuohappiness/iStock/pull/11)） |
| 2026-11-29 | 開工前規劃的第 1 步：查證架構前提。主力行情先用永豐、台新當第二來源；伺服器語言不被券商綁住；iPhone、iPad 的網頁 App 做得到推播、本機資料與私人網路；Windows 當伺服器的做法；申請券商 API 的步驟（[藍圖〈第 1 步的查證結果〉](plans/product-vision.md#第-1-步的查證結果2026-11-29)） |
| 2026-11-29 | 資訊外流防範措施 B1、B2：Claude 的 hook 擋繞過檢查與直接寫上 GitHub 的路，提交與推送前的外流偵測、私人字詞清單（[PR #5](https://github.com/kuohappiness/iStock/pull/5)、[PR #6](https://github.com/kuohappiness/iStock/pull/6)，各經三次獨立查核） |
| 2026-11-29 | 第一次設定：八題答完、雲端環境、`main` 的保護規則、自動合併都設好並核對通過（[D-001〈核對結果〉](decisions/D-001.md#核對結果)） |
