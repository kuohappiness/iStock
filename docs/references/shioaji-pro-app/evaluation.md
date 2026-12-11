# Shioaji Pro 與 iStock 的比較評估

2026-12-02｜讀的版本見 [README](README.md)｜iStock 對照 `main` 的 `102ca39`

## 結論

不需要重構。Shioaji Pro 是功能很多、做得很細的單機交易終端；iStock 是自架伺服器、多裝置、模組化的看盤平台。架構上 iStock 在模組化、跨裝置、K 線歷史、安全與隱私明顯比較好；功能數量、外觀與成熟度它遠遠領先，要靠一個個模組追上，不是改架構能解決的。

它在架構上唯一贏的地方：只用一台電腦時，它少一個伺服器程序。這是 iStock 為了「手機、平板也能看，App 關著也能提醒」付的代價，[D-004](../../decisions/D-004.md) 第 1 點已經留了退路。

## 它是什麼

畫面直接連本機的 `shioaji` 程式（HTTP 加 SSE 串流），自己沒有後端；桌面版用 Tauri 包成安裝檔，裡面附 `shioaji`。

```text
Shioaji Pro： 畫面（瀏覽器或 Tauri 視窗）──HTTP＋SSE──▶ shioaji（行情、帳務、下單）──▶ 永豐
iStock：      手機、平板、電腦的網頁 App ──Tailscale──▶ iStock 伺服器（核心、資料庫、提醒）
                                                   ──▶ 轉接器 ──▶ shioaji（只給行情金鑰）
```

| 項目 | Shioaji Pro | iStock |
| --- | --- | --- |
| 畫面技術 | React 19、Vite 8、vanilla-extract | Svelte 5、Vite 8 |
| 圖表 | Lightweight Charts v5 | Lightweight Charts v5 |
| 版面 | react-grid-layout（格子） | dockview（分頁、分割、浮動） |
| 後端 | 沒有，直接連 shioaji | Node.js 伺服器加 SQLite |
| 程式量（不含測試） | 約 14 萬行 TypeScript、6.1 MB | 約 1.7 萬行 |
| 測試檔 | 407 個 | 53 個 |
| 面板或模組 | 35 種面板 | 5 個畫面模組、1 個指標模組 |
| 市場 | 台股、期貨、選擇權、美股 | 台股 |
| 下單 | 有，也有 AI 下單 | 沒有（最後才做，預設關閉） |
| 平台 | Windows、macOS、Linux 桌面 | Windows、iPhone、iPad（網頁 App） |

開源的只有畫面；桌面外殼、AI Agent、策略回測放在私有 repo，只發安裝檔，功能分 free、vip 兩級。

## 逐點比較

21 點裡 iStock 在 14 點比較好（其中 4 點還只是設計上、待實測），3 點輸，3 點各有長處或方向不同，1 點差不多（代號搜尋）。

| 面向 | Shioaji Pro | iStock | 誰好 | iStock 要怎麼做 |
| --- | --- | --- | --- | --- |
| 報價跳動 | 收到就存，每 50 毫秒通知 React，有變的列整列重畫 | 不經框架，每個畫面合併一次，只改變動的格子 | iStock（設計上） | 維持；第 8 段用真行情量 |
| 切換個股 | 每次向 shioaji 要歷史，只在記憶體留 60 秒 | 伺服器有資料庫，裝置有 IndexedDB；模擬行情 p95：iPhone 49、iPad 58 毫秒 | iStock | 真行情下再量 |
| 單機省資源 | 畫面加 shioaji，兩個程序 | 多一個 Node 伺服器（雲端模擬量到 64 MB） | Shioaji Pro | 照 D-004 退路 |
| 畫面程式大小 | `App.tsx` 一次引入 92 個檔，只有 1 處用到才載入 | 一開只載 41 KB（壓縮後），版面、K 線、模組用到才載入 | iStock | 維持 |
| 模組化 | 35 種面板寫死在一個型別與兩個 switch；它的 modules 是閉源付費功能在建置時塞進去 | 每個模組一份說明書，只能引用 SDK，檢查會擋 | iStock | 維持 |
| 行情來源 | 全程直接用永豐的欄位；美股另寫一套路徑 | 標準資料模型加轉接器能力宣告 | iStock | 維持；市場規則也要做成模組（優化計畫 A1） |
| K 線週期 | 固定 1、5、15、60 分與日 K，沒有週、月 K | 週期是參數 | iStock | 維持 |
| 日 K 與多年歷史 | 日 K 由 1 分 K 自己合，240 天一次抓（它的註解：期貨一年約 28 萬根、18 MB），最多 3 年，沒有還原權息 | 規格有日週月還原權息，多年資料靠 FinLab 或交易所 | iStock（設計上），資料來源還沒接 | 接多年日 K |
| 跨裝置 | 只有桌面；沒有手機版面、沒有 PWA；它自己的驗收寫 650 px 寬會被裁切 | 網頁 App、手機單欄，iPhone 與 iPad 實測過 | iStock | 維持 |
| 遠端連回 | 要遠端用就得把能下單的 shioaji 開到網路上 | 伺服器只聽本機，Tailscale 加裝置配對 | iStock | 維持 |
| App 關掉時的提醒 | 到價警示、停損停利在 App 裡跑，關掉就停，也不推到手機 | 伺服器跑，App 關著也推到手機；第一批第 6 段實機從成交到 iPhone 收到 0.9～1.5 秒，伺服器自己只花 6～12 毫秒；行情中斷、電腦睡著會推通知並補查 | iStock | 第一批做完（[第 6 段的結果](../../tasks/results/first-release-batch1.md#第-6-段)）；斷網 90 秒以內抓不到記在 backlog |
| 金鑰權限 | 同一支 shioaji 有行情、帳務、下單權限與 CA 憑證 | 只給行情權限的金鑰 | iStock | 維持 |
| 本機連線 | shioaji 只聽本機，沒開 `--auth`，靠它自己的來源檢查 | 開 `--auth`，還核對聽埠的是自己啟動的程式 | iStock | 維持 |
| 金鑰保存 | 系統鑰匙圈，不能用時退成明文檔 | DPAPI 加服務帳號，和資料庫分開 | iStock | 維持 |
| 使用者自寫的程式 | 自訂指標用 `new Function` 在主執行緒跑，碰得到下單；只有存檔前的驗證在背景執行緒 | 還沒做 | 都還不夠 | 做時一律在背景執行緒，不給網路與帳務 |
| 隱私 | 正式版建置帶入 Google Analytics（每 60 秒一次心跳）與 Statsig；字型從 Google 下載 | 不送任何使用資料，用系統字型，有 CSP | iStock | 維持 |
| AI 下單 | 有，正式環境可選「自動」 | 不做，每一筆人工確認 | 方向不同 | 照 AGENTS.md 底線 |
| 功能數量 | 35 種面板：下單、閃電單、畫圖、21 種指標、自寫指標、產業熱力圖、盤中雷達、回放、期權、美股 | 自選股、K 線、均線、五檔、逐筆 | Shioaji Pro，遠遠領先 | 優化計畫 B、C |
| 外觀 | 深、純黑、淺三種主題乘台式或美式漲跌色，字級可調 | 預設「專業高密度」的純黑與純白兩套，跟著系統切；主題由模組提供（加一個模組就多一套）；每個顏色、漲紅跌綠 ⇄ 漲綠跌紅、整體與價格字級、表格疏密、圓角、閃色長短與字型都能在設定頁改，存在每台裝置上；文字對比都過 WCAG AA（[第一批第 5 段](../../tasks/first-release-batch1.md#第-5-段套用挑好的設計樣式自訂)） | 能調的 iStock 比較多；好不好看要使用者並排看（它的畫面要連真的行情，沒截圖） | 使用者在實機上並排看一次 |
| 代號搜尋 | ⌘K 指令列，代號與中文名 | ⌘K、Ctrl+K，iPhone、iPad 點上方的「搜尋」；代號與中文名、全形半形不分；選了切連動群組，或直接加進自選股；3,000 檔、CPU 降速 4 倍時每打一個字 p95 30 毫秒（模擬行情，[第一批 3a](../../tasks/first-release-batch1.md#3a-代號搜尋)） | 差不多（iStock 多了手機與直接加進自選股；它的反應時間要連真的行情才看得到，沒比） | 第 6 段用真的商品清單再量一次 |
| 成熟度與流程 | v0.1.61、安裝檔、簽章自動更新；407 個測試檔、7 篇 ADR、詞彙表 | 骨架第 8 段；53 個測試檔、決定檔、變異測試、外流檢查 | 成熟度它好；外流防護我們好 | 優化計畫 D |

- **報價跳動**：它刻意用 50 毫秒計時器、不用每個畫面一次，因為開盤時 React 19 會判成無限更新、整頁當掉（`src/lib/stream.ts` 的註解）。這正是 D-004「高頻行情不經過框架」要避開的事。
- **單機省資源**：對方沒公開記憶體數字，iStock 的伺服器也還沒在基準機上量，現在說不出差多少；第 8 段量完才知道。
- **模組化**：它加一個面板要改 `workspace.ts` 的型別、`App.tsx` 兩個 switch 與面板清單；iStock 加一個模組不用改核心。

## 授權

它用 AGPL-3.0：複製它一段程式，iStock 整套就變成衍生作品，必須全部改用 AGPL-3.0，連在一起的模組也是，而且改不回來。所以照 [D-007](../../decisions/D-007.md)：程式碼、文件原文與圖不複製，只借做法與事實，自己重寫。事實（API 有哪些端點、限制多少、交易所資料的坑）不受著作權保護。

## 值得借的地方

做法都照 D-007 自己重寫；排進哪一期見[優化計畫](../../plans/shioaji-pro-optimization.md)。

### 基礎與資料

1. **shioaji 我們沒用到的端點**：`/api/v1/data/scanner`（排行）、`/api/v1/data/index_components` 查詢與串流（指數成分貢獻）、`/api/v1/stream/subscribe/kbars`（1.7.7 起的即時 1 分 K）、`/api/v1/data/credit_enquire`、`short_stock_sources`、`regulatory_punish`（融資券、借券、處置股）、`/api/v1/monitor/metrics`、`/api/v1/monitor/subscriptions`、`/api/v1/watchlist`（永豐雲端自選股）。行情權限的金鑰呼叫得到哪些，還沒驗。
2. **交易所日 K 的研究**（它的 `docs/design/daily-kbar-data-plan.md`，2026-08 實測，我們還沒驗）：
    - 授權：三所網站預設禁止爬取與轉發，但掛在政府資料開放平台的資料集用政府資料開放授權，可轉發、可商用，要標出處；舊的歷史端點不在開放清單，自用合規，大量轉發是灰色地帶。
    - 起始日：證交所全市場單日 2004-02-11、單檔逐月 2010-01-04；櫃買全市場單日 2007-04-23；期交所期貨 1998-07。除權息：證交所 2003 起（舊格式不同）、櫃買 2011 起。
    - 限速：證交所約每 5 秒 3 次，超過封 IP；期交所連發 4 次就擋，間隔 3～5 秒安全。
    - 坑：民國與西元日期混用、千分位字串、錯誤也回 HTTP 200（要看 `stat`）、櫃買日期超過範圍會靜默回最新一天（必須檢查回應裡的日期）、櫃買兩個端點量的單位不同（張與股）、CSV 是 Big5。
3. **查詢紀律**（它的 ADR 0001 與 API 用量盤點）：建底查一次、之後靠串流；不輪詢；重連不重查；額度用完不重試；同一個查詢進行中就共用；失敗保留舊資料；晚到的舊回應丟掉。它一開始到處輪詢，後來花了 20 幾個 PR 收回來；iStock 的 D-004 一開始就定了「能訂閱就不輪詢」。
4. **白畫面保護**：程式在舊瀏覽器載不起來時顯示錯誤，而不是一片白。

### 看盤功能

| # | 借什麼 | iStock 放在哪 |
| --- | --- | --- |
| 5 | ⌘K 指令列搜尋商品（支援中文名） | 代號搜尋直接做成指令列 |
| 6 | 自選股：迷你走勢圖、列備註、拖曳排序、只在真的成交時閃 | 自選股模組 |
| 7 | 版面：命名儲存、內建幾組預設、每個面板可連動或鎖定商品、彈出成獨立視窗給多螢幕 | 版面 |
| 8 | 市場脈動（指數成分貢獻）、產業熱力圖（面積＝成交值、顏色＝漲跌）、盤中雷達 | 大盤模組，資料用第 1 項的端點 |
| 9 | 分價量表加內外盤比 | 個股頁 |
| 10 | 行情回放（1～100 倍速） | 新模組，第 8 段已經在錄行情 |
| 11 | 畫線：錨點存「時間、價格」不存第幾根，切週期不跑位；期貨用根代碼存，換月仍有效 | 畫線模組的規格 |
| 12 | 自寫指標（JavaScript 加指標函式庫） | 運算模組，一律在背景執行緒 |
| 13 | 主題：深、純黑、淺 × 台式、美式漲跌色 × 字級 | 樣式模組 |
| 14 | 隱私模式：一鍵遮住帳號與金額 | 交易紀錄模組 |

### 安裝與下單

| # | 借什麼 | iStock 放在哪 |
| --- | --- | --- |
| 15 | 申請 API 金鑰的導覽：一步一步帶、每個欄位說明、做完列出還缺什麼 | 安裝精靈（不嵌券商網站，照 `installer/sinopac-api.md` 帶著做、做完檢查） |
| 16 | 下單安全：單筆上限、日虧上限、一鍵鎖單、兩段確認、斷線自動鎖下單鍵、刪單「已送出未確認」不重送、重開後已穿價的觸價單要人選 | 下單模組的規格 |

## iStock 現在就有的缺口

對照它的程式查到永豐轉接器四個缺口，交給骨架第 8 段處理（[骨架的規格〈第 8 段〉](../../tasks/skeleton.md#第-8-段接真的來源永豐的轉接器在基準機上量)）：

1. 串流沒有「太久沒聲音」的偵測：它的註解說 shioaji 的 SSE 每 30 秒送一次心跳，它 75 秒沒收到就關掉重連；iStock 的 `client.ts` 只有請求逾時。
2. 重送訂閱沒限速：`adapter.ts` 斷線後把全部訂閱一個接一個送；它照每 5 秒 40 個送。
3. 沒關 shioaji 的每筆請求 log：它的註解說 `SJ_HTTP_LOG=false` 從 1.7.2 起無效，要 `RUST_LOG=warn`，否則一天可達約 100 MB。
4. 永豐限制的數字兩邊讀的不一樣：骨架規格寫「查詢合計每 10 秒 50 次」，它寫「行情 5 秒 50 次、帳務 5 秒 25 次、委託 10 秒 250 次」。iStock 的排程器用每 10 秒 10 次，兩版都在範圍內；握手時重讀官網。

## 要不要重構

不要。照它的做法（畫面直接連 shioaji）：手機、平板要連回來就得把能下單的程式開到網路上，和安全最優先衝突；App 關掉就沒有提醒、沒地方存多年日 K；只能接永豐，它寫美股時就是另寫一套。只換畫面框架（Svelte 換 React）也沒理由：授權上本來就不能拿它的元件，它自己也因為 React 在開盤時當掉才改成 50 毫秒重畫一次。

會改口建議重構的情況：第 8 段量到伺服器在基準機上遠超過 150 MB 或 CPU 1%，而且換 Bun、改 Rust 熱點都壓不下來；到時也只重構伺服器那一層。

## 沒驗證的

- 它的速度與記憶體：沒執行、沒建置（建置會跑它的程式，被環境的安全設定擋下）。「畫面程式大小」是看原始碼與載入方式，iStock 的 41 KB 是實際建置的。
- 它程式註解裡的 shioaji 行為（心跳 30 秒、`RUST_LOG`、每 5 秒 50 個訂閱）：第 8 段握手時驗。
- 交易所日 K 的事實：接之前自己再測。
- 行情權限的金鑰能不能用第 1 項那些端點。

讀過的檔（連到它的 `main`）：

- 說明：[README](https://github.com/Sinotrade/shioaji-pro-app/blob/main/README.md)、[詞彙表](https://github.com/Sinotrade/shioaji-pro-app/blob/main/CONTEXT.md)、[開發規範](https://github.com/Sinotrade/shioaji-pro-app/blob/main/docs/DEV.md)
- 行情：[串流](https://github.com/Sinotrade/shioaji-pro-app/blob/main/src/lib/stream.ts)、[多視窗共用串流](https://github.com/Sinotrade/shioaji-pro-app/blob/main/src/lib/shared-stream.ts)、[API 呼叫](https://github.com/Sinotrade/shioaji-pro-app/blob/main/src/lib/shioaji.ts)
- 模組與版面：[版面](https://github.com/Sinotrade/shioaji-pro-app/blob/main/src/lib/workspace.ts)、[主程式](https://github.com/Sinotrade/shioaji-pro-app/blob/main/src/App.tsx)、[功能分級](https://github.com/Sinotrade/shioaji-pro-app/blob/main/src/lib/features.ts)、[建置設定](https://github.com/Sinotrade/shioaji-pro-app/blob/main/vite.config.ts)
- K 線與指標：[K 線圖](https://github.com/Sinotrade/shioaji-pro-app/blob/main/src/components/candle-chart.tsx)、[歷史快取](https://github.com/Sinotrade/shioaji-pro-app/blob/main/src/lib/chart-history.ts)、[自寫指標](https://github.com/Sinotrade/shioaji-pro-app/blob/main/src/lib/custom-indicators.ts)
- 安全與隱私：[桌面外殼介面](https://github.com/Sinotrade/shioaji-pro-app/blob/main/src/lib/tauri.ts)、[金鑰保存](https://github.com/Sinotrade/shioaji-pro-app/blob/main/src/lib/desktop-credentials.ts)、[使用統計](https://github.com/Sinotrade/shioaji-pro-app/blob/main/src/lib/analytics.ts)、[AI 下單的威脅模型](https://github.com/Sinotrade/shioaji-pro-app/tree/main/docs)（`docs/` 裡的 agent harness threat model）、[發佈流程](https://github.com/Sinotrade/shioaji-pro-app/blob/main/.github/workflows/release.yml)
- 設計與驗收：[指數成分的查詢紀律（ADR 0001）](https://github.com/Sinotrade/shioaji-pro-app/blob/main/docs/adr/0001-index-components-query-discipline.md)、[日 K 資料規劃](https://github.com/Sinotrade/shioaji-pro-app/blob/main/docs/design/daily-kbar-data-plan.md)、[監控面板](https://github.com/Sinotrade/shioaji-pro-app/blob/main/docs/design/debug-monitor.md)、[選擇權報價範圍](https://github.com/Sinotrade/shioaji-pro-app/blob/main/docs/design/option-chain-range.md)、[API 用量盤點](https://github.com/Sinotrade/shioaji-pro-app/blob/main/docs/qa/api-usage.md)
