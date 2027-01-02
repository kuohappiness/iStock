# 裝置探針（骨架第 2 段）

來自：[骨架的規格](../../../docs/tasks/skeleton.md)

在網頁 App 開始寫之前，先在 iPhone、iPad 實機上驗最可能推翻 [D-004](../../../docs/decisions/D-004.md) 第 3 點（網頁 App）的事：鎖螢幕收不收得到推播、主畫面 App 和 Safari 的 cookie 分不分開、dockview 的觸控拖拉、畫面與輸入的時間、經 `tailscale serve` 的 WebSocket 與取消大下載。規格見[骨架的規格〈第 2 段〉](../../../docs/tasks/skeleton.md#第-2-段裝置探針)。

探針不碰行情、帳密與使用者的資料；推播的金鑰啟動時產生、只放記憶體，關掉就沒了。

## 檔案

| 檔 | 做什麼 |
|---|---|
| `server.mjs` | 探針伺服器：只聽 `127.0.0.1`，提供頁面、推播、cookie、結果的 API、WebSocket 回音、大下載 |
| `webpush.mjs` | 網頁推播的 VAPID 簽名與內容加密（RFC 8291、8292），只用 `node:crypto` |
| `websocket.mjs` | 最小的 WebSocket 伺服器端，只做回音 |
| `prepare.mjs` | 實機那一次的準備：裝固定版本的 Node、pnpm 與套件，只印成功或失敗（兩支工具的輸出帶本機路徑） |
| `serve.mjs` | 代跑 `tailscale serve`，接上或拿掉 8443 埠的轉送；不轉印 tailscale 的輸出（成功時它會印出完整的私人網址） |
| `serve-shape.mjs` | 印 `tailscale serve status --json` 的欄位結構（只有名稱與型別） |
| `page/` | 探針頁、service worker、樣式 |

dockview-core 從 `apps/web` 裝好的套件讀，和產品同一個版本。npm 上的 8.9.1 沒有附 CSS 檔，CSS 只在 UMD 版裡用程式插進頁面；探針從 UMD 版抽出那段文字另外提供（頁面的 CSP 不准程式插 `<style>`）。第 5 段的網頁 App 要用同一個做法或改用新版附的 CSS 檔。

## 實機那一次（約 30 分鐘，照順序做）

前提：Tailscale 照 [installer/README.md](../../../installer/README.md) 第 1～8 步設好；這台電腦有這個 repo。每一步寫了誰做、做完會看到什麼。探針的 log 只印標頭的名稱、`Host` 的分類（本機、Tailscale 的網址、其他）與埠、`Sec-Fetch-Site` 的值、cookie 是幾點幾分設的、推播服務回的狀態碼、裝置送回來的列舉值與數字；不印主機名稱、登入的信箱、推播的網址與金鑰，AI 讀得到也沒關係。

探針用 8443，產品之後用 443：埠不同就是不同的來源，探針的 service worker 與推播訂閱不會混進產品。cookie 不分埠（[規格〈平台事實〉](../../../docs/tasks/skeleton.md#11-平台事實)），所以探針的 cookie 只留一小時，收尾時再清掉。

### 準備（AI 在使用者的電腦上做，約 5 分鐘）

前提：這台電腦裝有 Node 18 以上（repo 的檢查也要它），指令從 repo 的根目錄執行。每一步都是單獨一個指令、不靠前一步設的環境變數：AI 的每一次指令都是新的 shell。PowerShell、Git Bash 寫法都一樣。

1. 裝固定版本的 Node、pnpm 與套件：`node tools/probes/device/prepare.mjs`。兩支工具的輸出帶這台電腦的資料夾路徑（裡面有使用者名稱），這支會丟掉，只印每一步成功或失敗。**做完會看到**：`pnpm install：完成`。失敗時它會印 pnpm 的錯誤代碼（`ERR_PNPM_` 開頭）；還看不出原因，請使用者另開一個 PowerShell 或命令提示字元的視窗（不是 Claude Code 的輸入框，也不要用 `!`）跑 `node tools/probes/device/prepare.mjs --show`，只把錯誤代碼或自己的描述打給 AI，不貼輸出。AI 不跑 `--show`（輸出不是接著終端機時它也不做）。
2. 開探針：`node tools/probes/device/server.mjs`（用系統的 Node 就可以；它會一直跑，AI 用背景執行，或請使用者開一個視窗跑）。**做完會看到**：`[探針] 在 127.0.0.1:8787 等著（dockview-core 8.9.1）`。
3. 接上 Tailscale：`node tools/probes/device/serve.mjs on`。不要直接打 `tailscale serve …`：成功時它會印出這台電腦的完整私人網址。**做完會看到**：`接上 8443 埠的轉送：成功`（它會讀回 Tailscale 的設定確認轉送真的在）。逾時或「設定裡沒有這條轉送」，多半是私人網路還沒開 HTTPS（安裝說明第 3 步）；「找不到 tailscale 指令」而 Tailscale 確定裝了的話，重開一個終端機再試（剛裝好時 PATH 還沒更新）。先看系統匣的 Tailscale 圖示是不是已連線。其他失敗請使用者另開一個 PowerShell 或命令提示字元的視窗（不是 Claude Code 的輸入框，也不要用 `!`）跑 `tailscale serve --bg --https=8443 http://127.0.0.1:8787` 看原因，只用自己的話描述（例如「說還沒開 HTTPS」），不貼輸出：輸出、甚至成功時的那一行都帶私人網址。AI 不跑這個指令。
4. 記下 Tailscale 設定的結構：`node tools/probes/device/serve-shape.mjs`。**做完會看到**：只有欄位名稱與型別的 JSON，網址換成 `<主機:埠>`；貼進骨架的結果檔（`docs/tasks/results/skeleton.md`）第 2 段。

### iPhone（使用者做，約 15 分鐘）

**有狀況時用打字描述，不要截圖**：Safari 的網址列、Safari 開不起來的錯誤畫面、Tailscale App 的畫面都有私人網址（電腦名稱與私人網路的網域），截了就會進到對話紀錄。主畫面 App 裡的畫面沒有網址列，可以截。頁面開不起來時，回報「轉圈多久、畫面上寫什麼字」就夠了。

1. Safari 開 `https://<這台電腦的完整網址>:8443`。完整網址是「名稱.私人網路的網域」，在 Tailscale App 裡點伺服器那台電腦看得到（只寫名稱沒有 HTTPS 憑證）；不要貼給 AI。第一次開要等 Tailscale 申請憑證，幾秒到一分鐘，轉圈不是失敗。**做完會看到**：頁面最上面寫「iPhone、iOS …、現在是瀏覽器（Safari）」。探針的 log 出現「Host：Tailscale 的網址（*.ts.net）、埠 8443」。
2. cookie 順序一（先在 Safari 設，再加到主畫面；iOS 17.2 起加到主畫面時會把 Safari 的 cookie 複製一份）：按「在這邊設 cookie」→ 分享 →「加入主畫面」→ 從主畫面的圖示打開 → 頁面最上面如果出現「這台的 iOS 主版本」的選單，選一下（設定 → 一般 → 關於本機；選了會記住），沒出現就是頁面自己讀到了版本（iOS 27 的主畫面 App 讀得到），不用選 → 按「看兩邊」。**做完會看到**：最上面寫「iOS 26（你選的）」或「iOS 27（瀏覽器自稱）」這類字；頁面列出兩邊各看得到什麼；log 有「cookie：從 主畫面 App 看…」。
3. 推播（2-4），在主畫面 App 裡：按「約 10 秒後送一則測試通知」→ 允許通知 → 馬上鎖住螢幕，等通知。**做完會看到**：鎖住的螢幕跳出「iStock 探針／測試通知」；log 有「推播：推播服務回 201」。沒跳出來：解鎖看 Tailscale 是不是連著，再按一次（探針的通知留 5 分鐘）；兩次都沒有才算沒收到。
4. cookie 順序二（先加到主畫面，再各自設），在主畫面 App：按「清掉這邊的」→「在這邊設 cookie」→ 回 Safari 按「看兩邊」→ Safari 也按「在這邊設 cookie」→ 回主畫面 App 按「看兩邊」。log 會記下每次從哪一邊看到哪個 cookie，不必另外抄。
5. 第一輪量測（一般模式），在主畫面 App：第 4 段「量閒著的畫面間隔」（5 秒別碰）→「按我」點 20 次 → 勾「模擬卡住」，快速點 5 次 → 取消勾。第 5 段兩個按鈕各按一次。第 6 段「把這頁量到的數字送回探針」。**做完會看到**：頁面寫「送到了，謝謝。」（如果多一句「iOS 的版本還沒選」，選好再送一次）；log 有「結果：」與幾行數字，第一行有 iOS 的版本。每次只送上次送出之後量的段落，log 裡沒列的就是這次沒重量。
6. 第二輪量測（低耗電）：打開低耗電模式（設定 → 電池），回到主畫面 App，勾「現在開著低耗電模式」（樣本與第 5 段的數字會清掉）→ 量閒著的畫面 → 點 20 次 → 送回。量完關掉低耗電模式。**做完會看到**：log 第二份結果的第一行寫「低耗電模式：開」與 iOS 的版本（重新載入過也會記得；不明的話在最上面再選一次、再送）。

### iPad（使用者做，約 8 分鐘）

1. 照 iPhone 的第 1～3 步做一次（推播要等 iPhone 那則送完；同一時間只能排一則，太快按會看到「上一則還在等」）。
2. 面板拖拉（2-5），在主畫面 App：按住一個分頁約 0.3 秒就開始拖（停住超過半秒不動會變成長按，要放開重來），拖到別的面板中間合併、拖到邊上分割，再拉分隔線改大小。**做完會看到**：頁面寫「記到 N 次拖拉」。順不順請直接回覆。
3. 照 iPhone 的第 5 步做一輪一般模式的量測。

### 收尾

1. 使用者：iPhone、iPad 的主畫面 App 與 Safari 各按一次「清掉這邊的」；長按主畫面的探針圖示 → 刪除。
2. AI：探針的視窗按 Ctrl+C；跑 `node tools/probes/device/serve.mjs off`。**做完會看到**：`拿掉 8443 埠的轉送：成功`。
3. 使用者回覆兩件只有人看得出來的事：鎖螢幕有沒有跳出通知（2-4）、iPad 拖拉順不順（2-5）。

## 雲端測得了的

`node --test tests/device-probe.test.mjs`：推播的加密對 RFC 8291 的例子、VAPID 的簽名、伺服器只聽本機、Funnel 進來的擋下、log 不帶標頭的值、cookie 的屬性、推播只送允許清單、結果只收數字（一段不對只丟那段）、大下載取消與下游不收時停下、WebSocket 回音、`serve.mjs` 不轉印 tailscale 的輸出。Safari 的行為雲端測不了（雲端只有 Chromium），要在裝置上看。
