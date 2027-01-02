# 美股市場模組

來自：[美股的規格](../../docs/tasks/us-stocks.md)

只有資料、沒有程式：美國的股票與 ETF 的交易規則，在 [manifest.json](manifest.json) 的 `provides.markets`。格式見[核心格式 4.1](../../docs/plans/core-formats.md#41-市場模組-markets)；規則的出處見[參考資料](../../docs/references/us-exchanges/README.md)；為什麼這樣做見 [D-020](../../docs/decisions/D-020.md)與[美股的規格](../../docs/tasks/us-stocks.md)。

接永豐的伺服器從規格第 3 段起一起跑這個市場（`apps/server/src/run.ts` 的 `OTHER_VENUES`）；要關掉就拿掉那裡的 `US`，見[結果檔](../../docs/tasks/results/us-stocks.md#3c-打開)。

## 商品代碼

- 市場代碼只有一個 `US`，例如 `US:SPY`，不分 NYSE、Nasdaq：代號在各交易所之間不重複，換交易所掛牌時代碼不變。交易所寫在商品資料裡。
- 代號可以有 `.` 與 `-`，不能有 `/` 與空白。來源的寫法不一樣的（不同股別、特別股），由轉接器換。

## 時段（美東時間）

| `id` | 時間 | |
|---|---|---|
| `overnight` 夜盤 | 前一個日曆日 21:00～04:00 | `on: "dayBefore"`：星期一的從星期日晚上開始，不是星期五晚上 |
| `pre` 盤前 | 04:00～09:30 | |
| `regular` 正規盤 | 09:30～16:00 | 日 K、開高低只看這一段 |
| `post` 盤後 | 16:00～20:00 | |

- 正規盤以外的三段標 `extended`。
- 21:00 換日，和夜盤開盤是同一刻，所以沒有 `preopen`。
- `lateUntil`：前三段和下一段接著，不能留；盤後留 5 分鐘給剛好在收盤那一刻的與晚到的。正規盤收盤集合競價那一筆在 16:00 之後才到，要照來源標的時段分，不是靠這裡（規格第 1 段第 4 點）。
- 夜盤 2026-12-06 才開始有，這裡不分日期：更早的日子算出來也有夜盤這一段，只是沒有資料。
- 畫面的時間寫台北時間（`displayTimeZone`）；切日與切 K 棒照美東時間。

## 休市日與提早收盤

- 臨時休市（例如國家哀悼日）：還沒過的用 `istock-admin mark-closed <日期> US` 標；不寫 `US` 只標台股與台指期。
- **休市日的前一天晚上沒有夜盤**，休市那天晚上開始的是下一個交易日的，和期貨相反（期貨封關日晚上照開）。寫 `dayBefore` 就會這樣算，不用另外列。
- 提早收盤的三天寫在 `exceptions`：正規盤 13:00 收，盤後 13:00～17:00。
- 每年底把隔年的加進來：改 `years`、`closed`、`exceptions` 與測試（`packages/model/tests/market-us.test.ts`）。

## 商品

- 一股就是一個單位，畫面寫「股」。
- `us-stock`：存 4 位小數，1 美元以上跳 0.01、以下 0.0001。`offTick`：成交落在兩個升降單位中間、或小數超過 4 位是正常的（場外的成交），四捨五入，不記警告。
- 沒有每天的漲跌停（`priceLimit: false`）；來源的買賣價只有一檔（`bookLevels: 1`）。
- 不從參考價推除權息（`corporateActions: false`）：配息與分割由 Tiingo 給（規格第 4 段）。
