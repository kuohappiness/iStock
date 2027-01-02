# FinLab（台股盤後資料與 Python 套件）

- 目錄：[參考資料](../README.md)
- 來源：PyPI 的 [`finlab`](https://pypi.org/project/finlab/) 套件；官方文件已從 `finlab-docs.pages.dev` 搬到 <https://doc.finlab.tw/>
- 授權：套件附的是 GPL-3.0；程式碼不複製（[D-007](../../decisions/D-007.md)）
- 讀的版本與日期：`finlab` 2.3.17（PyPI 2026-11-30 發佈；Python 3.10～3.14，有 Windows 的 wheel），2026-12-03
- 可信度：解開 wheel 讀 Python 原始碼得來，沒有執行、沒有登入；〈資料〉裡的起始日、檔數與形狀，是看 FinLab 資料表（feather 檔）的形狀得來，資料不進 repo。雲端連不上 FinLab 的網站，官方文件與服務條款都沒讀到原文；下面標「待握手」的要在使用者的電腦上驗

用到它的工作：[FinLab 轉接器](../../tasks/finlab-adapter.md)。

## 登入

- 舊的做法是一串 API token（環境變數 `FINLAB_API_TOKEN`、`finlab.login(token)`）。套件裡寫它「2026/08/01 之後移除」，現在呼叫還在，但會出現棄用警告；伺服器那邊還收不收，待握手。
- 新的做法是瀏覽器登入：套件向 FinLab 要一個登入網址，使用者在瀏覽器登入後，套件拿到三樣東西：refresh token、session id、api key。之後每次要資料時，用 refresh token 向 Google 的 `securetoken.googleapis.com` 換一個短期的 id token。
- 這三樣東西預設存在使用者家目錄的 `.finlab` 資料夾，用「電腦的 machine-id 或電腦名稱」推出來的金鑰加密：知道電腦名稱的人就解得開，只算混淆，不算保護。
- 沒有瀏覽器的環境：官方的做法是在自己的電腦跑 `python -m finlab token --env`，把三樣東西印在畫面上，再設成環境變數 `FINLAB_REFRESH_TOKEN`、`FINLAB_SESSION_ID`、`FINLAB_API_KEY`。三個環境變數都有時，套件直接用、**不寫進硬碟**。
- 每個登入都是一個「session」，名稱預設是電腦名稱；同一個帳號的 session 有上限（登入失敗時會列出現有的 session，請使用者先在別台登出）。服務條款寫同一帳號同時最多 3 台裝置（只有搜尋摘錄，見 [backlog](../../backlog.md#行情來源與資料服務開工前要確認的事)）。同一台電腦上，使用者自己用 Python 登入的那一個和伺服器的會不會互相踢掉，待握手。

## 資料

- 用 `data.get('<表>:<欄>')` 拿一整張表：日頻的價格是「日期 × 股票代號」的寬表，浮點數，沒交易的是空值。
- 價格：`price:開盤價`、`price:最高價`、`price:最低價`、`price:收盤價`、`price:成交股數`、`price:成交金額`（原始價格，沒有還原）。從 2007-04-23 起，約 4,800 個交易日、2,807 個代號，包含 ETF（約 440 個，含主動式 ETF 的 `00400A` 這類代號），上市與上櫃在同一張表、欄位名稱只有代號、沒寫市場。價格全部都是兩位小數以內。一張表在記憶體裡約 108 MB（4,800 × 2,800 × 8 位元組），下載的壓縮檔約 31 MB。
- 還原價：`etl:adj_open`、`etl:adj_high`、`etl:adj_low`、`etl:adj_close`。我們不存（[核心格式草案 2.10](../../plans/core-formats.md#210-除權息與其他價格調整-corporateaction)），只拿來核對自己算的還原價。
- 除權息：`dividend_tse` 與 `dividend_otc` 有「除權息前收盤價」「除權息參考價」「權值」「息值」等欄，正好對上 `corporateAction` 的 `prevClose`、`referencePrice`。
- 減資：`capital_reduction_tse` 有「恢復買賣日期」「停止買賣前收盤價格」「恢復買賣參考價」「減資原因」；`capital_reduction_otc` 對應的是「最後交易之收盤價格」「減資恢復買賣開始日參考價格」。
- 事件表也是寬表：一列一個日期、一欄一檔，欄位名稱是「代號 名稱」（例如 `1234 某公司`，中間一個空白）；沒有事件的格子是空值。`dividend_tse` 從 2003-05-06 起，`capital_reduction_tse` 從 2011-01-25 起。
- 變更面額：套件裡沒看到對應的表（找不到就靠伺服器每天換日從參考價看出來，以前的用還原價核對找出缺的）。

## 額度與快取

- 每天的下載額度：免費 500 MB、VIP 5,000 MB，台北時間每天早上 8 點重置（套件裡的錯誤訊息寫的）。第一次補齊要的六張價格表、還原收盤價與事件表，壓縮檔加起來估計約 250 MB。
- 下載的資料預設存在家目錄的 `finlab_db` 資料夾（feather 檔），之後只補新的部分；另有目錄、交易日曆等小快取放在暫存資料夾。都可以用設定改到別的資料夾，或改成只放記憶體。
- 套件會用 `print` 與進度條往標準輸出印東西（登入成功、試用提醒、下載進度），也會用 logging 印警告。

## 依賴

`requests`、`numpy`、`pandas`、`pyarrow`、`scipy`、`cryptography`、`lz4`、`tqdm`、`jinja2`、`ipython`、`croniter`、`finlab-online` 等，都是必裝；裝起來的大小待握手量（估計連 Python 約 300～500 MB）。
