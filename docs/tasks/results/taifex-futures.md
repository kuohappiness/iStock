# 台指期（含夜盤）進自選股：結果

規格在 [taifex-futures.md](../taifex-futures.md)；這份只放做完之後的結果、量測與審查紀錄（[workflow.md〈每類文件〉](../../workflow.md#每類文件)）。

## 第 0 段：試金鑰（2026-12-14）

在接了永豐行情的伺服器上，夜盤時段跑一次 `istock-admin futures-probe 60`（[PR #213](https://github.com/kuohappiness/iStock/pull/213)）；金鑰照[安裝說明](../../../installer/sinopac-api.md)只開行情權限。結論：**收得到**，不用改金鑰的設定。

### 商品檔

- 期貨清單 2,588 筆，每頁 500 筆、6 頁查完。清單每一筆只有 `code`、`exchange`、`region`、`security_type`、`target_code`。
- `TXFR1`（近月）對應 `TXFL6`，`TXFR2`（次月）對應 `TXFA7`，市場代碼是 `TAIFEX`。清單裡的台指期月份合約有 6 個（`TXFL6`、`TXFA7`、`TXFB7`、`TXFC7`、`TXFF7`、`TXFI7`）。
- `TXFR1` 一檔的資料（`dataset` 是 `TW/FUT`）有這些欄位：`reference`、`limit_up`、`limit_down`（另有 `_2`、`_3`，這次是 null）、`tick`、`tick_value`、`tick_basis`、`multiplier`、`contract_size`、`size_unit`、`decimal_locator`、`delivery_month`、`delivery_date`、`last_trading_date`、`begin_date`、`underlying_code`、`underlying_kind`、`root`、`spec_kind`、`flow_group`、`dynamic_banding`、`quote_ccy`、`name`、`target_code`、`update_date`。換月時看 `last_trading_date`、升降單位看 `tick`，不用自己寫表（第 2、3 段）。

### 歷史 1 分 K

- 最近 7 天 6,153 根，時間都沒帶時區（台北時間），`datetime` 是 K 棒結束的時間。
- 每個小時的根數：日盤 08:46～13:45 一天 300 根；夜盤 15:01～隔天 05:00 一天 840 根；14 點那一小時 0 根。**歷史 K 含夜盤**。
- 查的範圍照 K 棒時間的**日曆日**切，不是照交易日：查 7 天前到今天，拿到的第一根是 7 天前日盤的 08:46，最後一根是今天已經開始的夜盤，範圍外的 0 根。第 5 段用交易日查時，起點要往前多查一天（前一晚的夜盤），終點的夜盤要歸到下一個交易日。

### 推播

- 訂閱帶 `code: TXFR1` 加 `target_code: TXFL6`，成交與五檔都訂得到、退得掉（`success: true`）。60 秒收到五檔 309 個、成交 7 個、心跳 2 個；代號是 `TXFR1` 或 `TXFL6` 的 316 個。
- 事件名稱：成交 `tick_fop`、五檔 `bidask_fop`；心跳是有名稱的事件 `heartbeat`（欄位 `connection_id`、`timestamp`、`type`）。
- `tick_fop` 的欄位：`close`、`open`、`high`、`low`、`avg_price`、`volume`、`total_volume`、`amount`、`total_amount`、`price_chg`、`pct_chg`、`chg_type`、`tick_type`、`bid_side_total_vol`、`ask_side_total_vol`、`underlying_price`、`simtrade`（試撮）、`date`、`time`、`code`。價格是文字、量是數字，和股票的 `tick_stk` 同一種寫法。
- `bidask_fop` 的欄位：`bid_price`、`bid_volume`、`ask_price`、`ask_volume`（陣列）、`diff_bid_vol`、`diff_ask_vol`、`bid_total_vol`、`ask_total_vol`、`first_derived_bid_price`、`first_derived_bid_vol`、`first_derived_ask_price`、`first_derived_ask_vol`、`underlying_price`、`simtrade`、`date`、`time`、`code`。

### 還沒看到的

- `reference` 是不是前一天日盤的結算價、什麼時候換成新的：只讀了欄位名稱，沒讀值。第 2 段用快照或歷史 K 對一次。

### 結算日的夜盤再跑一次（2026-12-16）

- **換約成立**：結算日 15:00 之後的夜盤，`TXFR1` 對應 `TXFA7`、`TXFR2` 對應 `TXFB7`，訂閱 `TXFR1` 照樣收得到成交與五檔（60 秒五檔 254 個、成交 6 個）。第 3 段換約時照 `TXFR1` 的 `target_code` 改訂就好。
- **清單裡到期的月份還在**：`TXFL6` 已經不在 `TXFR1`、`TXFR2` 的對應裡，但期貨清單的月份合約仍列著它（6 個，清單共 2,570 筆）。第 3 段判斷「哪個月份還在交易」不能看它在不在清單，要看 `TXFR1` 的對應或 `last_trading_date`。
- 歷史 1 分 K 最近 7 天 6,518 根，仍然含夜盤（跨午夜到 05:00）、時間沒帶時區；日盤一天仍是 300 根。

## 第 1 段：市場模組的格式與台股市場模組

分成 1a、1b 兩個 PR，為什麼這樣分見[規格〈第 1 段的介面〉](../taifex-futures.md#第-1-段的介面)。

### 1a 規則搬進市場模組

[PR #292](https://github.com/kuohappiness/iStock/pull/292)，2026-12-22。台股看起來和以前完全一樣，沒有新的功能。

**選了哪個介面**：市場規則是 `modules/market-*` 說明書裡的資料（[核心格式 4.1](../../plans/core-formats.md#41-市場模組-markets)），核心一份、每個市場各記一個交易日；比過的另外兩種做法在規格裡。

做了什麼：

- `modules/market-tw`：台股（`TWSE`、`TPEX`）與模擬行情（`SIM`）的時段、休市日、升降單位、交易單位，大盤指數（`kind: index`）一起在裡面。休市日與升降單位的出處寫在那個模組的 README。
- `modules/market-taifex`：只有日盤 08:45～13:45 的佔位，和搬之前一樣；**休市日的表還是空的**（抄一份台股的就變成兩份，第 2 段填期交所的），現在沒有東西接到它。
- `packages/model/src/market.ts`（登記與查規則）、`market-days.ts`（一個時間點屬於哪一段、哪個交易日、什麼時候換日、什麼階段）、`market-check.ts`（說明書寫錯時 `pnpm check` 擋下）。舊的固定清單全部拿掉，沒有留轉出。
- 核心（`apps/server/src/core/`）的 K 棒、換日、快照時段、盤中保持清醒、市場狀態、補 K 的範圍、除權息偵測都改問市場規則；換日就開盤的市場（期貨 15:00），換日途中收到的成交先留著，換好再處理。
- 每個程式的進入點第一行先裝上市場規則（伺服器、背景執行緒、小工具 `apps/server/src/markets.ts`，網頁 `apps/web/src/markets.ts`）；漏了就在第一次用到時丟出錯誤。

還沒做（寫在規格裡，不是漏掉）：兩個市場同時跑（1b）；畫面上寫死的 09:00 與 270 分鐘、畫線擋 `TAIFEX` 的特判（第 4 段）；颱風臨時休市標在夜盤開始之後的改歸屬、好幾段的市場日 K 由 1 分 K 合（第 2 段）。

**測試**：原有的測試除了改名的常數以外沒有改預期值，全部通過，單元測試在 UTC、Asia/Taipei、America/New_York 各跑一次；畫面測試 313 項通過。新加 41 項：台股搬家前後一樣（時段、換日、階段、快照的時段逐一列出）、假的夜盤市場（15:00 換日、跨午夜、隔著週末與長假、凌晨重開、休市）、日光節約時間、說明書寫錯的擋得住。

**改壞檢驗**：照高風險範圍，自己把 72 處改壞看測試會不會失敗。

| 結果 | 幾處 | 說明 |
|---|---|---|
| 原本就擋得住 | 40 | |
| 漏掉、補了測試 | 24 | 夜盤的水位與臨時休市、收盤後延後成交的補 K 時刻、收盤前試撮何時拿掉、ETF 的升降單位、背景執行緒忘了裝規則等；補了以後都擋得住 |
| 多餘的程式，拿掉或寫簡單 | 3 | 重複的檢查與重複的載入 |
| 改了也沒有差別 | 5 | 例如換日比開盤早一小時的市場，換日時把 K 棒的起點往前算不會變；休市日表沒有的年份多判斷一次 |

**獨立查核**

第 1 輪（2026-12-22，使用者電腦上的 Codex `gpt-6.2-sol` high，審 `d4bb778`）：P0 0 條、P1 5 條、P2 3 條，都對照程式確認屬實，全部修好並補了測試。台股沒有發現退步：它把換日、階段、提醒時段、K 棒歸屬與快照時段和搬之前比了 155,574 次都一致，休市日與升降單位逐項相符。5 條 P1 都是台股碰不到的夜盤邊界：

| # | 問題 | 怎麼修 |
|---|---|---|
| 1 | 換日途中收到成交、接著斷線：斷線先處理，那幾筆漏進 K 棒 | 斷線與重連的狀態排在留著的成交後面，照順序處理 |
| 2 | 開盤前斷線、開盤後十幾毫秒接回：第一根 K 棒標成完整 | 每一檔記著從什麼時候起沒有斷過，開盤那一刻沒在收的不往前算；開盤後才訂到的也是 |
| 3 | 留著成交時電腦睡過下一次換日：舊成交寫進新的快照 | 不是今天這個交易日的丟掉；同一天醒來的，睡著那段記成缺口 |
| 4 | 當天開、過了午夜才收的市場，凌晨重開不補 K | 時段多記一個「收完那一刻的日期」，補 K 的判斷與查詢範圍都用它 |
| 5 | 和平常不一樣的那一天，時段疊到前一個交易日也通過檢查 | 放回前後兩個交易日中間再查一次；重疊改從 `preopen` 算起 |

3 條 P2：升降單位的分界不在價位上、固定時差只抽查四天、網頁只認 `market-` 開頭的資料夾，也都改了。自己多加的一條：時間比現在晚很多的成交不留（不然會擋住後面的斷線狀態）。修的地方另外改壞 17 處，漏掉的 2 處補了測試，都擋得住。

第 2 輪：進行中。
