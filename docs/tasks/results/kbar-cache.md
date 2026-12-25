# 永豐程式的 K 線暫存檔不再累積：結果

規格在 [kbar-cache.md](../kbar-cache.md)；這份只放做完之後的結果、量測與審查紀錄（[workflow.md〈每類文件〉](../../workflow.md#每類文件)）。

## 結果

### 基準機（2026-12-24、12-25）

| 項目 | 之前 | 清掉舊的之後 |
|---|---|---|
| `check-secrets` 掃的檔 | 349,826 個 | 3,059 個 |
| `check-secrets` 花的時間 | 3,213.5 秒（約 54 分鐘） | 190.2 秒（約 3 分鐘） |
| `check-secrets` 的結果 | 通過，0 處 | 通過，0 處 |

- 更新後 `check-source` 24 項全過，包含「shioaji 自己的 K 線暫存關著」：開關在 Windows 版也有效。`openapi` 的 `differences` 是 `[]`。
- 刪掉 `kbars` 資料夾之後，2026-12-25 用 `futures-probe` 向永豐查台指期最近 7 天的 1 分 K，拿到 5,936 根；查完 `kbars` 資料夾沒有再出現。關著時查詢直接向永豐拿，不會失敗。
- **還沒看到的**：暫存關著時跑完一整輪收盤後的全市場 1 分 K。12-24 那一輪的時間和更新的時間太近，分不出是更新前還是更新後收的；12-25 休市沒有新的一輪。記在[技術債](../../backlog.md#技術債)。

### 對照：永豐程式的 K 線暫存檔不再累積

| 規格寫的 | 結果 |
|---|---|
| **不做會壞在哪**：2026-12-24 在基準機上數，shioaji 的資料夾有 347,022… | 關掉了，舊的也清了；數字在〈基準機〉 |
| **做了哪裡明顯更好**：不再多檔，清掉舊的之後 check-secrets 約 3 分鐘（結果），… | 做到：349,826 個檔、54 分鐘變成 3,059 個檔、約 3 分鐘 |
| **代價與怎麼解決**：重查同一段時不再從暫存拿，會真的送到永豐、用到流量。iStock 查到的 K… | 上限沒改，照舊由排程器擋；關掉之後一天多用多少流量沒有另外量 |
| SJ_DATASTORE_ENABLED | 給 `false`；基準機的 `check-source` 說關著 |
| SJ_DATASTORE_DIR | 沒改，用預設 |
| SJ_DATASTORE_KBARS_CHUNK_DAYS | 沒改，用預設 |
| SJ_DATASTORE_HIST_TTL_MS、SJ_DATASTORE_SNAPSHOT_TTL… | 沒改；不用它來限制檔數 |
| 啟動 shioaji 時給 SJ_DATASTORE_ENABLED=false（adapters/… | 做了（#331）；KC-1 |
| check-source 多一項「shioaji 自己的 K 線暫存關著」：讀上面那個狀態；開著、查… | 做了（#331）；KC-2，基準機通過 |
| check-secrets 開始掃時先印一行「掃描中」，連同上次掃了幾個檔、花幾分鐘（伺服器在 sh… | 做了（#331）；KC-3 |
| 舊的檔不寫程式刪：只要清一次。第 2 點在基準機通過之後，由使用者用一行指令刪掉 shioaji/w… | 做了：使用者 2026-12-24 用一行指令刪掉那一個資料夾 |
| **KC-1** 子程序的環境變數有 SJ_DATASTORE_ENABLED=false，沒有多別… | 通過；`process.test.ts` 6-4 |
| **KC-2** check-source：狀態說關著才通過；開著、沒有 enabled、不是布林值… | 通過；`sinopac-server.test.ts` |
| **KC-3** istock-admin check-secrets 在結果回來之前就印「掃描中」… | 通過；`admin.test.ts`、`sinopac-server.test.ts` |
| **KC-4**（基準機）更新後 check-source 全過、openapi 的 differe… | 大部分通過：`check-source` 全過、`differences` 是 `[]`、查了 K 線沒有新的檔。暫存關著時跑完一整輪收盤後的收集還沒看到，記在[技術債](../../backlog.md#技術債) |
| **KC-5**（基準機）清掉之後 check-secrets 通過，花的時間記在結果。 | 通過：0 處，190.2 秒 |

### 故意改壞

改壞 16 處，15 處有測試擋住；剩 1 處（上次的紀錄是無限大這類不是數字的值）補了測試後擋得住。

### 審查

第 1 輪（2026-12-24，沒參與的 Claude Opus，high；和寫的同一家）：沒有 P0、P1，也沒有建議要改的。它另外改壞 7 處，6 處擋得住；剩 1 處是 `expected.ts` 裡 `enabled` 的型別那一行，沒有補測試：`check-source` 自己會再檢查 `enabled` 是不是布林值（KC-2）。審完之後只改了規格的一句話，沒有再送審。
