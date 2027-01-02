# 帳務資料庫的格式（第 2 版）

來自：[帳務資料庫的規格](../../docs/tasks/accounting.md)

一個 SQLite 檔，任何語言都讀得到。這份說明給要讀它的軟體看：**讀檢視表（`v_` 開頭的）就好**，名稱與欄位固定，數字已經是一般的小數。底下的表以後可能會改。

- 認這個檔：`meta` 表的 `format` 是 `istock-accounting`，`formatVersion` 是 `2`。版本比你認得的新就不要讀。第 1 版的檢視表在第 2 版都還在，名稱、欄位與意思沒變（[相容](#相容)）。
- 只讀匯出的副本，不要直接打開伺服器正在寫的那個檔。
- 檔開頭是 `iStock-acct-seal` 的是加密過的（伺服器自己用、或備份用的），SQLite 打不開：請用匯出的副本。
- 裡面沒有真的帳號：帳戶是代稱。但內容等於存摺，自己保管好，不要放上網路。
- 日子是 `YYYY-MM-DD`（交易所的日子），時間點是 epoch 微秒。真假寫成 `1`、`0`。沒有資料、券商沒給的是空的（`NULL`），不是 0。

## 用 Python 讀

只用內建的 `sqlite3`，算每個月的已實現損益：

```python
import sqlite3
db = sqlite3.connect("file:accounting.sqlite?mode=ro", uri=True)
for month, currency, pnl in db.execute("""
    SELECT substr(close_day, 1, 7), currency, SUM(pnl)
    FROM v_realized GROUP BY 1, 2 ORDER BY 1, 2"""):
    print(month, currency, pnl)
```

不同幣別的金額不要直接相加。CSV 是同樣的檢視表，UTF-8（開頭有 BOM）；用試算表打開時 `symbol` 開頭的 0 可能會被去掉，看 `instrument` 那一欄。

## 共同的欄位

| 欄位 | 意思 |
|---|---|
| `account` | 帳戶的代稱 |
| `instrument` | 商品代碼：`市場:代號`，和 K 棒資料模組一樣，兩邊可以直接對。查不到市場的、下市以後才有的寫 `UNKNOWN:代號` |
| `venue`、`symbol`、`name` | 市場（`TWSE` 上市、`TPEX` 上櫃）、代號、名稱（沒有就是空的） |
| `kind` | `cash` 現股、`margin` 融資、`short` 融券、`sbl_short` 借券賣出 |
| `direction` | `long` 先買後賣、`short` 先賣後買 |
| `quantity` | 股數，一律是正的 |
| `currency` | 幣別；同一列的金額都是這個幣別。新台幣記到元 |
| `order_no` | 券商的委託書號，**只當參考**：晚上會換、跨日會重複，不能拿來認同一筆 |
| `fee`、`tax` | 建立那一邊的手續費與稅，照券商給的 |

## 檢視表

### `v_trade`：一次買或一次賣（交易流水）

別的軟體最常要的形狀。用之前先知道四件事：

- **平倉那一邊的 `fee`、`tax` 是空的**：券商沒給。直接加總會少算成本，要算成本請加上 `v_realized` 的 `close_cost`；損益直接用 `v_realized` 的 `pnl`。
- **一列不等於一次下單**：建立的那一邊，同一天、同價、同一種的買進（融券是賣出）合成一列，因為券商沒有給能分開的編號。拿它數交易次數會少算；`trade_part` 看得到是從哪幾批合起來的。
- **`complete` 是 `0` 的，股數可能不對**：先濾掉，或到 `v_check_item` 看原因。
- 配股不是買賣，不在這裡（在 `v_open_lot`，價格是 0）。

| 欄位 | 意思 |
|---|---|
| `trade_id` | 這一筆的編號，重算不會變 |
| `trading_day` | 成交日 |
| `side`、`role` | `buy` 或 `sell`；`open` 建立部位、`close` 平倉 |
| `price` | 成交價，照券商給的（到小數第 8 位），不照跳動單位四捨五入 |
| `fee`、`tax` | 只有 `open` 有；還沒賣光的買進，稅可能是空的。平倉的稅費看 `v_realized` 的 `close_cost` |
| `day_trade_quantity` | 其中多少股是當沖（建立日等於平倉日）；明細沒補齊是空的 |
| `complete` | `1` 股數確定。`0` 是可能不對：明細還沒補齊；從買進那天起，有一天的已實現沒有查到（可能那天賣過，比券商查得到的還早的買進會一直是這樣）；賣掉之後還沒看到庫存；前後幾次庫存對不起來；平倉那天只有盤中查過；或同一檔有一批不見了，這一筆可能就是它換了價格、種類或建立日 |

### `v_realized`：一筆平倉

現股與融資是賣出，融券是買回。

| 欄位 | 意思 |
|---|---|
| `realized_id` | 這一筆的編號。券商更正了價格、股數或損益，就會換一個 |
| `close_day` | 平倉日（成交日，不是交割日） |
| `price` | 平倉的價格，和 `v_trade` 一樣不四捨五入 |
| `pnl` | 券商算的損益，已經扣掉手續費、稅與利息。**現股的已經含抱著的期間的除權息**：另外算股利的，要扣掉裡面含的，不然會重複加一次。每一批含多少在 `v_closed_lot` 的 `ex_dividend`。融資、融券有沒有含還不知道 |
| `return_ratio` | 券商算的報酬率，是比例（`0.05` 是 5%） |
| `close_cost` | 平倉時的手續費加稅，**是倒推出來的**：毛利 − 損益 − 明細寫的費用，現股再加上明細寫的除權息（損益裡含的）。算不出合理的數字就是空的，原因與算出來的數字在 `v_check_item`。**現股當沖都當成先買後賣**：券商沒有給方向，先賣後買的只有倒推不合理時才看得出來（`direction_unknown`），那時 `v_trade` 的買賣方向也是反的 |
| `day_trade_quantity` | 其中多少股是當沖 |
| `lots_complete` | 有沒有配到的每一批（`v_closed_lot`） |

### `v_closed_lot`：一筆平倉配到的一批

| 欄位 | 意思 |
|---|---|
| `realized_id`、`lot_no` | 屬於哪一筆平倉、第幾批（從 1 算）。兩筆平倉內容完全一樣時，哪幾批屬於哪一筆分不出來，重抓後可能互換 |
| `trade_id` | 是 `v_trade` 的哪一次買進（融券是賣出）；配股是空的 |
| `open_day`、`close_day` | 建立日、平倉日 |
| `open_price`、`close_price` | 建立的價格、平倉的價格，不四捨五入 |
| `cost` | 券商給的付出成本，官方的例子含手續費，可能已經減掉除權息；自己算用 `open_price × quantity` |
| `interest`、`borrow_fee` | 利息、融券的借券費 |
| `day_trade` | 這一批是不是當沖 |
| `ex_dividend` | 這一批的損益裡含多少除權息，照券商給的（第 2 版加的）。融資、融券是空的：不知道損益有沒有含，不是 0 |

### `v_open_lot`：最近一次庫存裡，還沒平倉的一批

| 欄位 | 意思 |
|---|---|
| `trade_id` | 是 `v_trade` 的哪一次買進（融券是賣出）；配股是空的。要掛筆記用這個：批本身沒有不變的編號；零股等情況會換，見〈怎麼認得是同一筆〉 |
| `as_of_day` | 是哪一天的庫存 |
| `open_day`、`price` | 建立日、一股的價格（配股是 0）。永豐只給整批的付出成本，這裡是除出來的，見〈怎麼認得是同一筆〉 |
| `quantity`、`fee` | 剩下的股數與手續費 |

### `v_position_day`：一天、一檔、一種部位的庫存

| 欄位 | 意思 |
|---|---|
| `trading_day` | 哪一天收盤後的 |
| `avg_price` | 券商算的均價，照價格的位數四捨五入 |
| `last_price`、`unrealized` | 那次查詢時的價格與券商算的未實現損益 |
| `late` | `1` 是隔天早上才補的 |
| `lots_complete` | 這一檔的每一批查到了沒 |

### `v_covered_day`：哪幾天查過

那一天沒有庫存，和那一天沒查到，是兩回事，用這張分。

| 欄位 | 意思 |
|---|---|
| `what` | `positions` 庫存、`realized` 已實現 |
| `day` | 哪一天（已實現包含假日） |
| `state` | `ok` 查到了；`partial` 已實現只有盤中查過，之後可能還會多；`lots_missing` 庫存查到了、有幾檔的明細沒有或不採用；`suspicious` 查了，但可疑或看不懂、沒有採用。沒有那一列是沒查 |
| `late` | `1` 是隔天早上才補的，只有 `positions` 會有 |

### `v_check_item`：對不上、要確認的事

| 欄位 | 意思 |
|---|---|
| `item_id` | 編號。差的數字變了就是另一件事、另一個編號 |
| `what` | `quantity` 前一次的庫存加建立、減平倉，不等於這一次的；`realized`、`positions` 查到的沒有採用；`realized_lots`、`position_lots` 明細沒有或不對；`open_lots` 建立的一批不見了、又沒有平倉（`day` 是建立日，`ref_id` 是 `trade_id`）；`close_cost` 平倉的稅費倒推不出合理的數字，算出來的寫在 `actual` |
| `day` | 哪一天 |
| `expected`、`actual`、`unit` | 應該是多少、實際多少；`unit` 是 `share`（股）或 `amount`（幣別的最小單位，新台幣是元）。`realized`、`positions` 的是筆數，沒有 `unit` |
| `reason` | 猜的原因，見下面 |
| `ref_id` | 相關的 `realized_id`、`trade_id`，或原始層的哪一次查詢 |
| `handled`、`note` | 使用者標過處理了沒、寫的備註 |

`reason`：`stock_dividend` 多出來的是 0 元的批（配股）；`more`、`less` 多了、少了；`realized_missing` 那幾天的已實現沒查到；`fewer` 有一檔的筆數比之前少；`empty` 整個帳戶是空的；`too_early` 還沒收盤就查的庫存；`lot_changed` 批不見了，多半是換了價格、種類或建立日（減資、融資變現股、券商改了均價），那時 `v_trade` 會多一列；`missing` 還沒查到明細；`other_item` 明細是別檔的，或別種的（清單寫現股、明細寫融資）。平倉的清單寫融券、明細寫融資，可能只是券商的兩種寫法：連兩次都一樣、股數相同、只有當成融券倒推的稅費才合理，就照清單的種類採用，不列（庫存的明細照樣列）；`quantity` 明細的股數加起來不對；`paid_differs` 庫存各批的付出成本加起來，和均價乘股數對不上（`expected`、`actual` 是金額），那一檔的每一批不採用（除權息、減資之後券商只改了均價的，也會這樣；差的剛好是明細寫的除息金額就採用）；`open_day` 建立日比平倉日或庫存那天晚；`direction_unknown` 現股當沖可能是先賣後買；`negative`、`too_big`、`fee_missing`、`ex_dividend` 倒推出負的、大得不合理、明細沒寫費用、融資或融券有除權息（不知道損益有沒有含）；`unreadable_…` 回應裡的那個欄位看不懂。

### `v_holding_mark`：使用者標的長期持有或交易

這張和下面兩張（第 2 版加的）是使用者自己寫的，每個對象只列現在算數的那一次；拿掉的不列。

| 欄位 | 意思 |
|---|---|
| `mark` | `long` 長期持有、`trade` 交易。沒有列的就是沒標 |
| `updated_at` | 什麼時候寫的 |

### `v_dividend_received`：使用者改成實收的股利

| 欄位 | 意思 |
|---|---|
| `ex_day` | 哪一次：除息日 |
| `amount` | 實際收到多少，那一檔的幣別，單位是元（不是最小單位），可以有小數。`0` 是真的沒收到 |
| `updated_at` | 什麼時候寫的 |

### `v_fee_plan`：每個帳戶的手續費折扣

| 欄位 | 意思 |
|---|---|
| `from_day` | 從哪一天的成交起，到下一列的前一天為止 |
| `discount` | 打幾折：六折是 `0.6` |
| `min_fee` | 打折後一筆最少收多少，單位是元 |
| `basis` | 券商給的手續費：`list` 還沒打折、`net` 已經打過折、`auto` 由程式判斷 |
| `updated_at` | 什麼時候寫的 |

## 底下的表

給要改這個套件的人看。讀資料請用檢視表。

**寫法**：價格是整數，要除以 10 的 `instrument.price_decimals` 次方（跳動單位的位數與成交價真的出現過的位數，用多的那個，最多 8 位；重算時可能變多，所以讀檢視表才不會錯）；股數照 `quantity_decimals`；金額是幣別的最小單位，照 `currency.amount_decimals`（新台幣 0，也就是元）。

### 原始層：券商回什麼就存什麼，只增不改（觸發器擋掉更新、刪除與換掉）

| 表 | 一列是什麼 | 欄位 |
|---|---|---|
| `fetch` | 查一次 | `id`；`source` 來源；`query` 哪一種查詢；`account`；`account_type`（`securities`、`futures`、`foreign`）；`trading_day` 算哪一天收盤後的（庫存、餘額、交割款、保證金有）；`purpose`（`daily`、`late`、`backfill`、`manual`）；`day_from`、`day_to`、`unit` 查的條件；`parent_fetch`、`parent_seq` 明細屬於哪一次清單的第幾筆；`fetched_at`；`client_version`；`status`（`ok`、`failed`、`rejected` 換不乾淨帳號所以沒存）；`error`；`row_count`；`content_hash` 每一筆的 JSON 用換行接起來的 SHA-256；`same_as` 內容和哪一次相同（那就不重複存每一筆） |
| `raw_row` | 回應裡的一筆 | `fetch_id`；`seq` 第幾筆（從 0 算）；`json` 原樣，數字照券商寫的字，只有真的帳號、身分證字號、姓名換成代稱。讀進來再寫出去的 JSON：空白不留，同一筆裡重複的欄位只留最後一個，名稱是純數字的欄位排到最前面 |
| `symbol_fact` | 查到一個代號是什麼 | `id`、`source`、`symbol`、`venue`（空的是那天查不到：之後又查到的，用之後的；之後都沒有的，是那天起不在了）、`name`、`currency`、`price_decimals`、`quantity_decimals`、`multiplier`、`observed_day`、`observed_at` |

### 整理層：只從原始層算出來，可以整個刪掉重算

| 表 | 一列是什麼 | 檢視表沒有的欄位 |
|---|---|---|
| `currency` | 一種幣別 | `amount_decimals` |
| `account` | 一個帳戶 | `source`、`type`、`currency`（期貨與複委託還沒整理，是空的） |
| `instrument` | 一檔商品 | `price_decimals`、`quantity_decimals`、`multiplier` |
| `covered_day` | 一天、一種查詢 | `fetch_id` 用的是哪一次查詢 |
| `position_day`、`open_lot`、`realized`、`closed_lot`（第 2 版多一欄 `ex_dividend`）、`trade`、`check_item` | 和同名的檢視表一樣 | `open_lot` 的 `lot_id`：只給 `trade_part` 指，同一天同價的好幾批賣掉一批，後面的會往前遞補，不要拿來掛東西 |
| `trade_part` | 一次買賣是從哪幾筆算出來的 | `trade_id`、`part_no`；`what` 是 `realized`、`closed_lot` 或 `open_lot`，`ref_id`、`lot_no` 指到那一列（批已經不見的指不到）；`quantity` 加起來等於那次買賣的股數 |

**怎麼認得是同一筆**：平倉用帳戶、平倉日、代號、種類、價格、股數、損益，全部一樣的再加序號；一次建立用帳戶、代號、種類、建立日、價格。都不用書號、剩下的股數與查詢的編號，所以同一筆買進賣掉一部分、明細晚幾天才補齊、整個重算，編號都不變；券商改了那一批的價格，就是另一個編號（列進 `check_item`）。

**永豐還沒賣完的批，單價是除出來的，`trade_id` 可能會換**。永豐只給整批的付出成本、四捨五入到元；單價先用平倉明細、自己的均價對，都沒有才取位數最少、乘回去差不到 1 元的。所以：

- 零股，或分好幾個價位成交、均價除不盡的：第一次賣掉一部分、平倉明細給了真正的成交單價，單價會更準，編號跟著換。
- 付出成本含不含手續費官方沒寫清楚，看資料判斷；證據不夠（手續費很少、只有零股、看不出升降單位、多半分好幾個價位成交）時當成不含。買賣多了、判斷變了的話，那一種部位的單價與編號一起換；差的只有每股的手續費。
- 融資的付出成本可能只寫自備款：加上融資金額才等於均價×股數的檔數比較多，整種就都加；融資只有一檔時，剛好差融資金額與手續費也算。哪天判斷變了，整種的單價與編號一起換，對不上的變成不採用。
- 融券收進來的錢如果還扣了稅與借券費（官方沒寫），整張的多半不像成交價，整種不採用；只有零股的看不出來。
- 同一天、同一種、買了兩批價格很接近的零股（乘上股數差不到 1 元），分不出是哪一批：可能合成一批，或多列一件 `lot_changed`。
- 平倉的種類（`kind`、`direction`）通常照券商的清單；清單寫融券、明細寫融資，只有當成融資才算得出平常的稅費、每一批都寫著償還融資金額而且沒有償還保證金與擔保品、查兩次都一樣、平倉前的庫存也不是融券時，寫融資；融資買、融券賣的同日當沖（資券相抵，沒有償還融資與保證金），平倉前的庫存不是融券、明細的價格看得出是買進價時，也寫融資、先買後賣；價差太小看不出來的，同一個帳戶另外有兩檔或兩天看得出來、沒有相反的，跟著寫，這是推測。這種當沖可能其實是先融券賣出，券商的資料分不出來；`close_cost` 含融券手續費。平倉的編號照清單算，不受影響。
- 2027-01 以前把付出成本當成一股的價格，還沒賣的批的 `price` 與 `trade_id` 重算後換一次。算編號的方法沒改，格式不升版。

使用者自己寫的標記不靠 `trade_id`，只有 `open_lots` 那一種對不上的處理標記會跟著編號變成另一件。

`check_item` 的編號另外算進差的數字與原因。**改編號的算法等於改格式**：使用者的標記與別的軟體的筆記都指到這些編號。

### 使用者自己寫的：重算與重抓都不碰

| 表 | 一列是什麼 | 欄位 |
|---|---|---|
| `check_state` | 一件要確認的事處理了沒。改同一列，看 `updated_at` | `item_id`、`handled`、`note`、`updated_at` |
| `holding_mark` | 標一次一檔 | `id`、`instrument`、`mark`、`written_at` |
| `dividend_received` | 填一次實收 | `id`、`account`、`instrument`、`ex_day`、`amount`、`written_at` |
| `fee_plan` | 填一次折扣 | `id`、`account`、`from_day`、`discount`、`min_fee`、`basis`、`written_at` |

後三張（第 2 版加的）和原始層一樣**只增不改**，觸發器會擋：改一次、拿掉一次都是多一列，`mark`、`amount`、`discount` 是空的那一列就是「拿掉」。同一個對象看 `written_at` 最大的那一列，一樣大的看 `id` 大的；寫的時候一定比那個對象的上一列大，時鐘往回跑也一樣。金額存的是元，不是最小單位。

## 相容

- 檢視表只在最後面加欄位、加新的檢視表，不改意思、不刪。底下的表或檢視表有任何改變，`formatVersion` 就加一：比較舊的 iStock 打不開比較新的檔，不會動它。
- 比較舊的檔用比較新的 iStock 打開會自動升級，升級前先留一份在 `backups`。同一份檔不管在哪一台升級，結果一模一樣。
- 第 1 版 → 第 2 版：加 `holding_mark`、`dividend_received`、`fee_plan` 三張表與它們的檢視表，`closed_lot`、`v_closed_lot` 最後多一欄 `ex_dividend`（從原始層算得出來，升級後重算就補齊）。
- 合併兩份：原始層與使用者寫的三張表照 `id` 加沒有的，`check_state` 留比較晚改的，再重算整理層。同一個對象兩邊都改過，比較晚的算數，早的還在表裡；拿掉的不會跑回來。兩台的時鐘差很多、又都沒看過對方改的，會留時鐘快的那一台的。資料庫裡只有代稱：兩份各自開始存的，同一個代稱可能是不同的帳戶，沒有共同的 `fetch` 就要先問使用者，混在一起分不開。
