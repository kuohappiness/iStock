# 核心格式：標準資料模型與模組說明書

狀態：已合併｜完成：骨架與第一版第一批跑過、在基準機與 iPhone、iPad 上量過，定成第 1 版（[D-012](../decisions/D-012.md)）；之後的改動照 1.7｜等誰：—

來自：[產品願景與架構藍圖〈原子化模組架構〉](product-vision.md#4-原子化模組架構)、[〈待確認事項與下一步〉第 3 步](product-vision.md#8-待確認事項與下一步)

藍圖第 4 節說，初始架構只要訂好兩件事：層與層之間的標準格式，以及每個模組的說明書。這份是兩者的第一版草案，外加第 5 節「行情來源不綁定單一券商」要的轉接器能力宣告。

💡 還是草案、不是決定：沒跑過的介面一定會改，所以這份不寫成決定。等第 4 步的骨架用它接上模擬行情與一家真的來源、量過切換個股的速度，再把改好的版本寫成決定。

✅ 2026-12-16 定成第 1 版（[D-012](../decisions/D-012.md)）：骨架與[第一版第一批](../tasks/first-release-batch1.md)照它做完、接永豐量過；各段規格裡改過的寫回來了（K 線週期、`deleteGroup` 的 `revision`、到價提醒、`provides.themes`、`provides.groups`、6.6 連線的協定）。編號沿用 0（1.7）；第 7 節還沒驗到的幾項照舊待驗，驗到時照 1.7 改。下面「草案」「第 4 步」的字樣是當時寫的，保留不改。

## 0. 先說明

### 為什麼現在先寫草案

- **不做**：骨架邊寫邊定格式。永豐、台新、模擬行情各自的欄位與單位（數量是張還是股、K 棒的時間標在開始還是結束、價格是文字還是小數）會直接流進畫面模組；之後接第二家來源或加新模組時，每個畫面都要跟著改，違反「換來源只換轉接器」。
- **先寫草案**：骨架從第一行就照同一份格式寫，換來源、加模組都不動核心。代價是草案可能要改；用每種資料的版本號（1.7）與「骨架跑過才定案」處理，要改的只有還沒定案的草案。
- 這一步和第 2 步技術選型同時進行（使用者 2026-11-30 同意）：格式的意思和程式語言無關，可以先定；寫法跟著 [D-004](../decisions/D-004.md)，2026-11-30 定案後補進第 6 節。

### 這份定什麼、不定什麼

| 這份定的意思 | 寫法：[D-004](../decisions/D-004.md) 定的，加上第 6 節補的 |
|---|---|
| 每個欄位的意思、單位、必填與否 | 傳輸時的編碼（JSON 或二進位）、欄位名稱要不要縮寫 |
| 價格、數量、金額都用整數；時間點用 epoch 微秒；交易日與 K 棒用交易所的時區 | 欄位型別用哪種語言寫 |
| 商品代碼的寫法 | 傳輸方式 |
| 轉接器的能力宣告、模組說明書的欄位與權限 | 模組的進入點、載入與隔離方式、說明書放哪個資料夾 |

D-004 定的寫法（細節見第 6 節）：前後端都用 TypeScript，伺服器用 Node.js；標準資料模型、編碼與解碼、說明書的格式放在前後端共用的 `packages/model`；每台裝置一條 WebSocket，走控制訊息與即時推播，先都用 JSON；K 線歷史與第一次載入的全市場快照走另外的 HTTPS 請求，用固定欄位的二進位；模組一個資料夾一份說明書，進入點是一般的 JavaScript 模組，用到才載入。

範例都用 JSON 寫，只為了好讀。代號全是自編的（`SIM` 這個模擬市場），價格是假的。

## 1. 共同規則

### 1.1 商品代碼

寫成 `市場:代號`，例如 `TWSE:<上市股票的代號>`、`TPEX:<上櫃股票的代號>`、`SIM:A001`。

| 市場代碼 | 市場 | 時區 | 幣別 |
|---|---|---|---|
| `TWSE` | 臺灣證券交易所（上市） | Asia/Taipei | TWD |
| `TPEX` | 證券櫃檯買賣中心（上櫃） | Asia/Taipei | TWD |
| `TAIFEX` | 臺灣期貨交易所（目前只有台指期近月 `TXFR1`） | Asia/Taipei | TWD |
| `US` | 美股與美國 ETF，不分交易所（[D-020](../decisions/D-020.md)） | America/New_York | USD |
| `SIM` | 模擬行情，第 4 步的骨架用；規則照上市股票 | Asia/Taipei | TWD |

- 代號照交易所的原樣保留，當成文字，不假設是 4 位數字：ETF、權證有 5、6 碼，也有帶英文字母的。
- 加上市場的原因：之後接其他國家的市場時，同一串代號可能代表不同的東西；模擬行情放在自己的 `SIM` 市場，假資料永遠不會被當成真的股票。
- 興櫃與其他市場，做那個模組時在表上加一列，核心不用改。
- 💬 指數的代號兩家不一樣：永豐的加權指數是 `001` 這種，富果與 Nova 是 `IX0001` 這種。草案先定「指數也是商品，`kind` 是 `index`」，用哪一套代號等接上兩家時再定。
  → [D-011](../decisions/D-011.md)（2026-12-15）：用和行情來源無關的一套（💡 `IX` 開頭，加權 `TWSE:IX0001`），轉接器各自對照；櫃買是 `TPEX:IX0043`（[大盤指數的規格](../tasks/market-index.md)第 0 段查證：永豐的代號也是 `IX0001`、`IX0043`）。
  指數的 `kind` 是 `index`、`tickRule` 是 `tw-index`（一律 0.01 點）、`lotSize` 是 1，當日資料只有參考價（昨收），沒有漲跌停；成交金額放 `turnover`／`cumTurnover`（元）。`symbol` 是畫面上的代號，指數用好記的英文代號（加權 `TAIEX`、櫃買 `TPEX`，使用者 2026-12-16 選的），和商品代碼冒號後面那段不一樣。模擬行情有一檔 `SIM:IX0001`（模擬加權，`symbol` 是 `TAIEX`）。

### 1.2 價格用整數

- 價格 = 實際價格 × 10 的「小數位數」次方，存成整數。小數位數（`priceDecimals`）每個商品各自宣告，台股的股票、ETF、指數都是 2。例：48.35 元存成 `4835`。
- 為什麼：小數（浮點數）相加會有誤差，0.1 加 0.2 不會剛好等於 0.3；用整數比大小、判斷漲跌停、對升降單位都不會出錯。
- 範圍：JavaScript 的一般數字能精確表示到 2 的 53 次方（約 9 千兆）以內的整數，台股價格乘 100 遠在範圍內，不需要特別的大整數型別；[D-004](../decisions/D-004.md) 選的 TypeScript 就是用這種數字。
- 換算：永豐的即時推播價格是文字（例如 `"48.35"`），直接換成整數，沒有誤差。永豐的快照、歷史 K 與 Nova 的價格是小數，轉接器四捨五入到小數位數，再檢查有沒有落在升降單位上；沒落在上面就記一筆警告，代表來源資料或換算有問題。
- 沒有價格時（今天還沒成交、某一邊沒有掛單）就不放那個欄位，不用 0 代替：0 會被當成跌到 0 元。

### 1.3 數量用股

- 數量用整數，單位是最小的交易單位：股票是「股」，期貨、選擇權是「口」。一張幾股（`lotSize`）每個商品各自宣告，台股普通股是 1000；畫面要顯示「張」時再除。
- 為什麼不用張：整股與零股能直接相加；其他國家的市場沒有「張」。
- 換算：永豐的整股推播單位是張，轉接器乘上 `lotSize`；盤中零股的推播（`intraday_odd` 為真）本來就是股。Nova 的 `size` 單位，富果的型別定義沒寫，待實測。

### 1.4 金額用元

- 成交值、損益這類金額用整數，單位是幣別的最小單位，新台幣是元。之後加其他幣別時在市場表上寫它的最小單位（例如美元可能用分）。
- 平均成本這種「每股多少錢」照 1.2 的價格規則。

### 1.5 時間：絕對的時間點，加上交易所的時區

- **時間點**（`ts` 這類欄位）：從 Unix epoch（1970-01-01 00:00 UTC）起算的微秒數（百萬分之一秒），整數。例：台北時間 2026-12-01 09:00:00 是 `1796086800000000`。
- **交易日**（`tradingDay`）：交易所時區的日期，寫成 `YYYY-MM-DD`。
- **顯示、切日、切 K 棒**：一律用那個市場的時區，台股是台北時間。裝置的時區設成哪裡都一樣：人在國外打開，開盤還是顯示 09:00。例外：市場規則寫了 `displayTimeZone` 的（美股寫台北時間，[D-020](../decisions/D-020.md) 第 5 點），畫面與推播文字上的時間照它；切日、切 K 棒與日 K 以上的日期照舊用市場的時區。
- 為什麼不直接存「台北時間的文字」：時間點不帶時區就沒有歧義，比先後、算間隔都不用換算；之後加其他時區的市場（例如有日光節約時間的美股）也不會亂。「用台北時間」的意思保留在交易日、K 棒的切法與顯示上。
- 為什麼用微秒：Nova 的成交時間就是 epoch 微秒，永豐的推播時間也細到微秒；微秒到 2255 年都還在 2 的 53 次方以內。
- 對照時發現的換算陷阱：
  - 永豐的推播 `datetime` 是不帶時區的台北時間，轉接器要當成台北時間再換算。
  - 永豐的歷史 K（`kbars`）的 `ts` 是「把台北時間當成 UTC 算出來的奈秒」，而且標的是 K 棒的**結束**時間：要減 8 小時、奈秒換成微秒，再減一根的長度，才是標準格式的開始時間。
  - Nova 的 K 棒時間是帶 `+08:00` 的 ISO 文字（例如 `2026-12-01T09:00:00.000+08:00`），標的是開始時間。

### 1.6 每筆資料的共同欄位

每一筆標準資料都有下面這幾個欄位。核心只看這幾個欄位就能分送、快取、發現漏收，不必懂每種資料的內容；各類型自己的欄位接在後面。

| 欄位 | 必填 | 意思 |
|---|---|---|
| `type` | 是 | 資料類型。核心的類型是 `instrument`、`instrumentDay`、`trade`、`book`、`bar`、`snapshot`、`sourceStatus`、`position`、`balance`；模組加的類型寫成 `模組 id/名稱`（2.9） |
| `v` | 是 | 這個類型的格式版本，整數。第 1 版的編號是 0（[D-012](../decisions/D-012.md)），不相容的改動才加 1（1.7） |
| `instrument` | 帳務與來源狀態以外都要 | 商品代碼（1.1） |
| `source` | 是 | 產生它的轉接器，例如 `sinopac`、`taishin-nova`、`sim`；核心自己算出來的（例如合成的 K 棒）寫 `core`。除錯與備援時看得出是哪一家的 |
| `ts` | 是 | 這筆資料在來源端發生的時間點（1.5）；商品資料這種不是事件的，是資料的更新時間 |
| `recvTs` | 否 | 伺服器收到的時間點。和 `ts` 相減就是來源的延遲，藍圖第 6 節的「持續量測」用得到 |
| `seq` | 推播的資料要有 | 核心替每條資料流編的流水號：同一檔、同一類型、同一個 `session` 是一條，K 棒再加上 `interval`。同一個世代裡從 1 開始每筆加 1，每台裝置收到的是同一套號碼。裝置發現跳號就知道中間少了幾筆，例如 iPhone 從背景切回來的時候 |

資料分兩種，跳號時的處理不同：

- **狀態**：每一筆都是完整的現況，新的一筆直接蓋掉舊的：`instrument`、`instrumentDay`、`book`、`snapshot`、還在形成中的 `bar`、`sourceStatus`、`position`、`balance`。裝置收不及時，中間的可以丟掉只送最新的一筆（[D-004](../decisions/D-004.md) 第 7 點），跳號也不用補。K 棒的「最新一筆」以同一個 `start` 為準：收完的每一根都要送到，不會被下一根蓋掉。`sourceStatus` 沒有商品，一個來源一條資料流。
- **事件**：每一筆都不能少，目前只有 `trade`（逐筆明細要一筆一筆列出來）。不能丟；伺服器那邊排隊滿了就斷線，裝置重連後照流水號向伺服器補拿缺的那一段（D-004 第 7 點）。

**世代**：伺服器重開、換日、向來源重新訂閱、來源斷線後重連時，那條資料流換一個世代，流水號從 1 重新開始。世代不同的流水號不能接起來，裝置從新的世代重新接、逐筆標出缺口；不然伺服器重開或來源斷掉的那段，會被誤當成補齊了。世代放在連線的控制訊息裡，不放在每一筆（[骨架的規格第 4 段](../tasks/skeleton.md#第-4-段連線配對與安全)）。

快照、五檔的 `ts` 就是「資料時間」：畫面用它標出資料是幾點幾分的。要不要變灰，看那條資料流是不是活的（裝置的連線、來源的狀態、快照有沒有照時刷新），不看多久沒更新：很多股票幾分鐘才成交一次（[骨架的規格第 5 段](../tasks/skeleton.md#第-5-段網頁-app-與畫面模組)）。

### 1.7 版本與相容

- 加一個選填的欄位：`v` 不變，舊模組不認得就略過。
- 改欄位的意思或單位、刪掉、改名：`v` 加 1；核心在過渡期同時提供新舊兩版，模組在說明書寫明要哪一版（第 4 節的 `requires`）。
- 草案期間可以直接改、不留舊版；2026-12-16 定成第 1 版（[D-012](../decisions/D-012.md)）之後不行。第 1 版沿用草案時的編號：各類型的 `v`、說明書的 `manifest`、6.6 的協定版本都是 0，下一次不相容的改動才升到 1。

### 1.8 試撮不算成交

開盤、收盤前的「試撮」是交易所模擬配對出來的價格，不是真的成交。兩家都有標記：永豐是 `simtrade`；Nova 是 `isTrial`，而且不是試撮時乾脆不送這個欄位。標準格式在逐筆與五檔上用 `trial: true` 標出來；K 棒合成器、快照的成交價、到價提醒一律不用試撮的資料，要顯示試撮價的畫面自己選擇要不要看。快照另外用選填的 `trialPrice` 帶最近一次的試撮價（2.6），只收快照的畫面（自選股）與晚連上的裝置也看得到試撮。

## 2. 標準資料類型

欄位表的「型別」：價格、股、元、時間點照第 1 節，都是整數；「文字」「真假」照字面；「列舉」是只能填列出來的幾個值之一；「清單」是一串同樣的東西。「永豐」「Nova」兩欄是轉接器從哪個欄位轉過來，對照的依據見文末〈對照的依據〉。

### 2.1 商品 `instrument`

不太變的基本資料。伺服器每天開盤前更新一次，裝置存一份。

| 欄位 | 型別 | 必填 | 意思與單位 | 永豐 | Nova |
|---|---|---|---|---|---|
| `symbol` | 文字 | 是 | 交易所的代號（指數是畫面上的英文代號，見 1.1） | `code` | `symbol` |
| `venue` | 文字 | 是 | 市場代碼（1.1） | `exchange`：`TSE` 轉 `TWSE`、`OTC` 轉 `TPEX` | `market`：`TSE` 轉 `TWSE`、`OTC` 轉 `TPEX` |
| `name` | 文字 | 是 | 名稱 | `name` | `name` |
| `kind` | 列舉 | 是 | `stock`、`etf`、`warrant`、`index`、`future`、`option`、`other` | 由 `security_type` 加 `category` 判斷，對照表待做 | 由 `securityType` 判斷，對照表待做 |
| `currency` | 文字 | 是 | ISO 4217 的幣別代碼 | `currency` | `tradingCurrency` |
| `priceDecimals` | 整數 | 是 | 價格的小數位數（1.2） | 依市場規則填，台股是 2 | 同左 |
| `lotSize` | 整數 | 是 | 一張幾股（1.3） | `unit` | `boardLot` |
| `tickRule` | 文字 | 是 | 升降單位規則的名稱，例如 `tw-stock`（上市櫃股票）、`tw-etf`（ETF）、`tw-index`（指數）；規則本身是核心裡的一張表，骨架照交易所的規定填 | 依 `kind` 填 | 依 `kind` 填 |
| `industry` | 文字 | 否 | 產業別代碼 | `category` | `industry` |

```json
{
  "type": "instrument", "v": 0, "instrument": "SIM:A001", "source": "sim",
  "ts": 1796085000000000,
  "symbol": "A001", "venue": "SIM", "name": "模擬一號",
  "kind": "stock", "currency": "TWD",
  "priceDecimals": 2, "lotSize": 1000, "tickRule": "tw-stock"
}
```

### 2.2 商品的當日資料 `instrumentDay`

每天會變的：參考價、漲跌停、能不能當沖、是不是注意股或處置股。

| 欄位 | 型別 | 必填 | 意思與單位 | 永豐 | Nova |
|---|---|---|---|---|---|
| `tradingDay` | 文字 | 是 | 交易日 | `update_date` | `date` |
| `referencePrice` | 價格 | 是 | 參考價，算漲跌的基準；除權息那天不等於昨天的收盤價 | `reference` | `referencePrice` |
| `limitUp` | 價格 | 否 | 漲停價；沒有漲跌幅限制的商品不放 | `limit_up` | `limitUpPrice` |
| `limitDown` | 價格 | 否 | 跌停價 | `limit_down` | `limitDownPrice` |
| `dayTrade` | 列舉 | 否 | `both`（可以現股當沖）、`buyFirst`（只能先買後賣）、`none` | `day_trade`：`Yes`、`OnlyBuy`、`No` | `canDayTrade`、`canBuyDayTrade` |
| `attention` | 真假 | 否 | 注意股 | `attention_flag` | `isAttention` |
| `disposition` | 真假 | 否 | 處置股 | `disposition_level` 大於 0 | `isDisposition` |
| `matchIntervalMin` | 整數 | 否 | 處置股幾分鐘撮合一次 | `disposition_match_interval_min` | `matchingInterval`，單位待實測 |
| `suspended` | 真假 | 否 | 暫停交易 | `trading_suspended` | `securityStatus`，值待對照 |

```json
{
  "type": "instrumentDay", "v": 0, "instrument": "SIM:A001", "source": "sim",
  "ts": 1796085000000000,
  "tradingDay": "2026-12-01",
  "referencePrice": 4800, "limitUp": 5280, "limitDown": 4320,
  "dayTrade": "both"
}
```

### 2.3 逐筆成交 `trade`

| 欄位 | 型別 | 必填 | 意思與單位 | 永豐 | Nova |
|---|---|---|---|---|---|
| `price` | 價格 | 是 | 成交價 | `close`（文字） | `trades[].price` |
| `size` | 股 | 是 | 這一筆的成交量 | `volume`（整股是張，零股是股） | `trades[].size`，單位待實測 |
| `side` | 列舉 | 是 | `buy` 外盤（買方主動，成交在賣價）、`sell` 內盤、`unknown` 分不出來 | `tick_type`：整數，對到 `Buy`、`Sell`、`None`；哪個數字對哪個待實測 | 沒有這個欄位：成交價大於等於 `ask` 算 `buy`、小於等於 `bid` 算 `sell`，其餘 `unknown` |
| `session` | 列舉 | 否 | `regular` 整股（不寫就是這個）、`oddlot` 盤中零股、`fixed` 盤後定價 | `intraday_odd` 為真是 `oddlot` | 訂閱時 `intradayOddLot` 為真，資料的 `type` 是 `ODDLOT` |
| `marketSession` | 文字 | 否 | 來源標的時段，寫市場規則裡那一段的 `id`（美股的 `regular`、`post`）。有標的照它分，不只看時間：收盤集合競價那一筆在 16:00 整之後才到，照樣是正規盤的。比那一段的收盤晚 💡 15 分鐘以內、比開盤早 💡 1 分鐘以內都算；差太多、不認得、沒標的照時間。和 `session` 是兩回事。2026-12-24 加的選填欄位（1.7，`v` 不變） | 台股不寫 | 不寫 |
| `cumVolume` | 股 | 否 | 今天到這一筆為止的總成交量 | `total_volume` | `total.tradeVolume` |
| `cumTurnover` | 元 | 否 | 今天到這一筆為止的總成交值 | `total_amount` | `total.tradeValue` |
| `cumBuyVolume` | 股 | 否 | 今天外盤成交的總量，算內外盤比用 | `bid_side_total_vol` 或 `ask_side_total_vol`，哪個是外盤待實測 | `total.tradeVolumeAtAsk` |
| `cumSellVolume` | 股 | 否 | 今天內盤成交的總量 | 同上，另一個 | `total.tradeVolumeAtBid` |
| `trial` | 真假 | 否 | 試撮（1.8） | `simtrade` | `isTrial` |
| `srcSeq` | 文字 | 否 | 來源自己的序號，對帳用 | 沒有 | `trades[].serial` |

- Nova 的一筆推播可能帶好幾筆成交（`trades` 是清單），轉接器拆成一筆一筆。
- 永豐推播裡順便帶的開高低、均價、漲跌不放進逐筆，由核心維護在快照（2.6）。
- 💬 富果的 SDK 有 `isReplaced`（這筆取代之前送過的某一筆）。標準格式要不要有「更正」，等實測看台股會不會出現再決定。

```json
{
  "type": "trade", "v": 0, "instrument": "SIM:A001", "source": "sim",
  "ts": 1796087099512345, "recvTs": 1796087099512801, "seq": 1024,
  "price": 4835, "size": 3000, "side": "buy",
  "cumVolume": 1520000, "cumTurnover": 73416000
}
```

### 2.4 五檔 `book`

| 欄位 | 型別 | 必填 | 意思與單位 | 永豐 | Nova |
|---|---|---|---|---|---|
| `bids` | 清單 | 是 | 買方掛單，價格最高的在第一個；每一檔是 `{ "price": 價格, "size": 股 }` | `bid_price`（文字）、`bid_volume`（張） | `bids` |
| `asks` | 清單 | 是 | 賣方掛單，價格最低的在第一個 | `ask_price`、`ask_volume` | `asks` |
| `session` | 列舉 | 否 | 同逐筆 | `intraday_odd` | 同逐筆 |
| `trial` | 真假 | 否 | 試撮的五檔 | `simtrade` | `isTrial` |

- 每一筆都是完整的五檔，不是只送變化的部分。兩家送的都是完整的，裝置漏收一筆也不會錯亂。永豐的 `diff_bid_vol` 這類「和上一筆差多少」不放，要的畫面自己比。
- 某一邊沒有掛單（例如漲停鎖住時沒有賣單），清單就比較短或是空的，不放 0。
- 檔數不寫死：台股是 5 檔，其他市場可能更多。

```json
{
  "type": "book", "v": 0, "instrument": "SIM:A001", "source": "sim",
  "ts": 1796087099600000, "seq": 2048,
  "bids": [
    { "price": 4830, "size": 12000 }, { "price": 4825, "size": 30000 },
    { "price": 4820, "size": 8000 }, { "price": 4815, "size": 21000 },
    { "price": 4810, "size": 15000 }
  ],
  "asks": [
    { "price": 4835, "size": 4000 }, { "price": 4840, "size": 26000 },
    { "price": 4845, "size": 9000 }, { "price": 4850, "size": 40000 },
    { "price": 4855, "size": 11000 }
  ]
}
```

### 2.5 K 棒 `bar`

| 欄位 | 型別 | 必填 | 意思與單位 | 永豐 | Nova |
|---|---|---|---|---|---|
| `interval` | 文字 | 是 | 週期，數字加單位：`m` 分、`d` 日、`w` 週、`mo` 月，例如 `1m`、`5m`、`90m`、`1d`、`1w`、`1mo`。圖上用的週期（`packages/sdk` 的 `ChartInterval`）：分 K 是 1～240 的整數分鐘，加上 `1d`、`1w`、`1mo`；伺服器只存、只給 `1m` 與 `1d`，其他由裝置合併（[第一批第 1 段](../tasks/first-release-batch1.md#第-1-段分-k-快速切換查詢紀律)） | 歷史 K 只有 `1m` | `timeframe`：`1`、`5`、`10`、`15`、`30`、`60`，歷史 K 另有 `D`、`W`、`M` |
| `start` | 時間點 | 是 | 這一根的開始時間（1.5） | `ts` 是結束時間，換算見 1.5 | `date`（ISO 文字） |
| `tradingDay` | 文字 | 是 | 交易日；週 K、月 K 是期間裡第一個交易日 | 由 `ts` 換算 | 由 `date` 取日期 |
| `open`、`high`、`low`、`close` | 價格 | 是 | 開、高、低、收 | `Open`、`High`、`Low`、`Close`（小數） | `open`、`high`、`low`、`close` |
| `volume` | 股 | 是 | 成交量 | `Volume`，單位是張（2026-12-04 核對，第 7 節第 3 項） | `volume`，單位待實測 |
| `turnover` | 元 | 否 | 成交值 | `Amount` | 歷史 K 的 `turnover` |
| `final` | 真假 | 是 | `true` 是已經收完的一根；`false` 是還在形成中，之後會再送同一個 `start` 的一筆蓋掉它 | 歷史 K 都是 `true` | 推播的最新一根是 `false` |
| `incomplete` | 真假 | 否 | 只有後半段的成交：伺服器盤中才開始收、或斷線後重連的那一分鐘（「交接分鐘」），之後用歷史 K 的那一根換掉（[骨架的規格第 3 段](../tasks/skeleton.md#第-3-段核心服務)）；完整的不寫 | 不會有 | 不會有 |
| `adjusted` | 真假 | 否 | 是不是還原除權息的價格；不寫就是沒還原 | 沒有還原 | 歷史 K 的 `adjusted` 參數 |
| `session` | 列舉 | 否 | 同逐筆；零股的 K 棒是另一條序列 | 沒有 | `type` 是 `ODDLOT` |

K 棒的切法（藍圖原則 2：週期只是參數）：

- 一根涵蓋「`start` 起、到 `start` 加一個週期為止，不含結束那一刻」，用交易所的時區切。分鐘 K 從開盤（09:00）起算：5 分 K 是 09:00、09:05……；60 分 K 是 09:00、10:00……，最後一根 13:00 到 13:30 只有半小時。
- 日 K 以上的 `start` 是那一天（週 K、月 K 是期間第一個交易日）台北時間的 00:00（別的市場是它當地的 00:00）。有盤外時段的市場（美股），日 K 只算正規盤，分鐘 K 四段都有。
- 核心的 K 棒合成器從逐筆組出 1 分 K，其他分鐘週期都由 1 分 K 合併；來源給的其他週期只拿來補歷史。
- 💬 13:30 收盤集合競價那一筆放進哪一根：照上面的切法它會自成一根 13:30 的 1 分 K。提議併進 13:29 那一根，一天剛好 270 根，5 分 K 的最後一根 13:25 到 13:30 也包含收盤。要先看兩家的 1 分 K 各怎麼放、平常用的看盤軟體怎麼畫，再定。
  → 骨架照提議做（13:30 收盤與延後收盤的整股成交併進 13:29 那一根，14:00 以後的盤後定價不算），2026-12-09 和永豐的 1 分 K 比對 50 檔，扣掉沒偵測到的斷線那段相同 99.3%（[骨架 8-5](../tasks/results/skeleton.md#8-5-第四次2026-12-09通過)），照這樣定。
- 沒有成交的分鐘：即時合成的不產生 K 棒；永豐的歷史 1 分 K 會替那一分鐘補一根量是 0 的 K 棒。兩邊格式不同、不是資料錯，比對時另外算（`noTrade`）。

```json
{
  "type": "bar", "v": 0, "instrument": "SIM:A001", "source": "core",
  "ts": 1796087099512345, "seq": 77,
  "interval": "5m", "start": 1796086800000000, "tradingDay": "2026-12-01",
  "open": 4810, "high": 4840, "low": 4805, "close": 4835,
  "volume": 1520000, "turnover": 73416000, "final": false
}
```

### 2.6 快照 `snapshot`

用在全市場排行，以及切換個股時的第一個畫面（藍圖第 6 節）。伺服器每幾秒刷新整個市場一次，正在看的那幾檔再用逐筆即時更新。

| 欄位 | 型別 | 必填 | 意思與單位 | 永豐 | Nova |
|---|---|---|---|---|---|
| `tradingDay` | 文字 | 是 | 交易日 | 由 `ts` 換算 | 回應裡的 `date` |
| `referencePrice` | 價格 | 是 | 參考價；漲跌 = `last` − `referencePrice`（盤後見 `regularLast`） | 沒有直接給：`close` − `change_price` | 沒有直接給：`closePrice` − `change` |
| `last` | 價格 | 否 | 最近一筆成交價；今天還沒成交就不放 | `close` | `closePrice` |
| `open`、`high`、`low` | 價格 | 否 | 今天的開、高、低 | `open`、`high`、`low` | `openPrice`、`highPrice`、`lowPrice` |
| `volume` | 股 | 是 | 今天累計的成交量 | `total_volume`，單位待實測 | `tradeVolume`，單位待實測 |
| `turnover` | 元 | 否 | 今天累計的成交值 | `total_amount` | `tradeValue` |
| `bidPrice`、`bidSize` | 價格、股 | 否 | 最佳買價與量 | `buy_price`、`buy_volume` | 全市場快照沒有；個股的 `intraday/quote` 有 |
| `askPrice`、`askSize` | 價格、股 | 否 | 最佳賣價與量 | `sell_price`、`sell_volume` | 同上 |
| `trialPrice` | 價格 | 否 | 最近一次的試撮價（1.8）：核心收到試撮的逐筆時記下，下一筆比它新的真的成交（或有量、比它新的刷新）就拿掉，之後一直沒有成交的過了開盤後、收盤後的刷新時段也拿掉；`last`、開高低與量都不含它。2026-12-16 加的選填欄位（1.7，`v` 不變） | 核心由 `simtrade` 的逐筆算 | 核心由 `isTrial` 的逐筆算 |
| `regularLast` | 價格 | 否 | 只有盤外時段的市場（美股）才有：正規盤的最新價。正規盤還沒有成交就不放；正規盤中等於 `last`；盤後停在收盤價，漲跌改成 `last` − `regularLast`。這種市場的 `open`、`high`、`low` 只算正規盤，`last` 與 `volume` 含盤外。2026-12-24 加的選填欄位（1.7，`v` 不變） | 台股不寫 | 不寫 |

- 漲跌、漲跌幅不放，由 `last` 和 `referencePrice` 現算：兩個欄位就不會對不起來，現算的成本也可以忽略。
- 💬 永豐快照的 `ts` 是不是也是「把台北時間當成 UTC」：待實測。

```json
{
  "type": "snapshot", "v": 0, "instrument": "SIM:A001", "source": "sim",
  "ts": 1796087099512345, "seq": 3,
  "tradingDay": "2026-12-01", "referencePrice": 4800,
  "last": 4835, "open": 4810, "high": 4840, "low": 4805,
  "volume": 1520000, "turnover": 73416000,
  "bidPrice": 4830, "bidSize": 12000, "askPrice": 4835, "askSize": 4000
}
```

### 2.7 來源狀態 `sourceStatus`

畫面要知道資料是不是最新的：連線斷了要顯示出來，不能讓人以為價格只是沒動。

| 欄位 | 型別 | 必填 | 意思與單位 | 永豐 | Nova |
|---|---|---|---|---|---|
| `venue` | 文字 | 是 | 哪個市場。同一條連線的狀態每個市場各一筆；`ts` 不一樣時各算各的（期貨換月份之前就收不到了，不代表股票也是） | 依連線 | 依連線 |
| `state` | 列舉 | 是 | `connected` 連著、`reconnecting` 重連中、`down` 斷了 | 依連線事件 | 依連線事件 |
| `phase` | 列舉 | 否 | 市場現在的階段：`preopen`、`openingAuction`、`continuous`、`closingAuction`、`closed` | `TwStockMarketPhase` | 由 `isTrial`、`isContinuous`、`isClose` 這類欄位推得，待對照 |
| `usage` | 物件 | 否 | 目前用掉多少額度，名稱同第 3 節的 `quotas`，例如 `{ "subscriptions": 37 }` | `usage()` 有連線數與流量 | 待查 |

```json
{
  "type": "sourceStatus", "v": 0, "source": "sim",
  "ts": 1796086800000000,
  "venue": "SIM", "state": "connected", "phase": "continuous",
  "usage": { "subscriptions": 37 }
}
```

### 2.8 帳務 `position`、`balance`

先講安全規則：

- 帳務只在帳戶本人自己安裝的那一份裡流動（[D-003](../decisions/D-003.md)），不和其他使用者分享，不寫進 log。
- 標準格式裡沒有真的帳號。帳戶用 `accountRef` 代表，是安裝時自己取的代稱（例如 `acct-1`）；代稱對到真帳號的表只存在本機的加密保管處。這樣帳務資料就算出現在錯誤訊息裡，也不會洩漏帳號。
- 只有說明書寫了 `account.read` 權限、使用者也同意的模組拿得到（第 4 節）。內建的模組不另外問：在伺服器上設定帳務金鑰就算同意，沒設定就沒有資料。
- 裝置上的核心把帳務另外交給模組（SDK 的 `context.account`，每個模組各給一份），不從一般的資料入口走：沒寫 `account.read` 的模組拿不到那一份。隨價格跳動的損益由核心算好（`packages/model/src/holdings.ts`），模組拿現成的結果。同一份裡的 `privacy` 只看得到金額現在遮著沒有、變了會通知，模組不能打開；股數與金額一律由 SDK 的 `amountText` 寫成字，遮住時是一樣長的圓點（`packages/sdk/src/amounts.ts`）。
- 下單、委託、成交回報的格式這次不寫：下單放到最後做（藍圖第 3 節），到時候和 `order.place` 權限一起訂。

庫存 `position`：

| 欄位 | 型別 | 必填 | 意思與單位 | 永豐 | Nova |
|---|---|---|---|---|---|
| `accountRef` | 文字 | 是 | 帳戶的代稱 | 本機的對照表 | 本機的對照表 |
| `instrument` | 文字 | 是 | 商品代碼；找不到是哪個市場的是空的（`null`），只列代號與股數、不算損益 | `code` | 待查 |
| `kind` | 列舉 | 是 | `cash` 現股、`margin` 融資、`short` 融券、`sblShort` 借券賣出 | `cond`：`Cash`、`MarginTrading`、`ShortSelling`、`SBLShort` | 待查 |
| `quantity` | 股 | 是 | 目前的庫存，一律是正數，方向看 `kind` | `quantity`（查詢時指定 `Unit.Share` 就是股） | 待查 |
| `avgPrice` | 價格 | 是 | 平均成本 | `price` | 待查 |
| `prevQuantity` | 股 | 否 | `day` 的前一個交易日收盤後有多少，算「今天」用的；那天沒存到就沒有 | 自己每天存的（不用券商的 `yd_quantity`：它晚上就換日） | 自己每天存的 |
| `prevDay` | 文字 | 否 | `prevQuantity` 是哪一個交易日的；沒寫的由裝置照內建的休市表推 | 自己算的（含使用者標的臨時休市） | 自己算的 |
| `unrealizedPnl` | 元 | 否 | 來源算的未實現損益；盤中即時的損益由核心用快照另外算 | `pnl` | 待查 |
| `lastPrice` | 價格 | 否 | 來源算 `unrealizedPnl` 時用的現價，盤中的從這裡往後加減 | `last_price` | 待查 |
| `side` | 列舉 | 否 | `long` 多、`short` 空；沒寫照 `kind` | 照 `direction` | 待查 |
| `currency`、`multiplier` | 文字、數字 | 否 | 幣別與乘數；沒寫是新台幣、1 | 自己照帳戶的種類給 | 待查 |
| `symbol`、`name`、`priceDecimals` | 文字、文字、整數 | 否 | 券商的代號與股名；價格的小數位數。均價的小數比成交價多，所以這裡的價格有自己的位數，不照 1.2 用那一檔的 | `code`、自己的對照表、6 位 | 待查 |
| `day` | 文字 | 否 | 下面兩個照哪一個交易日判斷的；報價是別天的就先不算損益 | 自己算的 | 自己算的 |
| `blocked` | 列舉 | 否 | 這一列現在為什麼不能算損益：`corporateAction` 查詢之後有除權息、分割、減資這類，還沒重查；`actionsUnknown` 還沒看過有沒有；`venue` 找不到市場；`price` 沒有現價 | 自己算的 | 自己算的 |
| `dayBlocked` | 真假 | 否 | `day` 那一天有公司行動或還沒看過：「今天」不算 | 自己算的 | 自己算的 |

伺服器給裝置時不是一列一則，是整份的狀態（6.6 的 `holdings`），所以列裡不重複帶 1.6 的 `type`、`v`、`source`、`ts`：查詢的時間在每個帳戶上，一次查詢的每一列都一樣。

餘額 `balance`：

| 欄位 | 型別 | 必填 | 意思與單位 | 永豐 | Nova |
|---|---|---|---|---|---|
| `accountRef` | 文字 | 是 | 帳戶的代稱 | 本機的對照表 | 本機的對照表 |
| `currency` | 文字 | 是 | 幣別 | 新台幣 | 待查 |
| `cash` | 元 | 是 | 交割帳戶的餘額 | `acc_balance` | 待查 |
| `asOfDay` | 文字 | 否 | 餘額是哪一天的 | `date` | 待查 |

```json
{
  "type": "position", "v": 0, "instrument": "SIM:A001", "source": "sim",
  "ts": 1796085000000000,
  "accountRef": "acct-1", "kind": "cash",
  "quantity": 2000, "avgPrice": 4755, "prevQuantity": 2000
}
```

```json
{
  "type": "balance", "v": 0, "source": "sim",
  "ts": 1796085000000000,
  "accountRef": "acct-1", "currency": "TWD", "cash": 250000, "asOfDay": "2026-12-01"
}
```

### 2.9 模組加的資料類型，與預留的圖上標註

- 模組可以加新的資料類型，名稱寫成 `模組 id/名稱`。例如藍圖第 4 節的「券商分點」，就是 `istock.brokerflow/branchFlow` 這樣的一個新類型，加上一個提供它的轉接器、一個顯示它的面板。
- 新類型在說明書的 `provides.dataTypes` 宣告（第 4 節），每一筆都帶 1.6 的共同欄位。核心只看共同欄位來分送、快取，不讀其他內容，所以加新類型不用改核心。
- **圖上標註（只預留位置，不展開）**：之後的「畫線與標註」模組（畫線、訊號點、買進點、賣出點、註記）分兩種來源：
  - 運算算出來的標記（例如策略的買賣點）：用指標輸出的 `marker` 畫法（第 4 節），不另訂格式。
  - 使用者自己畫的線與註記：這是使用者的資料，要跨裝置同步，屬於品質規範的[高風險範圍](../agents/quality.md#高風險範圍)「使用者資料的格式」，做那個模組時再訂。核心先保留 `annotation` 這個類型名稱給它。
  - → 線的格式見 [D-014](../decisions/D-014.md) 第 2 點與[畫線模組的設計〈線存什麼〉](drawing.md#4-底層邏輯線存什麼)（2026-12-18）；施工時把定好的欄位寫進這一節。

**使用者畫的線 `annotation`**（[畫線第 1 段](../tasks/drawing.md#第-1-段線的格式交易分鐘軸價格基準幾何與吸附)定的，型別與檢查在 `packages/model/src/drawing/format.ts`）：

- 使用者的資料，不是行情：沒有 1.6 的 `source`、`ts`、`seq`，改用自己的 `revision` 與 `updatedAt`（和到價提醒一樣）。`v` 是 0；之後只加選填的欄位（1.7），不認得的欄位檢查時原樣留著、存回去不刪。
- 伺服器收指令（`create`、`update`）用 `checkDrawing` 檢查；不合格只回原因的代碼，不帶線的內容。裝置收推播、從裝置的存檔讀出來不篩：讀不懂的線（之後的版本、不認得的 `kind`）照樣存著、不刪、不送刪除（拒收不等於刪除），只有缺了編號、商品或版本、沒辦法追蹤的才不收；所以裝置 `store` 拿到的線不保證都合格，畫之前再檢查（[畫線第 2 段](../tasks/drawing.md#第-2-段伺服器存線與同步)）。

| 欄位 | 型別 | 必填 | 意思 |
|---|---|---|---|
| `type` | 文字 | 是 | `annotation` |
| `v` | 整數 | 是 | 0 |
| `id` | 文字 | 是 | 裝置產生的編號（離線也能先建）：英數、`_`、`-`，8～64 字 |
| `instrument` | 文字 | 是 | 商品代碼（1.1） |
| `kind` | 列舉 | 是 | `trend` 趨勢線、`hline` 水平線、`ray` 射線、`channel` 平行通道、`rect` 矩形、`text` 文字註記、`measure` 釘住的量尺、`mark` 買賣點標記 |
| `basis` | 列舉 | 是 | 畫在哪一種圖上：`raw` 原始、`adjusted` 還原權息、`futures-continuous` 期貨連續月 |
| `points` | 陣列 | 是 | 錨點，個數照 `kind`：水平線、文字、買賣點 1 個，趨勢線、射線、矩形、量尺 2 個，通道 3 個（前兩點是底線，第三點定平行線） |
| `points[].t` | 時間點 | 是 | 錨點的時刻（1.5），0 ≤ 值 < 2^52 的整數；只有固定價格的水平線不寫 |
| `points[].p` | 數字 | 是 | 原始價格（沒有還原、沒有換月調整），乘法和 1.2 一樣，但可以有小數（從還原價換回來的不一定落在升降單位上）；0 < 值 < 2^52 |
| `points[].snap` | 物件 | 否 | 吸附：`{ at, span }`，`at` 是 `open`、`high`、`low`、`close`，`span` 是吸的時候那張圖的週期（例如 `1d`：那一天的最高；寫法同 `intervals`）；沒有 `t` 的不能吸 |
| `style.color` | 文字 | 是 | 主題的顏色編號 `c1`～`c99`，或 `up`、`down`、`accent`；不存色碼 |
| `style.width` | 整數 | 是 | 1～4，粗細的整數值（CSS 的點）；有 `px` 時是 `px` 無條件進位，給還不認得 `px` 的裝置畫 |
| `style.px` | 數字 | 否 | 真的粗細（CSS 的點），0 < 值 ≤ 4，可以有小數（2026-12-24 加，給 0.5、1.5 用）。無條件進位不等於 `width` 時不算數，照 `width` 畫：舊裝置只改了 `width` 的線不會停在舊的粗細 |
| `style.dash` | 列舉 | 是 | `solid`、`dash`、`dot` |
| `style.extend` | 列舉 | 否 | `none`（不寫時）、`left`、`right`、`both` |
| `text` | 文字 | 文字註記要 | 最多 200 字（照 Unicode 的字數），可以換行、不收其他控制字元；個人的資料，不寫進 log |
| `side` | 列舉 | 買賣點要 | `buy`、`sell` |
| `intervals` | `all` 或陣列 | 是 | 哪些週期顯示：`all`，或自己勾的週期（最多 12 個、不重複）；週期寫成 `1m`～`240m`、`1d`、`1w`、`1mo` |
| `locked`、`hidden` | 布林 | 是 | 鎖定、隱藏 |
| `revision` | 整數 | 是 | 這條線的版本，伺服器每改一次加 1；≥ 0 |
| `updatedAt` | 時間點 | 是 | 最後修改的時間點，範圍同 `points[].t` |

整條寫成 JSON 最多 4 KB。

```json
{
  "type": "annotation", "v": 0, "id": "example-line-01", "instrument": "SIM:9101",
  "kind": "trend", "basis": "adjusted",
  "points": [
    { "t": 1789000000000000, "p": 47012.5, "snap": { "at": "low", "span": "1d" } },
    { "t": 1792000000000000, "p": 59380 }
  ],
  "style": { "color": "c3", "width": 1, "dash": "solid", "extend": "right" },
  "intervals": "all", "locked": false, "hidden": false, "revision": 3, "updatedAt": 1792100000000000
}
```

### 2.10 除權息與其他價格調整 `corporateAction`

還原權息的日、週、月 K 要用（[骨架的規格 5b](../tasks/skeleton.md#第-5-段網頁-app-與畫面模組)，使用者 2026-12-01 要求）。一筆代表某一檔某一天的參考價不等於前一天的收盤價：除權息，或減資、變更面額之後恢復買賣。

| 欄位 | 型別 | 必填 | 意思與單位 | 永豐 | Nova |
|---|---|---|---|---|---|
| `tradingDay` | 文字 | 是 | 事件那一天：除權息交易日，或減資、變更面額之後恢復買賣的第一天 | 換日時比對 `instrumentDay` | 同左 |
| `prevClose` | 價格 | 是 | 前一個有成交的交易日的收盤價；停止買賣過的，是停止前最後一天的 | 自己存的日 K | 同左 |
| `referencePrice` | 價格 | 是 | 那一天的參考價（2.2） | `reference` | `referencePrice` |
| `kind` | 列舉 | 否 | `dividend` 除權息、`capitalReduction` 減資、`parValue` 變更面額、`split` 分割或合併股數（美股；同一天也配息的合成一筆，寫 `split`）；只從參考價看出來、不知道原因的不寫 | 不寫 | 不寫 |

```json
{
  "type": "corporateAction", "v": 0, "instrument": "SIM:A001", "source": "sim",
  "ts": 1784075400000000,
  "tradingDay": "2026-07-15", "prevClose": 5000, "referencePrice": 4875, "kind": "dividend"
}
```

- 還原因子 = `referencePrice` ÷ `prevClose`，用的時候才除；存的是兩個整數，和 1.2 一樣不存小數。還原的算法、為什麼不存還原後的價格，見骨架的規格 5b。
- 存的 K 棒一律是原始價格。來源給的還原好的 K 棒（2.5 的 `adjusted`，例如 Nova 歷史 K 的參數）不存：還原一律由核心照事件算，每個來源算出來才一樣。
- 同一檔同一天只留一筆，順序是：交易所的事件表 ＞ 其他歷史來源的事件表（FinLab）＞ 其他歷史來源從還原價反推的 ＞ 伺服器從參考價看出來的（使用者 2026-12-06 選以交易所的參考價為準，[公開資料轉接器 3.3](../tasks/twse-tpex-adapter.md#33-幾個來源都有同一天的事件時)）。蓋掉伺服器看出來的、參考價又對不上時，記一次「對不上」的次數。
- 伺服器從參考價看事件時，只比前一個交易日有成交的：前一天沒成交的，交易所會用那天收盤時最後揭示的最高買進或最低賣出價調整參考價，不是除權息（[骨架結果檔第 21 項](../tasks/results/skeleton.md#里程碑的回顧與安全檢查)）。
- 美股的從 Tiingo 來（`adapters/tiingo`，[美股第 4 段](../tasks/us-stocks.md#第-4-段歷史)）：參考價＝（前收 − 配息）÷ 分割倍數，只用來還原。當天的漲跌不用它，市場模組的 `corporateActions` 寫 `false`，伺服器也不從參考價看事件。
- 存在 `market.sqlite`：可以從歷史資料的來源重抓（D-005）。`kind` 存成文字，加了 `split` 不用升級資料庫；退回舊版時，那幾筆當成沒寫原因，還原照樣對。
- 能力名稱 `history.corporateAction`（第 3 節）。

### 2.11 永豐的美股

上面各表「永豐」那一欄寫的是台股；美股的欄位另一套（`adapters/sinopac/src/us.ts`，[美股第 2 段](../tasks/us-stocks.md#第-2-段永豐轉接器接美股)）。時間都是 UTC，數量是股，價格換成 4 位小數。

| 標準格式 | 永豐的美股 |
|---|---|
| 商品 `symbol`、`venue` | `code` 原樣（`BRK.A`、`ABR-D`）；`venue` 一律 `US`，交易所（`exchange`）只在轉接器裡用 |
| 商品 `kind`、`name` | `instrument_type` 是 `ETF` 的是 `etf`，其餘 `stock`；`short_name`，沒有就 `name` |
| 當日資料 `referencePrice` | 前一個交易日的正規盤收盤：快照的 `close`（還沒開盤）或 `close` − `change_price`；和商品資料的 `reference` 差超過 15% 當成分割，用 `reference` |
| 成交 `price`、`size`、`side` | `price`（文字）、`volume`、`tick_type`（1 外盤、2 內盤）；哪些成交算價格見[結果檔](../tasks/results/us-stocks.md#2a-轉接器) |
| 成交 `marketSession` | `session`：`Overnight`、`PreMarket`、`Regular`、`AfterHours` 換成市場規則的 `id` |
| 成交 `cumVolume`、`cumTurnover` | `total_volume`、`total_amount` |
| 買賣價 | `bid_price`、`bid_volume`、`ask_price`、`ask_volume`，只有最佳一檔 |
| K 棒 | `datetime`（UTC，標在結束）、`Open`…`Volume`、`Amount`；查的時候 `sessions` 四段都要寫，不寫只回正規盤 |
| 快照 `last`、`regularLast` | 盤外用 `ext_close`，正規盤用 `close`；`regularLast` 是正規盤開了之後的 `close`。盤前、夜盤的 `close` 是前一天的收盤，不當成 `last`，還沒有盤外價就不放 |

## 3. 轉接器的能力宣告

藍圖第 5 節：每家來源宣告自己能做什麼、額度多少，核心依能力和剩餘的額度分派工作，一家斷線時切到另一家。轉接器也是模組，能力寫在說明書的 `provides.adapter`：

| 欄位 | 意思 |
|---|---|
| `source` | 這個轉接器在 1.6 的 `source` 欄位裡的名字 |
| `venues` | 能提供哪些市場 |
| `quotas` | 幾個能力共用的額度，例如即時訂閱數（成交、五檔共用）、連線數。每一項寫 `max` 與 `scope`：`connection` 是每條連線各算，`login` 是同一組登入一起算 |
| `capabilities` | 能力清單，名稱見下表；每一項可以寫它用掉哪個共用額度、每次用多少（`uses`；用量要執行時才知道的寫 `"reported"`）、自己的次數上限（`rate`：幾秒內幾次）、一次最多幾檔（`perRequest`），歷史資料另寫支援的週期（`intervals`）與最早到哪一天（`earliest`） |
| `credentials` | 要使用者填哪些登入資料：只寫名稱、顯示的標題、哪些能力要用；**不寫值**，值存在本機的加密保管處 |

| 能力名稱 | 意思 |
|---|---|
| `realtime.trade` | 即時逐筆 |
| `realtime.book` | 即時五檔 |
| `realtime.bar` | 即時 K 棒（永豐的 `KBar`、Nova 的 `candles`）；核心預設自己合成，這個只當備援 |
| `snapshot.market` | 一次拿整個市場的快照 |
| `snapshot.list` | 指定代號拿快照 |
| `history.bar` | 歷史 K |
| `history.trade` | 當天或以前的逐筆 |
| `history.corporateAction` | 以前的除權息與其他價格調整（2.10） |
| `instrument.list` | 商品清單與當日資料；清單留在伺服器的市場（4.1 的 `listing`）是整個市場的代號，加上指定那幾檔的商品資料與當日資料 |
| `account.read` | 讀帳務 |
| `order.place` | 下單；第一版沒有，以後宣告了也預設關閉 |

- 說明書裡的數字是照官方文件寫的預設值。文件互相矛盾（例如 Nova 的 300 或 1,000）或實測不同時，使用者的設定可以覆蓋；執行時以轉接器回報的為準（2.7 的 `usage`）。
- 會隨使用情況變的額度（永豐的每日流量看近 30 天的成交金額），寫 `"reported": true`，由轉接器執行時回報。

永豐的例子（數字照[藍圖第 5 節](product-vision.md#5-行情來源不綁定單一券商)，`scope` 待實測）：

```json
{
  "manifest": 0,
  "id": "istock.adapter-sinopac",
  "name": "永豐行情",
  "version": "0.1.0",
  "core": ">=0 <1",
  "runsOn": ["server"],
  "process": "shared",
  "activation": ["startup"],
  "provides": {
    "adapter": {
      "source": "sinopac",
      "venues": ["TWSE", "TPEX", "TAIFEX", "US"],
      "quotas": {
        "subscriptions": { "max": 200, "scope": "login" },
        "connections": { "max": 5, "scope": "login" },
        "dailyBytes": { "reported": true }
      },
      "capabilities": [
        { "name": "realtime.trade", "uses": { "subscriptions": 1 } },
        { "name": "realtime.book", "uses": { "subscriptions": 1 } },
        { "name": "snapshot.list", "perRequest": 500, "rate": { "count": 50, "perSeconds": 10 }, "uses": { "dailyBytes": "reported" } },
        { "name": "history.bar", "intervals": ["1m"] },
        { "name": "instrument.list" },
        { "name": "account.read" }
      ],
      "credentials": [
        { "name": "apiKey", "title": "API Key", "for": ["*"] },
        { "name": "secretKey", "title": "Secret Key", "for": ["*"] }
      ]
    }
  },
  "permissions": ["network:localhost", "credentials:apiKey", "credentials:secretKey"],
  "entry": { "server": "src/index.ts" }
}
```

永豐的轉接器不直接連永豐：它連本機的 `shioaji` 程式（本機的 HTTP 與 SSE），所以網路權限只有 `localhost`；金鑰在啟動 `shioaji` 時用環境變數交給它，連本機時也要認證（[D-004](../decisions/D-004.md) 第 2 點）。

台新 Nova 的寫法不同的地方：預設關閉；`process` 寫 `separate`，另開一個 Windows 服務、用另一個帳號跑；`credentials` 是身分證字號、登入密碼、憑證檔與憑證密碼，由它自己的本機管理通道輸入、自己加密，核心不經手；`capabilities` 只列行情，不列 `account.read`（D-004 第 1、6 點）。

模擬行情的例子。它的額度可以在設定裡調小，用來測核心的分派、額度用完、斷線備援（第 5 節）：

```json
{
  "manifest": 0,
  "id": "istock.adapter-sim",
  "name": "模擬行情",
  "version": "0.1.0",
  "core": ">=0 <1",
  "runsOn": ["server"],
  "process": "shared",
  "activation": ["startup"],
  "provides": {
    "adapter": {
      "source": "sim",
      "venues": ["SIM"],
      "quotas": {
        "subscriptions": { "max": 20, "scope": "login" }
      },
      "capabilities": [
        { "name": "realtime.trade", "uses": { "subscriptions": 1 } },
        { "name": "realtime.book", "uses": { "subscriptions": 1 } },
        { "name": "snapshot.market" },
        { "name": "history.bar", "intervals": ["1m", "1d"], "earliest": "2024-01-01" },
        { "name": "instrument.list" },
        { "name": "account.read" }
      ],
      "credentials": []
    },
    "settings": [
      { "id": "seed", "type": "integer", "default": 1, "scope": "user", "title": "亂數種子" },
      { "id": "subscriptionLimit", "type": "integer", "default": 20, "scope": "user", "title": "模擬的訂閱上限" }
    ]
  },
  "entry": { "server": "src/index.ts" }
}
```

## 4. 模組說明書

每個模組附一份說明書（藍圖原則 4），主程式讀說明書就知道它要什麼資料、提供什麼、要哪些權限、什麼時候載入。

| 欄位 | 必填 | 意思 |
|---|---|---|
| `manifest` | 是 | 說明書格式的版本，第 1 版是 0（1.7） |
| `id` | 是 | 模組的唯一名稱：小寫英文、數字、`-`、`.`，例如 `istock.kline-chart`；內建模組用 `istock.` 開頭 |
| `name` | 是 | 顯示的名稱 |
| `version` | 是 | 模組自己的版本，寫成 `主.次.修`（semver） |
| `description` | 否 | 一句話說它做什麼 |
| `core` | 是 | 需要的核心格式版本範圍 |
| `runsOn` | 是 | `device`（裝置上的網頁 App）、`server`（伺服器），或兩個都寫 |
| `activation` | 是 | 什麼時候載入（原則 5「用到才載入」），清單，見下表 |
| `requires` | 否 | 要讀的標準資料：每項寫 `type`、`v`、`mode`（`live` 即時、`history` 歷史、`snapshot` 快照）。要看哪一檔由面板的連動群組或使用者決定，不寫在這裡 |
| `provides` | 是 | 提供什麼，見下表 |
| `permissions` | 否 | 要的權限，見下表；沒寫的核心不給 |
| `process` | 否 | 只給轉接器：`shared` 跑在核心的程序裡（不寫就是這個）、`separate` 另開程序與服務帳號。拿得到下單能力的帳密的轉接器一定要寫 `separate`（[D-004](../decisions/D-004.md) 第 1、6 點） |
| `entry` | 是 | 程式的進入點：`device`、`server` 各寫一個檔案路徑（相對於模組的資料夾），`runsOn` 寫了哪邊就要有哪邊；寫法見第 6 節 |

`provides` 裡的 `id` 是模組裡的名稱，全域的名稱是 `模組 id/名稱`，例如 `istock.indicator-macd/macd`。

| `provides` 的項目 | 內容 |
|---|---|
| `panels` | 畫面模組的面板：`id`、`title`、`tab`（選填，疊在分頁裡時標籤上的短名字，最多 6 個字；沒寫用 `title`）、`linkable`（會不會跟著連動群組切換個股，原則 7）、`devices`（適合 `desktop`、`tablet`、`phone` 哪些）、`hideFor`（選填，選到這幾種商品時版面不顯示這個面板，種類照 `Instrument.kind`；例如五檔、分價、逐筆寫 `["index"]`，[D-011](../decisions/D-011.md)） |
| `widgets` | 小元件：模組交給別的面板放的一小塊畫面（例如自選股的 ☆）：`id`、`title`、`slot`（放在哪個位置：`instrumentActions` 是個股的標題列，`instrumentNoteAction` 是備註的按鈕：手機在標題列，電腦 K 線在漲跌幅的後面，`instrumentNote` 是個股的標題下面一整行，例如自選股的備註；`instrumentHolding` 是這一檔持有多少，手機在漲跌的右邊、電腦 K 線在備註那一行，沒有東西時小元件把自己那一塊藏起來；`topBar` 是外殼的頂端一行，不跟著哪一檔換，例如頂端的加權，外殼另外給打開個股頁的 `open` 與一直收即時成交的 `keepLive`）。放的面板只叫 SDK 的 `widgets(slot, element)` 留位置、換股票時告訴它，不認得小元件的規則（[自選股的規格 3.1](../tasks/watchlist-editing.md#31-誰負責什麼)）；進入點匯出 `widgets` |
| `indicators` | 指標（原則 3，純計算）：`id`、`title`、`input`（通常是 `bar`）、`params`（每個參數的 `id`、`type`、`default`、`min`、`max`）、`outputs`（每條輸出的 `id`、`title`、建議的畫法 `plot`：`line`、`histogram`、`band`、`marker`，畫在哪裡 `place`：`overlay` 疊在主圖、`pane` 另開副圖）、`warmup`（要先有幾根 K 棒才算得出來，寫成參數的算式）；選填的 `short`（疊在 K 線上時的簡稱，例如 `MA`，圖上接參數寫成 `MA20`）與 `defaults`（每個週期預設疊哪幾條：`{ "intervals": ["1d"], "lines": [{ "period": 5 }] }`，週期寫 `1d`、`5m`，或 `minute` 全部的分 K、`*` 其他沒寫到的；一項最多 8 條，見[均線模組的規格](../tasks/ma-lines.md#32-說明書加的欄位)）。副圖的範圍、參考線與顏色怎麼變還沒有欄位，指標包開工時照 [D-019](../decisions/D-019.md) 補 |
| `conditions` | 條件，選股掃描與到價提醒共用（原則 3）：`id`、`title`、`input`、`params`，輸出真假 |
| `commands` | 指令：`id`、`title`、預設快捷鍵 `keys`（可省略） |
| `settings` | 設定項：`id`、`type`、`default`、`title`、`scope`（`device` 每台裝置各自，例如版面；`user` 跟著使用者在裝置間同步，例如顏色） |
| `groups` | 自動群組：模組提供、內容由它自己更新的唯讀自選股群組（例如最近看過）：`id`、`title`；自選股模組只顯示（[自選股的規格](../tasks/watchlist-editing.md)第 5 段）。選填 `panel`：選到這一組時，清單那一塊改由同一個模組的這個面板畫；選填 `private`：自選股與其他模組只拿得到名稱，拿不到裡面有哪幾檔，有 `account.read` 的模組一定要寫（[帳務第 3 段](../tasks/accounting.md#第-3-段庫存畫面與隱私模式)）。`runsOn` 要有 `device`，`activation` 要有 `group:<id>`，進入點匯出 `groups` |
| `pages` | 整頁：和看盤並排的一頁（例如交易分析），網址是 `#/page/<id>`，頂端一行（手機是底部快捷列）照這裡列入口：`id`、`title`、`tab`（選填，手機快捷列那一格的短名字，最多 4 個字；沒寫用 `title`）、`devices`（同 `panels`；沒寫的那種畫面不列）、`hidden`（選填，還沒做完：不列入口）。有 `account.read` 的模組，沒有帳務時也不列。離開那一頁就關掉，看盤那一頁一直留著。手機讀帳務的頁，外殼把遮住金額的眼睛放在右上角，模組最上面 44 px 高的一行右邊讓開 `--page-corner`。`runsOn` 要有 `device`，`activation` 要有 `page:<id>`，進入點匯出 `pages`（建立整頁的函式，SDK 的 `PageFactory`；[交易分析第 4 段](../tasks/trade-analysis.md#第-4-段畫面一獲利風險長期持有)） |
| `layers` | K 線圖面上的圖層（例如畫線）：`id`、`title`。每張 K 線圖打開時，核心叫進入點匯出的 `layers.<id>`（建立提供者的函式），傳進那張圖的圖面（SDK 的 `ChartSurface`：登記圖層、時間與價格換成螢幕座標、資料變了與畫面變了的通知）。`runsOn` 要有 `device`，`activation` 要有 `layer:<id>`（[畫線施工第 3 段](../tasks/drawing.md#第-3-段k-線圖面)） |
| `themes` | 外觀主題：`id`、`title`、`scheme`（`dark` 或 `light`）、`tokens`（樣式變數 → 值，要給齊必填的顏色；能設哪些見 `packages/model/src/theme.ts`。交易分析的三個顏色是選填，沒給的用重點色、次要文字與第一條均線）。主題只有資料、沒有程式：只提供主題的模組 `runsOn` 寫 `device`、`entry` 寫空的 `{}`，不用進入點（[第一批第 5 段](../tasks/first-release-batch1.md#第-5-段套用挑好的設計樣式自訂)） |
| `markets` | 市場規則（4.1）：時區、交易時段、換日、休市日、交易單位、升降單位、K 棒的切法。和主題一樣只有資料、沒有程式：只提供市場的模組 `runsOn` 寫 `["device", "server"]`、`activation` 寫 `["startup"]`、`entry` 寫空的 `{}` |
| `dataTypes` | 新的資料類型（2.9）：`type`、`v`、欄位說明的連結 |
| `adapter` | 轉接器的能力宣告（第 3 節） |

`activation` 的寫法：

| 寫法 | 什麼時候載入 |
|---|---|
| `panel:<面板 id>` | 使用者打開這個面板時 |
| `page:<整頁 id>` | 使用者打開那一頁時（`provides.pages` 的每一頁都要寫） |
| `widget:<小元件 id>` | 打開一個留了這個位置的面板時 |
| `group:<群組 id>` | 開 App 時（每一組的提供者一開始就建好；`provides.groups` 的每一組都要寫） |
| `layer:<圖層 id>` | 打開一張 K 線圖時（每張圖各建一個提供者；`provides.layers` 的每一層都要寫） |
| `indicator:<指標 id>`、`condition:<條件 id>` | 有圖表、掃描或提醒用到它時 |
| `command:<指令 id>` | 使用者叫這個指令時 |
| `dataType:<類型>` | 有人要這種資料時 |
| `startup` | 一開始就載入；只給轉接器、到價提醒這種非一直開著不可的 |

權限：

| 權限 | 可以做什麼 | 怎麼給 |
|---|---|---|
| `account.read` | 讀自己的帳務（2.8）；`requires` 有 `position`、`balance` 的一定要寫 | 第一次啟用時問使用者；內建的不問，設定帳務金鑰就算同意 |
| `order.place` | 下單 | 預設關閉，使用者在設定裡打開才給；每一筆都由核心跳出確認，模組不能略過，也不能代按 |
| `notify.push` | 送推播到使用者的裝置 | 第一次啟用時問使用者 |
| `network:<網域>` | 模組自己連外，只准連列出來的網域（例如轉接器連券商、FinLab 模組連 FinLab） | 第一次啟用時列出網域問使用者 |
| `credentials:<名稱>` | 讀本機加密保管處裡指定的登入資料；只給轉接器 | 安裝轉接器時設定 |
| `storage.device` | 在裝置上存資料（例如日 K 的快取） | 不問，設定頁看得到用量 |

- 💡 同時能連外又能拿即時行情的模組，等於有能力把行情轉給別人，違反證交所的轉接規定（藍圖第 5 節）。草案先規定：轉接器以外的模組，`network` 權限和 `requires` 裡的即時行情不能同時要；真的需要時再談。
- 💡 帳務一樣：轉接器以外的模組，`network` 和 `account.read` 不能同時要，不然等於有能力把帳務送出去。
- 指標拿到的 K 棒由核心先換成實際價格（小數），輸出也是小數：指標本來就是近似值；整數規則是給成交、五檔、K 棒這些數字必須對得起來的資料用的。
- K 線圖要疊哪些指標由使用者在面板裡選，核心把指標的輸出交給它；K 線圖的說明書不必列出每個指標，模組之間也不直接呼叫（原則 6）。
- [D-004](../decisions/D-004.md) 另外定了：伺服器端的模組只收 repo 裡審過的（第 6 點）；模組只能引用 `packages/sdk`，互相引用由檢查擋下（第 8 點）；畫面模組的介面不綁框架，主程式給一塊畫面、模組自己畫（第 3 點）。

K 線圖（畫面模組）的例子：

```json
{
  "manifest": 0,
  "id": "istock.kline-chart",
  "name": "K 線圖",
  "version": "0.1.0",
  "core": ">=0 <1",
  "runsOn": ["device"],
  "activation": ["panel:kline"],
  "requires": [
    { "type": "bar", "v": 0, "mode": "history" },
    { "type": "bar", "v": 0, "mode": "live" },
    { "type": "snapshot", "v": 0, "mode": "snapshot" }
  ],
  "provides": {
    "panels": [
      { "id": "kline", "title": "K 線圖", "linkable": true, "devices": ["desktop", "tablet", "phone"] }
    ],
    "commands": [
      { "id": "next-interval", "title": "切換到下一個週期", "keys": "Alt+I" }
    ],
    "settings": [
      { "id": "interval", "type": "interval", "default": "1d", "scope": "device", "title": "預設週期" },
      { "id": "upColor", "type": "color", "default": "#e5484d", "scope": "user", "title": "上漲的顏色" }
    ]
  },
  "entry": { "device": "src/index.ts" }
}
```

MACD（運算模組）的例子：

```json
{
  "manifest": 0,
  "id": "istock.indicator-macd",
  "name": "MACD",
  "version": "0.1.0",
  "core": ">=0 <1",
  "runsOn": ["device", "server"],
  "activation": ["indicator:macd"],
  "requires": [
    { "type": "bar", "v": 0, "mode": "history" }
  ],
  "provides": {
    "indicators": [
      {
        "id": "macd", "title": "MACD", "input": "bar",
        "params": [
          { "id": "fast", "type": "integer", "default": 12, "min": 2, "max": 200 },
          { "id": "slow", "type": "integer", "default": 26, "min": 2, "max": 400 },
          { "id": "signal", "type": "integer", "default": 9, "min": 1, "max": 100 }
        ],
        "outputs": [
          { "id": "dif", "title": "DIF", "plot": "line", "place": "pane" },
          { "id": "macd", "title": "MACD", "plot": "line", "place": "pane" },
          { "id": "osc", "title": "OSC", "plot": "histogram", "place": "pane" }
        ],
        "warmup": "slow + signal"
      }
    ]
  },
  "entry": { "device": "src/index.ts", "server": "src/index.ts" }
}
```

### 4.1 市場模組 `markets`

💡 2026-12-22 草案（[D-010](../decisions/D-010.md) 第 4 點；為什麼這樣選見[台指期的規格〈第 1 段的介面〉](../tasks/taifex-futures.md#第-1-段的介面)）。

一個市場模組放一份或好幾份市場規則，核心與裝置照著算，不認得任何一個市場；第一個例子是[台股市場模組](../../modules/market-tw/README.md)。時刻寫成當地時間的 `HH:MM`；過了午夜的寫成 24 以上（`29:00` 是隔天 05:00），一段時段從頭到尾就是一條直線，不用另外標跨日。

| 欄位 | 必填 | 意思 |
|---|---|---|
| `id`、`title` | 是 | 市場規則的名稱（例如 `tw`）與顯示的名稱 |
| `venues` | 是 | 照這份規則的市場代碼（1.1）；一個市場代碼只能出現在一份規則裡，重複的在啟動時就擋下 |
| `timeZone` | 是 | IANA 時區名稱，例如 `Asia/Taipei`、`America/New_York` |
| `utcOffset` | 否 | 沒有日光節約時間的時區寫固定的時差（`+08:00`），換算直接加減；沒寫就照 `timeZone` 查那個時刻的時差 |
| `displayTimeZone` | 否 | 畫面上的時間照哪個時區寫（IANA 名稱），不寫就是 `timeZone`。只影響寫出來的鐘點，不影響交易日與 K 棒的切法；兩邊的時差會變時（日光節約時間）照那一天的算 |
| `currency` | 是 | 幣別 |
| `sessions` | 是 | 一個交易日裡的交易時段，照時間排、不重疊（從 `preopen` 算到 `lateUntil`；和前後的交易日也不能重疊），見下表 |
| `holidays` | 否 | 休市日：`years`（表上有的年份）、`closed`（每一天的 `day` 與 `name`）、`exceptions`（那個交易日和平常不一樣：`day`、`sessions` 列出有開的那幾段的 `id`，要改時刻的另外寫，例如提早收盤改 `close`、`lateUntil`、`closingAuction`）。那一晚的夜盤不開時（例如下午才宣布停止上班），`day` 寫再下一個交易日：那段夜盤是它的。`years` 以外的年份是「不知道」，照交易日處理；整個不寫是每年星期一到五都開（模擬行情） |
| `kinds` | 是 | 有哪幾種商品（`Instrument.kind`），每一種的交易單位 `lotSize`（一張幾股；期貨一口是 1）、升降單位規則 `tickRule`、選填的 `multiplier`（成交金額＝價格 × 數量 × 它，不寫是 1）、`corporateActions`（參考價和前一天收盤不同算不算除權息；期貨的參考價是結算價，不算）、選填的 `priceLimit`（`false` 是沒有每天的漲跌停，例如美股；不寫照原本的，股票是參考價 ±10%）、選填的 `settlement`（每個月到期換月的商品：每月第 `week` 個星期 `weekday` 結算，遇休市順延，到期的月份交易到 `close`；有寫的才算換月價差、K 線才調平，[台指期第 5 段](../tasks/taifex-futures.md#第-5-段歷史-k-與換月調平)）。大盤指數（`index`）就是台股的一種商品（[D-011](../decisions/D-011.md)） |
| `tickRules` | 否 | 升降單位的規則表：`name`、`decimals`、`bands`（`from` 起用 `tick`；`from` 要是這一段與前一段 `tick` 的倍數）。名稱在所有市場裡不能重複。選填的 `offTick`：成交落在兩個升降單位中間、小數比 `decimals` 多都是正常的（美股場外的成交），四捨五入、不記警告 |
| `listing` | 否 | 商品清單放哪裡：不寫就是整份送給裝置（台股、期貨）；`search` 是留在伺服器，裝置搜尋時才問，只有有人要的那幾檔才查商品資料與快照（美股一萬兩千多檔，[美股第 1 段](../tasks/us-stocks.md#第-1-段市場規則與核心)第 6 點）。要有 `stock` 這種商品：還沒查過的先照它的規則 |
| `booksPerSecond` | 否 | 買賣價每檔每秒最多送裝置幾次（1～50），中間的只留最新一筆，停下來時最後一筆一定送到；不寫就每一筆都送。伺服器自己（快照、到價提醒）照樣用轉接器送來的每一筆（轉接器可以先把同一次讀到的合併成最新一筆，永豐的美股這樣做），逐筆成交不合併 |
| `bookLevels` | 否 | 來源的買賣價有幾檔（1～5），不寫是 5。寫 1 的（美股），五檔那一格只留一列，不留其他四檔的空位 |
| `partialTrades` | 否 | 即時的逐筆成交不是全部（美股不送零股），累計量與累計金額才是：伺服器即時合成的 1 分 K，量與成交金額用累計的差算。不寫是每一筆都送，照每一筆加起來 |

| `sessions` 的欄位 | 意思 |
|---|---|
| `id` | 名稱，例如 `day`、`night` |
| `title` | 選填：畫面上寫的名稱，例如「夜盤」「日盤」；一天只有一段的市場不用寫 |
| `on` | 開盤在哪一天：`same`（不寫就是這個）、`previous`（期貨夜盤：前一個**交易日**的晚上，隔著週末與長假）或 `dayBefore`（美股夜盤：前一個**日曆日**的晚上；那一天休市也開，交易日自己休市就不開） |
| `extended` | 選填：盤外時段。交易日與分鐘 K 照算，但不算進日 K、開盤價與當天高低，盤中才做的事（保持清醒、行情停了沒、行情中斷）也不看（[美股第 1 段](../tasks/us-stocks.md#第-1-段市場規則與核心)）；每個交易日至少要有一段不是盤外 |
| `open`、`close` | 開盤、收盤 |
| `lateUntil` | 收盤之後到這個時刻的成交，併進收盤前最後一根 K 棒（延後收盤的那一筆） |
| `preopen`、`openingAuction`、`closingAuction` | 選填：開盤前、開盤前試撮、收盤前試撮從幾點開始（2.7 的 `phase`）；沒寫就沒有那個階段 |

`24:00` 以後的時刻是隔天的當地時間（`29:00` 是隔天當地的 05:00），不是開盤之後幾小時：有日光節約時間的市場差一小時。

核心照這些資料算出來的規則：

- **成交屬於哪個交易日**：先找出它落在哪一段；`on` 是 `same` 的，交易日就是那一段開盤的日期；`previous` 的，是開盤日期之後的下一個交易日，不比日曆日；`dayBefore` 的，是開盤日期的隔天，隔天休市就沒有這一段。
- **換日**：每個交易日第一段有開的時段，從 `preopen`（沒寫就是 `open`）起換到那一天。台股是當天 08:00，期貨是前一個交易日 15:00（長假前一晚的夜盤照開，所以封關日 15:00 就換到年後第一個交易日）。
- **K 棒**：分鐘 K 從它那一段的開盤起算，每一段各自重新起算，不會有一根跨兩段；日 K 一根包含整個交易日的每一段（`extended` 的不算），`start` 是交易日當地的 00:00（只是標籤，夜盤的分鐘 K 會比它早）。
- **日 K 從哪裡來**：一天只有一段的市場，用收盤後那一份全市場快照；有好幾段的，由當天的 1 分 K 合（來源收盤後的快照可能只含日盤）。1 分 K 有缺、還沒用歷史 K 補好的那一天先不寫，不留一根少一段的日 K。
- **臨時休市**：使用者標的（`mark-closed`）和 `closed` 效果一樣，馬上生效。有夜盤的市場，前一晚的夜盤已經開始之後才標的，那一晚改算進再下一個交易日：記憶體裡的與存好的 1 分 K 都改，不清掉；取消標記時改回來。`dayBefore` 的夜盤是那個休市日自己的，標了之後那一晚不屬於任何一段：核心換回前一個交易日，參考價與快照用換日前的，之後推來的不收；已經存好的那幾小時的 1 分 K 留在資料庫，取消標記時接著用。
- **核心自己的時刻**（全市場快照的時段、盤中保持清醒、多久沒資料算「市場狀態不明」）從開盤、收盤推算，不寫在說明書裡：那是核心的做法，不是市場的規則。

台股的例子（休市日只留一天）：

```json
{
  "id": "tw", "title": "台股", "venues": ["TWSE", "TPEX"],
  "timeZone": "Asia/Taipei", "utcOffset": "+08:00", "currency": "TWD",
  "sessions": [
    { "id": "day", "open": "09:00", "close": "13:30", "lateUntil": "14:00", "preopen": "08:00", "openingAuction": "08:30", "closingAuction": "13:25" }
  ],
  "holidays": { "years": [2026], "closed": [{ "day": "2026-01-01", "name": "中華民國開國紀念日" }] },
  "kinds": { "stock": { "lotSize": 1000, "tickRule": "tw-stock", "corporateActions": true }, "index": { "lotSize": 1, "tickRule": "tw-index", "corporateActions": false } },
  "tickRules": [{ "name": "tw-index", "decimals": 2, "bands": [{ "from": 0, "tick": 1 }] }]
}
```

期貨的時段與結算日（整份在 [modules/market-taifex/manifest.json](../../modules/market-taifex/manifest.json)）：

```json
{
  "sessions": [
    { "id": "night", "title": "夜盤", "on": "previous", "open": "15:00", "close": "29:00", "lateUntil": "29:05", "openingAuction": "14:50" },
    { "id": "day", "title": "日盤", "open": "08:45", "close": "13:45", "lateUntil": "13:50", "openingAuction": "08:30" }
  ],
  "kinds": { "future": { "lotSize": 1, "tickRule": "taifex-tx", "multiplier": 200, "corporateActions": false, "settlement": { "week": 3, "weekday": 3, "close": "13:30" } } }
}
```

美股的時段（整份在 [modules/market-us/manifest.json](../../modules/market-us/manifest.json)）：

```json
{
  "timeZone": "America/New_York", "displayTimeZone": "Asia/Taipei",
  "listing": "search", "booksPerSecond": 4, "bookLevels": 1, "partialTrades": true,
  "sessions": [
    { "id": "overnight", "title": "夜盤", "on": "dayBefore", "extended": true, "open": "21:00", "close": "28:00", "lateUntil": "28:00" },
    { "id": "pre", "title": "盤前", "extended": true, "open": "04:00", "close": "09:30", "lateUntil": "09:30" },
    { "id": "regular", "title": "正規盤", "open": "09:30", "close": "16:00", "lateUntil": "16:00" },
    { "id": "post", "title": "盤後", "extended": true, "open": "16:00", "close": "20:00", "lateUntil": "20:05" }
  ]
}
```

畫面照這幾段排時間軸：`packages/sdk` 的 `dayAxis` 把一天有交易的分鐘接起來（夜盤 840 分鐘、日盤 300 分鐘），今日走勢、走勢簡圖、頂端的小走勢都用它，模組不寫死幾點開盤。

夜盤沒有寫 `preopen`：換日和開盤都是 15:00。`openingAuction` 只是階段，14:50～15:00 的交易日還是當天。

## 5. 模擬行情來源（第 4 步用）

- 市場是 `SIM`，代號從 `A001` 起自編，名稱像「模擬一號」；規則照上市股票：2 位小數、一張 1000 股、`tw-stock` 的升降單位、漲跌停 10%。
- 同一個種子產生一樣的資料（[backlog〈技術債〉](../backlog.md#技術債)的「測試資料用自編代號、固定種子的產生器」）。
- 產生的格式和真的轉接器完全一樣，連試撮、漲跌停鎖住（五檔一邊是空的）、斷線（`sourceStatus`）都能模擬，畫面在雲端就能測這些情況，不用等券商的 API。
- 額度可以調小（第 3 節的例子），測核心的分派與備援。
- 也產生除權息與減資（2.10）：參考價照證交所公布的公式算，畫面在雲端就能測還原權息（[骨架的規格 5b](../tasks/skeleton.md#第-5-段網頁-app-與畫面模組)）。

## 6. 寫法

[D-004](../decisions/D-004.md) 定了語言、傳輸與資料夾，把說明書與進入點的寫法、要不要另外產生 JSON Schema、二進位怎麼排、存檔的格式交給這份。下面先列 D-004 定的，再列這份補的；補的在骨架裡做過、量過，2026-12-16 定成第 1 版（[D-012](../decisions/D-012.md)）。

### 6.1 D-004 定的

- **型別**：寫成 `packages/model` 裡的 TypeScript 型別，前後端共用；編碼與解碼也放在那裡（第 8 點）。
- **即時推播**：每台裝置一條 WebSocket，控制訊息與即時推播都先用 JSON，欄位名稱就用這份的完整名稱；量過再決定要不要改成二進位或縮短名稱（第 7 點）。量過了：切換個股與 100 檔跳動都達標，維持 JSON、不縮短（[D-013](../decisions/D-013.md) 第 3 點）。
- **收不及時**：「狀態」每檔只留最新一筆，逐筆成交與控制訊息一筆都不丟，排隊滿了就斷線，裝置重連後照流水號補拿（第 7 點，也就是 1.6）。
- **大批資料**：K 線歷史與第一次載入的全市場快照走另外的 HTTPS 請求，用固定欄位的二進位、價格用整數，切走時可以取消（第 7 點）。
- **存檔**：伺服器用 SQLite；裝置用 IndexedDB 存日 K，全市場快照放在記憶體裡（第 5 點）。
- **模組**：`modules/<名稱>/`、`adapters/<名稱>/` 一個資料夾一份說明書；進入點是一般的 JavaScript 模組，用 `import()` 用到才載入，前端由 Vite 把每個模組分開打包（第 8 點）。

### 6.2 說明書與進入點

- 說明書是模組資料夾裡的 `manifest.json`，不寫在程式裡。原因：核心要先讀說明書才知道什麼時候載入（`activation`）；寫在程式裡就得先載入程式才讀得到，「用到才載入」就做不到。Vite 打包時也直接讀它，把每個模組分開打包。
- 進入點（`entry`）指到模組的 TypeScript 原始檔，打包時轉成 JavaScript。進入點用說明書裡的 `id` 匯出實作，例如 `export const indicators = { macd: computeMacd }`、`export const panels = { kline: createKlinePanel }`。說明書宣告了、進入點卻沒有匯出（或反過來），檢查就失敗，兩邊的名稱一定對得上。
- 函式拿到什麼、回傳什麼，寫在 `packages/sdk`（骨架定了，以那裡的型別為準）。當時草案的方向：
  - **指標**：拿到一段 K 棒（每個欄位一條 `Float64Array`，價格已經換成實際價格）與參數，回傳每條輸出一條一樣長的 `Float64Array`，還算不出來的前幾根填 `NaN`。圖表、掃描、提醒都呼叫同一個函式。形成中的 K 棒每跳一次要不要只重算最後一根，量過再說。
  - **條件**：輸入和指標一樣，回傳每根 K 棒一個真假。
  - **面板**：拿到一塊畫面（一個 HTML 元素）和 SDK 的介面，回傳一個物件，至少有「換成這一檔」與「關掉」兩個方法。

### 6.3 先不另外產生 JSON Schema

- 說明書的格式只寫一份定義，放在 `packages/model`：同一份定義產生 TypeScript 型別，也在執行時檢查 `manifest.json`。CI 檢查 repo 裡的每一份說明書；核心載入時再檢查一次，不合格的模組不載入，設定頁寫出原因。
- 和「另外產生 JSON Schema」比：JSON Schema 讓編輯器能自動補完、別的語言也能檢查；但 D-004 第 6 點規定現在只收 repo 裡審過的模組，寫說明書的只有這個 repo，好處很小，又多一份要保持一致的東西。開放別人寫模組時再從同一份定義產生。
- 這份定義用 zod 寫（`packages/model/src/manifest.ts`）。

### 6.4 大批資料的二進位

💡 按欄排：

- **檔頭**：格式版本、資料類型（`bar` 或 `snapshot`）、列數、欄位清單（每欄的名稱與型別）。一整批都一樣的共同欄位（`type`、`v`、`source`，K 線歷史的 `instrument` 與 `interval`）寫在檔頭，不每列重複。
- **後面一欄接一欄**：數字欄全部用 Float64（小端序），每一欄直接對到一條 `Float64Array`。2 的 53 次方以內的整數放在 Float64 裡都是精確的，JavaScript 讀進來就是一般的數字，不用轉換。文字欄（例如快照的商品代碼）放一個字串表：先寫每個字串的長度，再接 UTF-8 的內容。
- **沒有值**（例如還沒成交的 `last`）寫 `NaN`。
- 選填的欄可以整欄沒有（例如加 `trialPrice` 之前的伺服器編的快照；`regularLast` 整批都沒有值時不放，台股的快照一個位元組都不變）：解碼時當成每一列都沒有值。
- 欄位的名稱與意思和第 2 節一樣。
- 為什麼按欄排：K 線圖與指標要的就是「一整條收盤價」，讀進來不用再拆；同一欄的數字放在一起，之後要壓縮也比較好壓。
- 第 1 段照這個方向做出來的位元組排法（識別字、JSON 檔頭、每一欄從 8 的倍數開始、交易日寫成 `yyyymmdd` 的數字），寫在 `packages/model/src/binary.ts` 開頭的註解，測試有逐位元組的例子。
- 粗估：全市場快照約 2,000 檔 × 10 欄 × 8 bytes，大約 160 KB；一檔一年的 1 分 K 約 270 根 × 245 天 × 8 欄 × 8 bytes，大約 4 MB。量過再決定要不要把價格改成 Int32、時間改成相對值或壓縮。

### 6.5 存檔的格式

- **行情資料**：表格照第 2 節的欄位，價格、數量、時間一樣存整數。例如 K 棒一張表，`instrument`、`interval`、`start` 一起當主鍵，加上 `open`、`high`、`low`、`close`、`volume`、`turnover`、`adjusted`；只存收完的 K 棒（`final` 為真），還在形成中的只放在記憶體；另外記 `source` 與 `incomplete`。即時合成的 1 分 K 另存一張同樣的表，不被歷史 K 蓋掉，接真的來源時拿來和來源的歷史 K 對照（骨架第 3 段）。裝置上的 IndexedDB 存日 K 也用同樣的鍵。伺服器的行情放在 `market.sqlite`，使用者的資料放在另一個檔 `userdata.sqlite`（[D-005](../decisions/D-005.md)）。
- **使用者的資料**（自選股、版面、提醒設定）：屬於品質規範[高風險範圍](../agents/quality.md#高風險範圍)的「使用者資料的格式」，改壞了設定會不見。這份只定原則，表格在第 4 步做的時候設計（第一版的提案見[骨架的規格第 3 段](../tasks/skeleton.md#第-3-段核心服務)），合併前請獨立查核者看：整個檔記一個格式版本，不是每一筆各記一個（SQLite 的表格是一起升級的，每筆各記只會讓同一個檔裡有好幾種格式）；改格式時附上轉換舊資料的程式，轉換前先用 SQLite 的備份功能備份（D-004 第 5 點）。

### 6.6 連線的協定

骨架第 4 段定、之後各段加的，2026-12-16 寫回來（[D-012](../decisions/D-012.md)）。逐欄的型別以程式為準，這裡只寫意思：HTTP 的路徑與每個請求的檢查在 `apps/server/src/net/http.ts` 開頭，WebSocket 的訊息在 `packages/model/src/protocol.ts`。

- **HTTP**：網頁 App 的外殼與配對頁不用裝置的鑰匙，其餘都要（[骨架第 4 段 4a](../tasks/skeleton.md#第-4-段連線配對與安全)）。大批資料走這裡：`GET /api/bars?instrument=…&interval=…&from=…&to=…`（6.4 的二進位；`interval` 只有 `1m`、`1d`，`from`、`to` 是時間點，`to` 不給就到最新），`GET /api/snapshot[/<代碼>]`（二進位）；另外有商品清單、`GET /api/search?q=…`（清單留在伺服器的市場照打的字找，4.1 的 `listing`；最多 20 檔，沒打字或超過 40 個字回 400；`?codes=A,B` 一次問幾個代號，只回完全一樣的，最多 100 個）、除權息（每個月換月的商品多帶選填的 `rolls`：每一次換月的 `tradingDay`（新的月份第一個交易日）與 `spread`（新的月份減舊的，整數價格；`null` 是沒有價差），K 棒是真價、裝置畫圖時才調）、自選股、到價提醒、跟著使用者走的設定、推播的訂閱、效能紀錄的上傳。
- **WebSocket**：每台裝置一條 `/ws`，JSON，一則訊息一個物件，`type` 說是哪一種。
    - 連上時伺服器先送 `hello`：協定版本（第 1 版是 0，1.7）、交易日、伺服器的時間、來源的狀態、市場的狀態。Linux 主機的作業系統快停止安全更新時多帶選填的 `hostSupportEnds`（哪一天，YYYY-MM-DD），設定頁提醒（[常開主機 3.3](../tasks/linux-host.md#33-管家)）。裝置看到協定版本和自己的不一樣就斷開，重新載入一次、換成伺服器上新版的網頁 App；載入過還是不一樣就停下，請使用者更新。協定版本不同不會並存，1.7 的「新舊並存」只用在資料類型。
    - **交易日**：`hello` 與 `tradingDay` 的 `tradingDay` 是主要市場（台股）的。伺服器還跑別的市場時多帶選填的 `others`，一個市場一筆：`market`（市場規則的 id，例如 `taifex`）、`tradingDay`、`from` 與 `to`（這個交易日第一段的開盤與最後一段的收盤，時間點）、`revision`（只比一不一樣：和上次的不同表示存著的 K 棒改過歸屬，或伺服器重開過，交易日一樣也要重拿）、選填的 `history`（和上次的不同表示存著的歷史 K 棒或換月價差補過：日 K 與分 K 重拿、報價照用；[台指期第 5 段](../tasks/taifex-futures.md#第-5-段歷史-k-與換月調平)）。哪個市場換日都送同一則 `tradingDay`；主要市場在商品清單與快照都換好之後送；別的市場送兩次：換日的當下（期貨 15:00 換日就開盤，成交緊跟著就到），和換好之後；標記、取消臨時休市讓交易日變了的也是，當場先說、存著的 K 棒改好再說一次（`revision` 這時才變）。裝置收得慢時同一種通知只留最新的，留在原來的位置，不會排到新的一天的成交後面。兩個市場一起換日（電腦睡醒）時，別的市場那一則裡主要市場還是前一天，它自己換好才說。臨時休市標在伺服器上，裝置照伺服器說的，不自己算；日子可能往回換（取消臨時休市）。只跑主要市場時沒有這一欄（[台指期第 3 段](../tasks/taifex-futures.md#3-分段)）。
    - **商品資料**：清單留在伺服器的市場，剛查到有人要的那一檔時送 `instrument`（內容和商品清單的一筆一樣），裝置補進或換掉手上的；不認得這一則的舊裝置略過，下次重拿清單時就有。斷線期間錯過的，裝置訂到手上沒有商品資料的那一檔時重拿一次清單。
    - **行情**：裝置送 `subscribe`、`unsubscribe`（帶用途：`viewing` 正在看、`recent` 最近看過、`preload` 預先載入、`watchlist` 自選股的列）；伺服器回 `subscribed`（每條資料流的世代與目前的流水號），之後用 `data` 推（帶資料流、世代與 1.6 的資料）。世代換了或補不回來時送 `reset`（帶 `seq`：換世代是 0，補不回來是目前的流水號），裝置從那之後接、逐筆標出缺口。斷線重連時裝置用 `resume` 取代 `subscribe`（同樣帶用途與商品，加上每條逐筆資料流上次收到的位置）；先送 `subscribe` 再送 `resume` 的話，已經訂了的不會補。伺服器只照流水號補逐筆（事件，1.6），補完再送一則 `subscribed`；狀態類只送最新的一筆；補不了或補的量太大就送 `reset`。`mode` 說那一檔現在是不是即時（名額用完時只有快照），`snapshot.version` 說全市場快照換了新的一份。
    - **用途 `alert`**：到價提醒用的訂閱由伺服器自己持有，不屬於任何裝置，沒人在看也訂著、只訂成交（[第一批第 4 段](../tasks/first-release-batch1.md#第-4-段到價提醒)）；裝置送不了這種用途。
    - **使用者的資料**：裝置送 `watchlist.command`、`alert.command`、`setting.put`，帶自己編的 `opId`；伺服器回 `watchlist.result`、`alert.result`、`setting.result`（成功，或被擋的原因），並對所有連著的裝置推 `watchlist.change`、`alert.change`、`setting.change`。會被另一台蓋掉的指令帶 `revision`（看到的版本），版本不對就擋下、回 `staleRevision`，裝置自己再拿一次最新的（自選股用 `GET /api/watchlist`）；刪掉群組（`deleteGroup`）也要帶（[第一批 3b](../tasks/first-release-batch1.md#3b-自選股多群組)）。
    - **畫的線**：裝置送 `drawing.command`（`create`、`update` 送整條線，`delete`、`restore` 送編號），伺服器回 `drawing.result`、對所有連著的裝置推 `drawing.change`。線不帶看到的版本：同一條兩台同時改，後到伺服器的算數；每條線的 `revision` 由伺服器加，裝置照它判斷推播與整份的新舊。同一個 `opId` 重送不做兩次：成功過的回那條線現在的樣子（之後別台改過、刪掉的都算進去），被拒絕過的照原本的拒絕回。全部的線用 `GET /api/drawings` 拿，最近 30 天刪掉的用 `GET /api/drawings/deleted`（[畫線第 2 段](../tasks/drawing.md#第-2-段伺服器存線與同步)）。
    - **庫存**：伺服器送 `holdings`，帶整份的 `state`，連上時一次、之後變了就送，整份換掉；`null` 是沒有帳務，裝置清掉畫面。只走 WebSocket，沒有 HTTP 的路徑。`state` 裡是 `accounts`（帳戶的代稱、數字是幾點查的，與之後查到空的、看不懂的時間）、`positions`（2.8 的 `position`，一列一個部位）、選填的 `closed`（今天賣光的：前一個交易日收盤後還有、今天開盤以後查到沒有了；只有 `accountRef`、`instrument`、`kind`、`side`、`day`、`prevQuantity`、`prevDay`，意思同 2.8；不是庫存，不算進清單與合計）、`notCovered`（有哪幾種帳戶沒算進來：`futures`、`foreign`）、`collecting`（每天的收集開著沒）、選填的 `problem`（`database` 是伺服器打不開帳務資料庫，不能當成沒有庫存）、`refresh`（按「更新」的狀態、上次的結果、現在為什麼不能按）。裝置送 `holdings.refresh`、`holdings.cancel`（按「更新」、取消排著的），不回結果，看下一則 `holdings`。
    - **交易分析**：伺服器送 `analysis`（算好的是哪一份、算到哪一天），連上時一次、之後變了就送；`null` 是沒有帳務，裝置連查過的結果一起清掉。裝置送 `analysis.query`（帶自己編的 `id` 與看到的 `revision`），伺服器只對那一台回 `analysis.reply`；送 `analysis.command`（帶 `opId`；標記、實收的股利、手續費折扣），回 `analysis.result`。只走 WebSocket，沒有 HTTP 的路徑（[交易分析 3.10](../tasks/trade-analysis.md#310-畫面和伺服器之間)）。
    - **其他**：`watchlist.viewing`（這條連線正在看哪幾組，排即時名額用）與 `watchlist.live`（每組有幾檔不是即時）、`alert.event`（觸發的提醒）、`alert.received`（手機收到推播的時間）、`alert.mode`、`market.state`、`tradingDay`、`corporateAction`、`source`、`ping`、`pong`、`error`。
- 加一種訊息或一個選填的欄位，協定版本不變：裝置略過認不得的；伺服器收到認不得的回 `error`（`badMessage`），所以新的裝置訊息要等伺服器先更新。改意思、刪掉、改名，照 1.7 升版本。

## 7. 對照的結果與待實測

兩家都轉得出這份格式，要換算的地方都寫在各欄裡了。下面這些要等接上真的來源才知道，第 4 步在使用者的電腦上接真的帳戶時一起驗（[quality.md〈本機或雲端〉](../agents/quality.md#本機或雲端)）：

2026-12-16 定成第 1 版時（[D-012](../decisions/D-012.md)）：第 1、11、13 項有答案，第 3 項永豐那邊有答案，第 4 項 [D-011](../decisions/D-011.md) 定了方向，第 12 項有一部分答案；其餘還沒驗到，不擋第 1 版，驗到時照 1.7 改（多半是加欄位或轉接器裡的換算）。

1. 13:30 收盤那一筆放進哪一根 K 棒（2.5）。收盤前的價格波動太大時會延後幾分鐘才收盤，那幾筆也要一起看；骨架先把 13:30 收盤與延後收盤的整股成交併進 13:29 那一根，14:00 以後的盤後定價不算，再拿永豐的 1 分 K 對照（[骨架的規格 8-5](../tasks/skeleton.md#第-8-段接真的來源永豐的轉接器在基準機上量)）。永豐的文件：台股一天 270 根，標在結束的時間，09:01～13:30，和這個規則對得上。
    - 2026-12-04 盤中錄的 733,000 筆逐筆（骨架 8-6）：有 319 筆的時間沒有小數（整秒），其餘都是 6 位小數，轉接器兩種都接受。1 分 K 對照時，13:25 以後永豐的歷史 K 有、我們沒有的有 216 根（收盤集合競價的那幾分鐘），13:30 那一筆的歸屬等下一個交易日比對的分項再定。
    - ✅ 2026-12-09 第四次比對通過（扣掉沒偵測到的斷線那段 99.3%）：13:25 以後的那些是永豐替沒有成交的分鐘補的量 0 的 K 棒（2.5），不是歸屬不同；照骨架的切法定（[骨架 8-5](../tasks/results/skeleton.md#8-5-第四次2026-12-09通過)）。
2. 永豐 `tick_type` 的數字對應；`bid_side_total_vol`、`ask_side_total_vol` 哪個是外盤（2.3）。永豐的歷史行情文件寫逐筆歷史的 `tick_type` 是 1 外盤、2 內盤、0 不明；即時推播是不是一樣待驗。
    - 2026-12-04 即時推播（骨架 8-6）：733,000 筆裡 `tick_type` 只有 1（386,391 筆）與 2（346,609 筆），沒有 0。1 是外盤、2 是內盤還要拿成交價和當下的五檔對照才確定；`bid_side_total_vol`、`ask_side_total_vol` 哪個是外盤也還沒驗。
3. 數量的單位：永豐歷史 K 的 `Volume`、快照的 `total_volume`；Nova 的 `size`、`volume`、`tradeVolume`（1.3）。
    - 2026-12-04（骨架 8-5、8-6）：SSE 的 `volume`、`total_volume` 是張（是 1000 倍數的比例約百萬分之四，零股盤的推播沒有出現）；歷史 1 分 K 的 `Volume` 也是張（和即時合成的比，量差 1000 倍的 0 根）。快照的 `total_volume` 還沒驗。Nova 的待驗。
    - 2026-12-16：永豐即時與歷史 K 都是張，轉接器換成股（2.5 的 `volume` 一欄）；快照與 Nova 照舊待驗。
4. 指數的代號用哪一套（1.1）。
5. 永豐快照的 `ts` 的時區（2.6）。官方的參考文件寫：台股的 `ts` 是把台北的時間當成 UTC 編的，不要再加 8 小時；HTTP 的時間文字也是台北的時間、不帶時區。待用真的資料確認。
6. 富果 SDK 的 `isReplaced` 會不會出現在台股，要不要有「更正」（2.3）。
7. Nova 的帳務欄位，這次沒讀到（2.8）。
8. Nova 的 `matchingInterval` 單位、`securityStatus` 的值（2.2）。
9. 各家訂閱上限是每條連線還是整組登入一起算（第 3 節）。
10. 試撮時的五檔，市價單那一檔怎麼表示（價格是 0、沒有這一檔，還是另外的欄位）；標準格式要不要另外標出「市價」（2.4）。
    - 2026-12-04：五檔推播裡 `simtrade` 是 true 的有 15 筆，摘要沒有分出價格是 0 的那一檔，留著待驗。
11. 永豐的 `shioaji` 程式走 HTTP 與 SSE，格式和 Python 套件的型別不同：時間是文字、SSE 的日期與時間分成兩欄、SSE 的價格是文字、快照的價格是數字、K 線歷史的欄位名稱首字大寫。各欄的「永豐」是照 Python 的型別寫的，要照鎖定版本執行時提供的 `/openapi.json` 重新核對（[骨架的規格第 6 段](../tasks/skeleton.md#第-6-段準備接真的來源)）。
    - ✅ 2026-12-03～04 核對完（骨架 8-6）：`openapi` 和轉接器以為的格式差異 0；SSE 的 `tick_stk`、`bidask_stk`、`heartbeat` 三種事件、轉接器用到的欄位與型別都對得上（價格是文字、量是整數、日期與時間分兩欄、台北時區）。推播裡沒有 `exchange`，轉接器用訂閱時的市場。
12. 永豐的 `reference`：除權息那天是不是等於交易所公布的除權息參考價（照升降單位進位以前還是以後）；一般的日子是不是一定等於前一個有成交的交易日的收盤價。2.10 靠它從參考價看出事件，誤判的話還原會錯。
    - 2026-12-13：前一天沒成交的冷門股，交易所會用那天收盤時最後揭示的買賣價調整隔天的參考價，不等於前一個有成交的交易日的收盤價；伺服器看事件時只比前一天有成交的（2.10）。除權息那天的進位還沒驗。
13. 還原要用的歷史除權息與多年日 K（FinLab 為主、公開資料備援，使用者 2026-12-01 選）：兩邊的欄位、最早到哪一天、次數或下載額度、條款（FinLab 有沒有禁止把資料給別人看）。FinLab 有沒有直接給除權息參考價的表；沒有的話，因子用相鄰兩天「還原收盤價 ÷ 原始收盤價」的比值算（前一天的比值 ÷ 當天的），參考價照 `priceDecimals` 四捨五入，再和從參考價看出來的事件對照。雲端連不上證交所與 FinLab 的網站，第一版做這兩個轉接器時在使用者的電腦上查。
    - ✅ 做完：多年日 K 與除權息由證交所、櫃買的公開資料提供，以交易所的參考價為準（2.10；[證交所、櫃買的轉接器](../tasks/twse-tpex-adapter.md)）；FinLab 補日 K 與除權息的那一段 2026-12-07 刪掉，只留登入與 Python 環境（[FinLab 的轉接器](../tasks/finlab-adapter.md)）。

## 對照的依據

這次的環境連不上永豐與台新的官方文件網站，所以改讀兩邊官方發佈的程式套件裡附的型別定義。

- **永豐 Shioaji**：PyPI 上的 [`shioaji`](https://pypi.org/project/shioaji/) 1.8.0 附的型別定義檔 `_core.pyi`：`TickSTKv1`、`BidAskSTKv1`、`Snapshot`、`KBars`、`StockInfo`、`StockPosition`、`AccountBalance`、`TwStockMarketPhase`；`kbars` 的說明寫著「ts marks the bar end」「Taiwan ts is Taipei local time as naive epoch ns」。
- **台新 Nova**：Nova 的[行情文件](https://ml-fugle-api.tssco.com.tw/FugleSDK/docs/market-data/intro/)和富果的行情 API 是同一套路徑；搜尋摘錄裡 Nova 頁面的欄位（`bid`、`ask`、`price`、`size`、`volume`、`time`、`isTrial`）也和富果的一樣。所以改讀富果官方的 SDK：npm 的 [`@fugle/marketdata`](https://www.npmjs.com/package/@fugle/marketdata) 1.8.0 與 crates.io 的 [`fugle-marketdata-core`](https://crates.io/crates/fugle-marketdata-core) 0.9.0-rc.12 的型別定義。這是推論，接上 Nova 時要逐欄核對。
- 2026-11-30 補讀了永豐官方的使用限制、市場快照、歷史行情、登入的文件，與官方 repo 給 `shioaji` 程式的 HTTP、SSE 參考文件（在使用者的電腦上讀，雲端連不上），結果寫在第 7 節第 1、2、5、11 項與[骨架的規格〈永豐的使用限制〉](../tasks/skeleton.md#永豐的使用限制)。
- 以上依公開的套件與文件整理，沒有登入任何券商，也沒有實測。
