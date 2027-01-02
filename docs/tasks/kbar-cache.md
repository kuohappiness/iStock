# 永豐程式的 K 線暫存檔不再累積

狀態：已合併｜完成：`shioaji` 不再自己存 K 線小檔；2026-12-24 在基準機清掉舊的之後，`check-secrets` 從 54 分鐘變成約 3 分鐘，2026-12-25 查了台指期 7 天的 1 分 K，暫存資料夾沒有再出現（#331）｜等誰：—

來自：[全市場 1 分 K 的規格](minute-kbars.md)、使用者 2026-12-24 在升級 `shioaji` 1.8.1 的討論串選「要，另開一串做」。

一句話：`shioaji` 每查一檔一天的 K 線就自己存一個小檔、從不清掉；用它的開關關掉，舊的由使用者清一次，`check-secrets` 不再越跑越久。

## 1. 和不做比較

- **不做會壞在哪**：2026-12-24 在基準機上數，`shioaji` 的資料夾有 347,022 個檔（1,072 MB），幾乎都在工作資料夾的 `.shioaji-data/kbars/`；收全市場 1 分 K 之後每個交易日多 1.7～4.3 萬個。`check-secrets` 要一個一個讀，從 2026-12-12 的 15 分鐘變成 54 分鐘，中間不印東西，看起來像當掉。看盤不受影響。
- **做了哪裡明顯更好**：不再多檔，清掉舊的之後 `check-secrets` 約 3 分鐘（[結果](results/kbar-cache.md)），開始時就說上次花多久。
- **代價與怎麼解決**：重查同一段時不再從暫存拿，會真的送到永豐、用到流量。iStock 查到的 K 棒自己存在 `market.sqlite`，不靠那份暫存，會重查的只有補缺口與比對這類；每日流量與次數的上限照舊由排程器擋（[minute-kbars.md 3.1、3.2](minute-kbars.md#31-歷史-k-的次數-使用者-2026-12-08-選)）。

## 2. 查到的事實

讀 1.8.1 的 Linux 版程式（雜湊同 `pins.ts`）裡的文字，讀環境變數的那一段用反組譯看；沒有登入跑過。Windows 版沒看程式，開關有效是在基準機用 `check-source` 核對的。官方文件沒有寫這幾個變數。

| 環境變數 | 意思 |
|---|---|
| `SJ_DATASTORE_ENABLED` | 暫存開不開，預設開；去掉頭尾空白、不分大小寫，是 `false`、`off`、`0` 就關，其他的字都算開 |
| `SJ_DATASTORE_DIR` | 放哪裡，預設是工作資料夾底下的 `.shioaji-data` |
| `SJ_DATASTORE_KBARS_CHUNK_DAYS` | K 線一次向永豐要幾天，預設 30 |
| `SJ_DATASTORE_HIST_TTL_MS`、`SJ_DATASTORE_SNAPSHOT_TTL_MS` | 多久算過期；沒有看到會刪檔的文字，所以不用它來限制檔數 |

`GET /api/v1/datastore/status` 回暫存的設定與用量，最外層的 `enabled` 是布林值，關著時是 `false`；關著時 K 線查詢直接向永豐拿，不是回錯誤（獨立查核者反組譯看到的，2026-12-25 在基準機核對過）。

## 3. 做法

1. 啟動 `shioaji` 時給 `SJ_DATASTORE_ENABLED=false`（`adapters/sinopac/src/process.ts` 的 `buildEnv`）。
2. `check-source` 多一項「shioaji 自己的 K 線暫存關著」：讀上面那個狀態；開著、查不到、看不懂都不通過。
3. `check-secrets` 開始掃時先印一行「掃描中」，連同上次掃了幾個檔、花幾分鐘（伺服器在 `shioaji/check-secrets-last.json` 記檔數與秒數；沒有紀錄時寫「檔案多時要幾十分鐘」）。
4. 舊的檔不寫程式刪：只要清一次。第 2 點在基準機通過之後，由使用者用一行指令刪掉 `shioaji/work/.shioaji-data/kbars` 這一個資料夾；登入的暫存與商品資料在別的資料夾（`shioaji/home`），碰不到。

關不掉時（第 2 點不通過）才改做「定期清舊檔」，另外和使用者談。

## 4. 驗收

- **KC-1** 子程序的環境變數有 `SJ_DATASTORE_ENABLED=false`，沒有多別的（`process.test.ts` 6-4）。
- **KC-2** `check-source`：狀態說關著才通過；開著、沒有 `enabled`、不是布林值、HTTP 錯誤都不通過（`sinopac-server.test.ts`）。
- **KC-3** `istock-admin check-secrets` 在結果回來之前就印「掃描中」與上次花多久；沒有紀錄、紀錄壞掉、伺服器是舊版時照常掃（`admin.test.ts`、`sinopac-server.test.ts`）。
- **KC-4**（基準機）更新後 `check-source` 全過、`openapi` 的 `differences` 是 `[]`；收盤後全市場 1 分 K 照常收，`kbars` 資料夾沒有新的檔。
- **KC-5**（基準機）清掉之後 `check-secrets` 通過，花的時間記在結果。
