# 專案總覽（project-dashboard）

來自：[專案總覽網頁的規格](../../docs/tasks/project-dashboard.md)

從一份 Markdown 的功能地圖產生一頁靜態網頁：全部的功能與狀態、里程碑與進度。為什麼這樣做見 [D-006](../../docs/decisions/D-006.md)，iStock 的規格見 [docs/tasks/project-dashboard.md](../../docs/tasks/project-dashboard.md)。

這個資料夾和 iStock 無關，可以整個搬到別的專案用。

## 用法

在 repo 裡執行（路徑從 repo 的根目錄算）：

```sh
node tools/project-dashboard/build.mjs --check          # 只檢查功能地圖的格式，有問題 exit 1
node tools/project-dashboard/build.mjs                  # 產生 dist/project-dashboard/index.html
node tools/project-dashboard/build.mjs --source docs/feature-map.md --out _site --repo-url https://github.com/<owner>/<repo>/blob/main
```

- `--repo-url`：說明欄裡的相對連結接到這個網址後面。沒給時用 GitHub Actions 的環境變數；都沒有就只顯示連結文字。不讀 `git remote`：本機的 remote 網址可能帶著帳號或代理的位址。
- `--icon`：分頁的小圖示，給 repo 裡的一個 `.svg`；複製成網頁旁邊的 `favicon.svg`，CSP 的 `img-src` 從 `'none'` 放寬成 `'self'`（只准同一個網站的圖）。沒給就沒有圖示。
- 只用 Node 內建的模組，Node 20 以上直接跑，不用安裝套件。
- 旁邊有 `tools/status-board.mjs`（模板的狀態板）時，網頁多一節「正在做的工作」。
- 加 `--live` 且旁邊有 `tools/in-flight.mjs`、`tools/tech-debt.mjs` 時，網頁多一節「進行中的 PR 與待辦」：開著的 PR（只列 repo 擁有者開的編號、標題、分支，不放說明）、到期的技術債、下一個決定編號。資料和 AI 開工時的開場摘要用同一組收集函式（`collectPulls`）；要連 GitHub（`gh` 與 `git fetch`），查不到時網頁照樣產生、那一節寫「這次沒查到」。iStock 的 Pages 每次合併與台北白天到半夜每 30 分鐘都用它重建。
- 旁邊有 `tools/module-map.mjs` 時，網頁多一節「模組地圖」：那支要匯出 `collectModuleMap(root)`，回傳 `{ layers, problems }`（格式見 `build.mjs` 的 `renderModuleMap`）；`problems` 不是空的就當格式問題，`--check` 也失敗。iStock 的那支讀自己的模組說明書，別的專案不用帶，要的話照同樣的格式自己寫。
- 網頁上已完成的功能收進「已完成 N 項」、說明超過 120 字的只露開頭，點了才展開；都用 `details`，不靠 JavaScript 也點得開。

## 功能地圖的格式

```markdown
# 專案名稱

（表外的文字不讀）

## 里程碑

| 編號 | 里程碑 | 完成的樣子 | 狀態 | 入口 |
|---|---|---|---|---|
| M1 | 第一個里程碑 | 一句做到了就能判斷的話 | 進行中 | [規格](tasks/m1.md) |

## 群組的名稱

表前的第一段文字是群組的說明。

| 功能 | 狀態 | 里程碑 | 進度 | 說明 |
|---|---|---|---|---|
| 某個功能 | 進行中 | M1 | 3/9 | 可以有 [連結](plans/x.md)、`程式碼`、**粗體** |
```

- 〈里程碑〉以外的每個二級標題是一個群組，一個群組一張表；三級以下的標題不讀。
- 功能的狀態：已完成、進行中、未開始、構想、擱置。里程碑的狀態：已完成、進行中、未開始。
- 里程碑欄填〈里程碑〉表裡的編號，還沒排的寫「—」；構想與擱置的不排。
- 進度欄寫「完成的步數/全部的步數」或「—」；已完成要是 n/n，未開始要是 0/n。
- 儲存格裡的直線寫成 `\|`。
- 會報錯的還有：一級標題不是第一個標題、表格不在任何二級標題底下、一節有兩張表、群組沒有表或表裡沒有列、里程碑欄空白、里程碑標了已完成但裡面還有沒做完的、標了未開始但裡面已經有開工的。

## 進度怎麼算

已完成算 1，進行中算「完成的步數 / 全部的步數」（沒寫步數算 0），未開始算 0；構想與擱置不算。里程碑、群組與整個專案的百分比都是平均後無條件捨去。百分比不手填。

## 網頁的安全

- 只有一個 HTML 檔，不載入任何外部的檔；CSP 只准這頁自己的 style 與 script（用雜湊），不准行內的 style 屬性。
- 功能地圖的文字一律跳脫；連結只認 http、https 與 repo 裡的相對路徑。
- `noindex`：不讓搜尋引擎收錄。網頁是公開的，所以功能地圖裡只能寫公開 repo 本來就能放的內容。

## 搬到別的專案

1. 複製這個資料夾到 `tools/project-dashboard/`，寫一份 `docs/feature-map.md`。
2. 複製 iStock 的 `.github/workflows/pages.yml`；Node 的安裝那一步換成那個專案自己的做法（iStock 用 `tools/toolchain.mjs` 核對雜湊）。
3. repo 的 Settings → Pages → Source 選「GitHub Actions」。合併到預設分支後，Actions 的 Pages 跑完會給網頁的網址。
4. CI 加一步 `node tools/project-dashboard/build.mjs --out "$RUNNER_TEMP/project-dashboard"`，分支上就真的產生一次（含格式檢查），壞了不等合併後才知道。
5. 測試在 iStock 的 `tests/project-dashboard.test.mjs`，一起複製。「repo 的功能地圖格式正確」與「Pages 的 workflow」兩個測試讀的是 iStock 的檔，改成那個專案的；「正在做的工作」的測試要旁邊有 `tools/status-board.mjs`，沒有就拿掉；`tests/module-map.test.mjs` 是 iStock 的，不用複製。

第二個專案真的要用時，再考慮拆成自己的 repo。
