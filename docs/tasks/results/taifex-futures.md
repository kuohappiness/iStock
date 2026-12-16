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
