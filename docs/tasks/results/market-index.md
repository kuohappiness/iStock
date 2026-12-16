# 大盤指數（加權、櫃買）：結果

規格在 [market-index.md](../market-index.md)；這份只放做完之後的結果、量測與審查紀錄（[workflow.md〈每類文件〉](../../workflow.md#每類文件)）。

## 第 0 段：試指數（2026-12-16）

在接了永豐行情的伺服器上，盤中跑 `istock-admin index-probe 60`；金鑰照[安裝說明](../../../installer/sinopac-api.md)只開行情權限。只記欄位名稱、筆數與時間，沒有留下任何點數。結論：**收得到**，不用改金鑰的設定。但代號和訂法要照官方套件的寫法，舊的寫法收不到推播。

- 第一版（[PR #238](https://github.com/kuohappiness/iStock/pull/238)）用永豐舊的代號 `001`、`101` 訂 Tick 與 BidAsk。訂閱都回 `success: true`，但盤中 60 秒指數的推播 0 筆。
- 第二版（[PR #248](https://github.com/kuohappiness/iStock/pull/248)）改照官方套件 shioaji 1.8.1 的型別檔：台股指數的推播是 `QuoteIdxV1`（topic `QUO/v1/IND`），代號是 `IX0001`（TSE）、`IX0043`（OTC）。用 `IX0001`、`IX0043` 訂 `quote_type: Quote`，收得到。

### 代號

- 指數清單（`security_type: IND`）共 227 筆，1 頁查完，其中 TSE 181 筆、OTC 45 筆、TAIFEX 1 筆。每一筆只有 `code`、`exchange`、`region`、`security_type`、`target_code` 這幾個欄位，`target_code` 都是 null。
- 加權是 `IX0001`，市場 `TSE`；櫃買是 `IX0043`，市場 `OTC`。清單裡沒有 `001`、`101`、`TSE001`、`OTC101`。
- 永豐的代號和規格定的 `IX` 那一套是同一套（加權 `TWSE:IX0001`、櫃買 `TPEX:IX0043`），轉接器不用另外對照。
- 舊寫法 `001`、`101` 不用：
  - 查商品資料回 404。
  - 1 分 K 抓得到，但和 `IX0001`、`IX0043` 不是同一串：前幾個收盤日的 1 分 K 比對結果是 different，每天最後一根到 13:30。
  - 訂 Quote 會回 success，但 60 秒收到 0 筆。

### 商品資料（`/api/v1/data/contracts/{code}/info`）

- `IX0001`、`IX0043` 都查得到：`dataset` 是 `TW/IND`，名稱分別是「發行量加權股價指數」「櫃買指數」。
- `reference` 有值（數字），**昨收可以直接用 `reference`**，和股票一樣。
- 欄位：`close_time`、`code`、`dataset`、`exchange`、`name`、`open_time`、`reference`、`region`、`security_type`、`target_code`（null）、`update_date`。

### 歷史 1 分 K

- 最近 7 天：`IX0001`、`IX0043` 各 1,542 根，跨 6 天，最後一根是跑的當下那一分鐘。時間都沒帶時區（台北時間）。
- 完整的一天 272 根：
  - 9 點那一小時 59 根，從 09:01 開始。
  - 10、11、12 點各 60 根。
  - 13 點 33 根，最後一根是 **13:34**（收盤 13:30 之後還有幾根）。
  - 舊寫法 `001` 一天 267 根，到 13:30 為止。
- 往前查 30 天、半年，以及 1、2、3、5、7 年前，各查一段 10 天，**每一段都有**，最早查到 2019-12。永豐的歷史 K 只有 1 分 K，日 K 從 1 分 K 合，至少接得上 7 年。
- 介面說明裡，歷史 K 的請求比轉接器現在送的多 `contract.region`、`contract.target_code`、`sessions` 三個欄位。

### 快照（`/api/v1/data/snapshots`）

- 指數收得到快照，`IX0001`、`IX0043` 各回 1 列。
- 欄位和股票的快照一樣：`amount`、`average_price`、`buy_price`、`buy_volume`、`change_price`、`change_rate`、`change_type`、`close`、`code`、`datetime`、`exchange`、`high`、`low`、`open`、`region`、`sell_price`、`sell_volume`、`tick_type`、`total_amount`、`total_volume`、`volume`、`volume_ratio`、`yesterday_volume`。
- 盤中值不是 0 的欄位：`amount`、`change_price`、`change_rate`、`close`、`high`、`low`、`open`、`total_amount`、`total_volume`、`volume`、`volume_ratio`、`yesterday_volume`。
- `close − change_price` 也算得出昨收。

### 推播

- 訂閱：
  - `IX0001`、`IX0043` 的 `Quote` 與 `Tick` 都回 `success: true`，也都退得掉。
  - 60 秒收到 `quote_idx` 24 個，兩檔各 12 個，大約 **5 秒一個**。
  - Tick 沒有收到任何指數的事件。
- 事件名稱是 `quote_idx`，共 60 個欄位，**名稱是大寫開頭**，和股票的 `tick_stk` 不一樣：
  - 價格：`Open`、`High`、`Low`、`Close`、`Reference`，都是文字。
  - 量與金額：`Volume`、`VolSum`、`Amount`、`AmountSum`、`EstimateAmountSum`、`PrevAmountSum`，量是數字，金額是文字。
  - 筆數：`Count`、`CountSum`。
  - 家數：`Raise`、`RaiseStop`、`Fall`、`FallStop`、`Flat`、`NoTrade`。
  - 時間：`Date`、`Time`、`PrevDate`。
  - 代號：`code`、`exchange`。
  - 其他是分類的成交統計：`Buy*`、`Sell*`、`Stock*`、`Fund*`、`Bull*`、`Bear*`、`Fixed*`、`TIB*`，各有 `Amount`、`Count`、`Volume` 系列。
- 有量（`Volume`、`VolSum`）、也有成交金額（`Amount`、`AmountSum`），盤中都出現過不是 0 的值。**沒有 `simtrade` 欄位**。
- 介面說明裡：
  - 訂閱的請求比轉接器現在送的多 `target_code`。
  - `quote_type` 可以填 `BidAsk`、`CalculatedIndex`、`IndexComponents`、`IndexContribution`、`IndustryContribution`、`KBar`、`Quote`、`Tick`、`TickFull`。

### 給第 1 段

- 代號用 `IX0001`（TSE）、`IX0043`（OTC），不用 `001`、`101`。
- 推播訂 `quote_type: Quote`，事件是 `quote_idx`。不用訂 Tick、BidAsk，盤中都沒有東西。
- 欄位名稱是大寫開頭，轉接器要另外寫一份解析，不能共用 `tick_stk` 那一份。
- 昨收用商品資料的 `reference`。
- 待驗證：
  - `Amount`、`AmountSum`、`Volume`、`VolSum` 的單位（元、張或股），以及哪個是這一筆、哪個是累計：這次只讀了欄位名稱。用錄下來的推播和券商 App 對一次，才能定 1 分 K 的成交金額怎麼合。
  - 1 分 K 到 13:34 的那幾根要不要畫。

### 還沒看到的

- 開盤前（08:30～09:00）有沒有推播、算不算試撮：這次沒在那個時段跑。推播沒有 `simtrade` 欄位，要從時間判斷。

## 第 3 段：實機（2026-12-16 開工）

盤中之前在雲端先做好的：

- 伺服器一直留著當天收到的加權、櫃買推播（`quote_idx`，只留時間、價格、量與金額幾個欄位，一天最多 2 萬筆，只在記憶體，換日清掉）。管理指令 `index-check` 拿它和來源的歷史 1 分 K、快照、核心即時合成的 1 分 K 比，只印個數、比例、時間與單位的判斷，不印點數、量與金額：
    - 各時段幾筆（08:30 前、08:30～09:00、盤中、13:30 後）、時間的寫法、收到比來源晚多少、兩筆隔多久、訂上時補送的舊的與別天的幾筆。
    - `VolSum`、`AmountSum` 是不是一路不減（累計）、`Volume`、`Amount` 是不是累計的差；最後一筆的累計是 10 的幾次方、照台股一天的規模猜的單位；和快照、歷史 K 合計的比。
    - 每一分鐘推播的開高低收、量與金額的差和歷史 K 對得上幾根（歷史 K 標在結束與標在開始兩種都算）；核心合成的 1 分 K 和歷史 K 對得上幾根。
- 轉接器讀得到 `Volume`、`VolSum`、`Amount`、`AmountSum`（數字或文字都收），換算的倍數集中在一個表（`INDEX_UNITS`），核對前是空的，照舊只帶價格。
- 電腦版選到指數時，五檔、分價、逐筆藏起來，那一組暫時改看別頁；換回股票回到原本那一頁，這個暫時的換頁不存進版面（和手機一樣）。藏著的時候自己點了那一組的別頁，就照自己點的。

## 第 2 段：畫面（2026-12-16）

- 頂端指數模組 `modules/market-index`、外殼的 `topBar` 位置：只有電腦版，設定頁「頂端一行」打開才放，預設關（使用者 2026-12-16；手機頂端不放）。寫「加權」、指數、▲▼ 點數、幅度與今天的小走勢；窄的時候依序拿掉小走勢、幅度、點數。
- 說明書的 `hideFor`：五檔、分價、逐筆遇到指數不顯示（手機藏分頁、電腦藏標籤）。
- 畫面上寫代號的地方照商品清單的 symbol（SDK 的 `shownSymbol`）：指數寫 `TAIEX`、`TPEX`，內部代碼不變。
- 今日走勢遇到指數照今天的高低定上下、價格軸放寬、不寫總量、不畫均價線；第二張 K 線的換股清單最上面加加權與櫃買；自選股成交欄放寬給 5 位數加兩位小數。
- 還沒做：指數的量寫成交金額。裝置的報價還沒有成交金額欄位，而且第 1 段還沒核對推播的單位，記在 [backlog〈技術債〉](../../backlog.md#技術債)，第 3 段實機之前做。
- 測試：`apps/web/e2e/market-index.e2e.ts` 7 項（模擬加權；拿掉 keepLive、清單晚到時的重看、代號更正、手機逐筆的修正、焦點框都各驗過會失敗），手機與電腦截圖對過（不進 repo）。審查：Fable 5.2 high 四輪（Codex 額度用完），第 3 輪的必修（清單晚到時代號停在 IX0001）修了，第 4 輪再審通過。

## 對照：第 2 段：畫面

| 規格寫的 | 結果 |
|---|---|
| 頂端指數模組（手機、電腦） | 改了範圍：使用者 2026-12-16 改成只有電腦版、設定打開才顯示；做到（e2e「電腦：頂端的加權預設沒有…」） |
| 自選股列 | 做到：指數能加進自選股，代號寫 `TAIEX`（e2e「手機：…自選股列寫 TAIEX…」） |
| 個股頁遇到指數不顯示五檔與分價 | 做到：逐筆也不顯示（e2e 電腦、手機各一項） |
| 第二張 K 線換股清單加加權與櫃買 | 做到（`modules/kline-chart/tests/pick.test.ts`） |
| 成交欄放寬 | 做到：手機 96 px、電腦 70 px，1440 寬預設的欄不左右捲（e2e） |
| 手機與電腦版截圖對過；5 位數的價格不換行 | 做到：模擬加權的截圖在專案的檔案夾，不進 repo |

## 對照：第 0 段：試指數

| 規格寫的 | 結果 |
|---|---|
| 管理指令 `index-probe [秒數]`（預設 60、最多 300） | 做到：PR #238，第二版是 PR #248 |
| 商品檔的筆數、代號與欄位名稱 | 做到：227 筆，加權 `IX0001`、櫃買 `IX0043`（〈代號〉） |
| 兩檔的商品資料（`reference` 只看有沒有值） | 做到：`reference` 有值（〈商品資料〉） |
| 最近 7 天的 1 分 K 與每小時根數 | 做到（〈歷史 1 分 K〉） |
| 往前 30 天到 7 年各查一小段（日 K 歷史） | 做到：7 段都有；日 K 從 1 分 K 合 |
| 兩檔訂成交與五檔並退訂 | 第一版照做了，盤中 0 筆；第二版改訂 Quote 與 Tick，Quote 收得到。五檔第二版沒有再訂：指數沒有五檔，官方套件的指數推播只有 Quote |
| 知道收不收得到、推播的欄位（有沒有量、成交金額） | 做到：收得到，有量也有成交金額（〈推播〉）；單位待第 1 段核對 |
| 只記欄位名稱與筆數，不留真的行情 | 做到：試讀只回個數、時間、欄位名稱與代號；兩版 PR 推送前都由沒參與的子代理讀過稿 |
| 收不到指數時先停下來問使用者 | 做到：第一版收不到時問了，使用者選「先查推播，第 1 段等結果」 |

## 第 1 段：資料（2026-12-16）

[PR #240](https://github.com/kuohappiness/iStock/pull/240)。不靠第 0 段結果的部分先做，第 0 段的盤中結果合併後補完。

- 核心：SDK 的 `Adapter` 多一個選填的 `liveKinds(instrument)`；指數只回 `trade`，核心只訂這一種，一檔指數只佔一個訂閱名額（永豐的來源與伺服器包的那兩層都要轉交，第 1 輪審查抓到漏了）。核心不替指數推除權息。價格規則多一種 `tw-index`（一律 0.01 點）。
- 永豐轉接器：
  - 加權 `IX0001`（TSE）、櫃買 `IX0043`（OTC）用 `security_type: IND` 查商品資料，昨收用 `reference`。
  - 訂閱用 `quote_type: Quote`，收 `quote_idx` 換成成交；五檔回「不支援」，不送出去。
  - 快照另外一批，歷史 1 分 K 帶 `region: TW`。
  - 指數查不到（404）、回的代號不對或重試也不會好的錯（400、422），只跳過那一檔、記警告；暫時的錯（頻率限制、連不上、5xx）和股票一樣整份算失敗，核心過一陣子再查，之前讀到的對照留著。快照那一批出錯只跳過指數。
  - 推播的日期不是今天（照轉接器的時鐘）就不送。
  - 轉接器訂著指數時，`index-probe` 不自己訂退。
- 畫面上的代號與名稱（使用者 2026-12-16 選的）：`TAIEX`「加權指」、`TPEX`「櫃買指」；商品代碼照舊是 `TWSE:IX0001`、`TPEX:IX0043`。搜尋與自選股的輸入框也比對商品代碼冒號後面那段，所以打 `IX0001` 也找得到。
- 模擬行情多一檔 `SIM:IX0001`（`TAIEX`「模擬加權」）：排在股票後面，股票的資料不變；沒有五檔、沒有除權息與試撮。
- 還沒做到：指數推播的量與成交金額。單位還沒核對，所以成交先只帶價格，盤中合出來的 1 分 K 沒有量與成交金額；核心幾處拿「量大於 0」當成有成交，模擬指數測不到。另外，錄下來的推播重播還沒在基準機驗。這些記在 [backlog 技術債](../../backlog.md#技術債)，第 3 段實機時一起做。
- 審查：Fable 5.2 high 第 1 輪重大 1、中 4、小 7；重大與中的第 2、4、5 點、小的第 6、7、8、10、11 點當場修，中的第 3 點與小的第 9 點記進技術債，第 12 點改了文件的寫法。第 2 輪重大 0、中 2、小 4，都是第 1 輪修正帶出來的邊角（指數出錯時對照先被清掉、換日後用商品資料的日期擋掉今天的推播、重試不會好的錯卡住股票、試讀整段不退），當場修。第 3 輪重大 0、中 0、小 1（試讀只該留轉接器真的訂著的那一檔），當場修。獨立查核（沒參與的子代理拿規格逐項對照）：全部符合。

## 對照：第 1 段：資料

| 規格寫的 | 結果 |
|---|---|
| 指數的代號與 `kind: index` | 做到：`TWSE:IX0001`、`TPEX:IX0043`，`kind` 是 `index`，寫進[核心格式 1.1](../../plans/core-formats.md#11-商品代碼) |
| 永豐轉接器照種類抓商品檔與訂閱 | 做到：`security_type` 照種類帶（STK、IND），指數訂 Quote、收 `quote_idx`；測試用假的 `shioaji`（`apps/server/tests/sinopac-index.test.ts`） |
| 模擬行情加一檔模擬指數 | 做到：`SIM:IX0001`（`adapters/sim/tests/index.test.ts`） |
| 搜尋與 ☆ 找得到 | 做到：打「加權」「櫃買」、`TAIEX`、`TPEX`、`IX0001` 都找得到（`apps/web/tests/search.test.ts`）；☆ 走和股票一樣的路 |
| 錄下來的推播重播得出正確的指數 | 沒做：雲端沒有真的推播，量與成交金額的單位也還沒核對；記進 backlog 技術債，第 3 段實機時做 |
| 模擬指數在自選股會跳 | 做到資料這一層：模擬伺服器上裝置訂模擬加權，收得到會變的成交、1 分 K 與快照，沒有五檔（`apps/server/tests/sim-index.test.ts`）；畫面上的樣子等第 2 段截圖 |
