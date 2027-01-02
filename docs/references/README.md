# 參考資料

外部來源的事實、評估與連結，每個來源一個資料夾（[D-007](../decisions/D-007.md)）。我們自己的設計放 `docs/plans/`，這裡只放「別人那邊是怎樣」。每類文件怎麼用見 [workflow.md](../workflow.md)。

## 放什麼、不放什麼

- 放：我們自己寫的摘要、查到的事實、量到的數字、評估與比較，加上來源的連結。
- 不放：別人的檔案、整段原文、程式碼、圖片與截圖；真實的行情資料；任何個人資訊（[D-002](../decisions/D-002.md)）。
- 原始檔（PDF、下載的套件、網頁存檔）放 repo 外面，這裡只寫在哪裡拿得到。
- 開源專案的程式碼一律不複製，只借做法與事實、用自己的話寫成規格再照規格寫（D-007 第 3 點）。

## 每個資料夾

- 資料夾名稱用來源的英文短名，例如 `shioaji-pro-app/`。只有一份檔也開資料夾，之後同一個來源的新文件放一起。
- 資料夾裡的 `README.md` 開頭寫：

```markdown
# <來源名稱>

- 目錄：[參考資料](../README.md)
- 來源：<連結>
- 授權：<授權名稱與連結>
- 讀的版本與日期：<版本或 commit>，YYYY-MM-DD
- 可信度：官方文件｜我們實測｜二手（別人的程式註解、文章）

| 檔 | 內容 |
|---|---|
```

- 來源改版、重讀之後，更新讀的版本與日期；舊的結論不對了就改，不留兩份。
- 別的文件要用這裡的事實時連過來，不抄一份（[AGENTS.md〈文件分工〉](../../AGENTS.md#文件分工)）。

## 目錄

| 資料夾 | 來源 | 內容 |
|---|---|---|
| [shioaji-pro-app/](shioaji-pro-app/README.md) | 永豐的開源交易終端 Shioaji Pro | 和 iStock 的逐點比較、可借的做法與事實 |
| [finlab/](finlab/README.md) | FinLab 的 Python 套件 | 登入方式、資料表、額度與快取，給 FinLab 轉接器用 |
| [twse-tpex/](twse-tpex/README.md) | 證交所、櫃買中心的網站 | 日 K 與事件表的網址、欄位、起始日與限制，給公開資料轉接器用 |
| [taifex/](taifex/README.md) | 臺灣期貨交易所的問答、公告與契約規格 | 夜盤算哪一天、休市日與颱風時夜盤開不開、結算日，給期貨市場模組用 |
| [us-exchanges/](us-exchanges/README.md) | NYSE 與 Nasdaq 的公告、行事曆 | 四個交易時段、夜盤算哪一天、2026～2027 年的休市日與提早收盤、升降單位，給美股市場模組用 |
| [lightweight-charts-drawing/](lightweight-charts-drawing/README.md) | Lightweight Charts v5 的開源畫線套件 | 它的做法、值得借的地方與要避開的坑，給畫線模組的設計對照 |
