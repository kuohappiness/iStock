# 開發現況

開工只讀〈現在在哪裡〉。每類文件怎麼用見 [workflow.md](workflow.md)。

## 現在在哪裡

| 工作 | 狀態 | 下一步 | 等誰 | 入口 |
|---|---|---|---|---|
| 產品願景與架構藍圖 | 規劃中 | 寫第一版功能規格與模組介面草案 | AI | [plans/product-vision.md](plans/product-vision.md) |
| 資訊外流防範措施 | B1、B2 已合併；「缺清單就擋」還沒打開（使用者 2026-11-29 同意 B2 先合併，開關另開一個 PR），現在缺清單只提醒 | 使用者建好私人字詞清單（電腦的 `.local/private-words.txt`、雲端環境的 `LEAK_SCAN_WORDS`）後，在讀得到清單的新 session 打開「缺清單就擋」並加測試：一個小 PR，獨立查核者看過、使用者同意後合併 | 使用者 | [D-002](decisions/D-002.md) |

## 等觸發點

| 工作 | 觸發點 | 入口 |
|---|---|---|

## 已完成

最新的在最上面，不設列數上限、不搬去封存。

| 日期 | 工作 |
|---|---|
| 2026-11-29 | 資訊外流防範措施 B1、B2：Claude 的 hook 擋繞過檢查與直接寫上 GitHub 的路，提交與推送前的外流偵測、私人字詞清單（[PR #5](https://github.com/kuohappiness/iStock/pull/5)、[PR #6](https://github.com/kuohappiness/iStock/pull/6)，各經三次獨立查核） |
| 2026-11-29 | 第一次設定：八題答完、雲端環境、`main` 的保護規則、自動合併都設好並核對通過（[D-001〈核對結果〉](decisions/D-001.md#核對結果)） |
