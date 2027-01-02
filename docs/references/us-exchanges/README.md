# NYSE 與 Nasdaq：交易時段與休市日

- 目錄：[參考資料](../README.md)
- 來源：[NYSE 的交易時間與行事曆](https://www.nyse.com/trade/hours-calendars)、NYSE〈Extended Hours Trading FAQ〉（nyse.com 的 PDF，用標題搜尋）、[Nasdaq〈23/5 Trading〉](https://www.nasdaq.com/23-5-trading)與[給發行公司的問答](https://www.nasdaq.com/docs/nasdaq-global-trading-hours-faqs-for-issuers)、Nasdaq 的規則修訂申請 SR-NASDAQ-2025-109（listingcenter.nasdaq.com，用編號搜尋）、[Nasdaq 的行事曆](https://www.nasdaqtrader.com/trader.aspx?id=Calendar)、[ICE 的新聞稿](https://ir.theice.com/press)〈NYSE Group Announces 2026, 2027 and 2028 Holiday and Early Closings Calendar〉；交叉核對用開源套件 [pandas_market_calendars](https://pypi.org/project/pandas-market-calendars/) 5.7.2（MIT）算出來的行事曆
- 授權：網站資料的使用條款待查；這裡只寫事實與連結，不複製原文（[D-007](../../decisions/D-007.md)）
- 讀的版本與日期：2026-12-24；2026-12-29 再用搜尋摘錄對過一次時段、兩年的休市日與提早收盤，都一樣
- 可信度：雲端連不上這幾個網站，下面是**搜尋摘錄**，不是看到原文。休市日與提早收盤的日子和開源套件算的一致；標「待核對原文」的只有一個來源或會再改，在連得到的電腦上打開原文對一次（[美股第 2 段](../../tasks/us-stocks.md#第-2-段永豐轉接器接美股)的握手）

用到它的工作：[美股市場模組](../../../modules/market-us/README.md)、[美股的規格](../../tasks/us-stocks.md)。

## 交易時段（美東時間）

| 時段 | 時間 | 算哪個交易日 |
|---|---|---|
| 夜盤 | 前一個日曆日 21:00～04:00 | 隔天 |
| 盤前 | 04:00～09:30 | 當天 |
| 正規盤 | 09:30～16:00 | 當天 |
| 盤後 | 16:00～20:00 | 當天 |

- 夜盤從 2026-12-06（星期日）21:00 開始，第一個交易日是 2026-12-07；更早的日子交易所沒有夜盤。
- 20:00～21:00 每天停一小時。
- **夜盤的結束，兩家不一樣（待核對原文）**：NYSE Arca 到 04:00；Nasdaq 到 03:55，中間停五分鐘再開盤前（Equity Trader Alert #2026-72，之後可能再改）。市場模組寫 04:00：多出來的五分鐘沒有成交，不影響任何東西。
- 正規盤的收盤集合競價在 16:00 整之後才成交，那一筆的時間晚於 16:00。

## 休市日

- 星期六、星期日與下面的日子整天不開。**休市日的前一天晚上沒有夜盤**（那段夜盤是休市日的）；休市日當天晚上 21:00 照常開，算隔天的交易日（隔天有開的話）。
- 國定假日遇星期六提前到星期五補、遇星期日延到星期一；元旦遇星期六不補（2028 年就是：2027-12-31 照常開）。

| | 2026 | 2027 |
|---|---|---|
| New Year's Day | 01-01 | 01-01 |
| Martin Luther King, Jr. Day | 01-19 | 01-18 |
| Washington's Birthday | 02-16 | 02-15 |
| Good Friday | 04-03 | 03-26 |
| Memorial Day | 05-25 | 05-31 |
| Juneteenth | 06-19 | 06-18（補） |
| Independence Day | 07-03（補） | 07-05（補） |
| Labor Day | 09-07 | 09-06 |
| Thanksgiving Day | 11-26 | 11-25 |
| Christmas Day | 12-25 | 12-24（補） |

- 兩年都是 251 個交易日。

## 提早收盤

- 2026-11-27、2026-12-24、2027-11-26：正規盤 13:00 收，盤後 13:00～17:00。前一晚的夜盤與當天的盤前照常。
- 2026-07-02、2027-07-02 不提早收盤（補假的前一天）；2027 年的聖誕節前一天（12-23）也不提早。

## 升降單位

- 1 美元以上一次 0.01、以下 0.0001（Regulation NMS 第 612 條）。這是掛單的規則：場外撮合的成交可以落在兩個升降單位中間，價格到 4 位以上小數（[試讀](../../tasks/us-stocks.md#21-永豐us-probe-試讀兩次2026-12-24盤後用-shioaji-180正規盤用-181)的正規盤到 6 位）。
- 證管會 [2024 年通過](https://sec.gov/files/34-101070-fact-sheet.pdf)把價差小的一部分股票改成 0.005，實施日一延再延：先到 2026 年 11 月，再到 [2027 年 11 月](https://www.findknowdo.com/node/660563)（只有這一個二手來源，待核對原文）。上路時那些股票的買賣價會落在 0.01 中間：價格存 4 位，存得下。
