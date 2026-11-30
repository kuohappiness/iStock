# 裝置探針（骨架第 2 段）

在網頁 App 開始寫之前，先在 iPhone、iPad 實機上驗最可能推翻 [D-004](../../../docs/decisions/D-004.md) 第 3 點（網頁 App）的事：鎖螢幕收不收得到推播、主畫面 App 和 Safari 的 cookie 分不分開、dockview 的觸控拖拉、畫面與輸入的時間、經 `tailscale serve` 的 WebSocket 與取消大下載。規格見[骨架的規格〈第 2 段〉](../../../docs/tasks/skeleton.md#第-2-段裝置探針)。

探針不碰行情、帳密與使用者的資料；推播的金鑰啟動時產生、只放記憶體，關掉就沒了。

## 檔案

| 檔 | 做什麼 |
|---|---|
| `server.mjs` | 探針伺服器：只聽 `127.0.0.1`，提供頁面、推播、cookie、結果的 API、WebSocket 回音、大下載 |
| `webpush.mjs` | 網頁推播的 VAPID 簽名與內容加密（RFC 8291、8292），只用 `node:crypto` |
| `websocket.mjs` | 最小的 WebSocket 伺服器端，只做回音 |
| `serve.mjs` | 代跑 `tailscale serve`，接上或拿掉 8443 埠的轉送；不轉印 tailscale 的輸出（成功時它會印出完整的私人網址） |
| `serve-shape.mjs` | 印 `tailscale serve status --json` 的欄位結構（只有名稱與型別） |
| `page/` | 探針頁、service worker、樣式 |

dockview-core 從 `apps/web` 裝好的套件讀，和產品同一個版本。npm 上的 8.9.1 沒有附 CSS 檔，CSS 只在 UMD 版裡用程式插進頁面；探針從 UMD 版抽出那段文字另外提供（頁面的 CSP 不准程式插 `<style>`）。第 5 段的網頁 App 要用同一個做法或改用新版附的 CSS 檔。

## 在使用者的電腦上跑

前提：Tailscale 照 [installer/README.md](../../../installer/README.md) 設好；repo 在這台電腦上，Node 22 以上，跑過 `pnpm install --frozen-lockfile`。

1. 開探針：`node tools/probes/device/server.mjs`（預設埠 8787，`--port` 可以換）。
2. 接上 Tailscale：另開一個視窗跑 `node tools/probes/device/serve.mjs on`（探針換了埠就加 `--port N`）。不要直接打 `tailscale serve …`：成功時它會印出這台電腦的完整私人網址，AI 會看到。探針用 8443，產品之後用 443：埠不同就是不同的來源，探針的 service worker 與推播訂閱不會混進產品。cookie 不分埠，所以探針的 cookie 只留一小時，收尾時兩邊各按一次「清掉這邊的」。
3. 記下 Tailscale 設定的結構：`node tools/probes/device/serve-shape.mjs`（只印欄位名稱與型別，鍵裡的網址換成 `<主機:埠>`）。
4. iPhone、iPad 用 Safari 開 `https://<伺服器的完整網址>:8443`：完整網址是「名稱.私人網路的網域」，在 Tailscale App 點那台電腦就看得到（只寫名稱沒有 HTTPS 憑證）。照頁面的順序做，最後按「把這頁量到的數字送回探針」。
5. 做完：Ctrl+C 停掉探針，`node tools/probes/device/serve.mjs off` 拿掉轉送。

探針印出來的只有：標頭的名稱、`Host` 的分類（本機、Tailscale 的網址、其他）與埠、`Sec-Fetch-Site` 的值、cookie 是幾點幾分設的、推播服務回的狀態碼、裝置送回來的列舉值與數字。不印主機名稱、登入的信箱、推播的網址與金鑰。

## cookie 的兩種順序（2-2）

iOS 17.2 起加到主畫面時會把 Safari 的 cookie 複製一份（[規格〈平台事實〉](../../../docs/tasks/skeleton.md#11-平台事實)），所以兩種順序都試：

1. **先在 Safari 設，再加到主畫面**：Safari 開探針頁 → 按「在這邊設 cookie」→ 分享 →「加入主畫面」→ 從主畫面打開 → 按「看兩邊」。
2. **先加到主畫面，再各自設**：在主畫面 App 按「清掉這邊的」再「在這邊設 cookie」→ 回 Safari 按「看兩邊」→ Safari 也按「在這邊設 cookie」→ 回主畫面 App 按「看兩邊」。

探針的 log 會記下每次從哪一邊看到了哪個 cookie（幾點幾分設的第幾個），不必另外抄。

## 雲端測得了的

`node --test tests/device-probe.test.mjs`：推播的加密對 RFC 8291 的例子、VAPID 的簽名、伺服器只聽本機、Funnel 進來的擋下、log 不帶標頭的值、cookie 的屬性、推播只送允許清單、結果只收數字、大下載取消與下游不收時停下、WebSocket 回音。Safari 的行為雲端測不了（雲端只有 Chromium），要在裝置上看。
