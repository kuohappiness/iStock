# 安裝說明（第一版：Tailscale）

來自：[藍圖](../docs/plans/product-vision.md)

狀態：骨架第 2 段寫的第一版是 Tailscale 的部分，第 7 段加上第 10 步（啟動伺服器與配對）；實際照做過、改正之後才算數（第 2 段的實機關卡）。正式的安裝檔與安裝精靈在開放給別人之前做（[backlog〈待處理〉](../docs/backlog.md#待處理)）。

iStock 的伺服器裝在自己的 Windows 電腦上，iPhone、iPad 經 Tailscale（一種只有自己的裝置進得來的私人網路）連回去。伺服器只聽這台電腦自己（`127.0.0.1`），由 Tailscale 的 `serve` 功能替它加上 HTTPS、只轉給私人網路裡的裝置；不對家裡的網路開任何埠，也不開到網際網路上（[D-004](../docs/decisions/D-004.md) 第 7 點）。

每個人用自己的 Tailscale 帳號、裝在自己的電腦上（[D-003](../docs/decisions/D-003.md)）。免費方案限非商業使用。

Tailscale 管理頁面上的字可能和這份不完全一樣（Tailscale 常改版），照意思找；找不到時把畫面上看到的字回報，這份跟著改。

**不要把這幾個指令的輸出貼給 AI、貼進文件或截圖**：`tailscale status`、`tailscale serve`（包括 `serve status`）、`tailscale funnel status`、`tailscale whois`、`tailscale cert`。它們會印出電腦名稱、私人網路的網址、登入的信箱。要 AI 幫忙確認時，用 repo 裡只印結構或只印成功與否的工具（`tools/probes/device/serve-shape.mjs`、`serve.mjs`），或用自己的話描述看到什麼。

## 1. 伺服器那台電腦裝 Tailscale

1. 到 Tailscale 的官方網站（`tailscale.com`）下載 Windows 版，安裝在預設的位置（`Program Files` 底下），用自己的帳號登入。只認官方網域，網路上有假冒的下載站。iStock 只在預設的位置找 Tailscale，不照 PATH 找（PATH 前面可能被放了別的同名程式），也不能用參數換掉（換掉就能讓「Funnel 狀態不確定就不送」失效）；裝在別的地方的話，伺服器會說找不到 Tailscale、不送行情，要移除後裝回預設的位置。
2. 登入後，右下角的系統匣有 Tailscale 的圖示。

**做完會看到**：系統匣的 Tailscale 圖示顯示已連線；瀏覽器開 Tailscale 的管理頁面（login.tailscale.com/admin），「Machines」列出這台電腦。

## 2. 改名稱：電腦名稱與私人網路的網域都不能有個人資訊

**為什麼**：之後開 HTTPS 時，Tailscale 會替這台電腦申請憑證，「電腦名稱.私人網路的網域」會**永久寫進公開的憑證紀錄**，任何人都查得到、刪不掉。電腦名稱常常是「某某的筆電」，所以一定要先改。

1. 管理頁面的「Machines」→ 這台電腦右邊的「⋯」→「Edit machine name」：關掉「Auto-generate from OS hostname」，改成不含任何人名、公司、地點的名稱，例如 `istock-server`。名稱不能有空格，用 `-` 連起來。
    - 名稱之後還能在同一個地方再改，Tailscale 照樣能做其他用途（同一台的別的服務用別的埠）。但開了 HTTPS 之後改名，網址跟著變，iPhone、iPad 主畫面的 App 要重新加；用過的每個名稱都留在公開的憑證紀錄裡，新的名稱一樣不能有個人資訊。
    - 💡 用角色取名（像 `istock-server`），不用電腦的型號：之後伺服器搬到別台，把名稱移給新的那台，網址就不變。
2. 管理頁面的「DNS」→ 看「Tailnet name」（私人網路的網域，結尾是 `.ts.net`）。預設是 `tail` 加一串英數字，不含個人資訊；如果想換，用「Rename tailnet」選系統隨機產生的名稱。**開 HTTPS 之後就不要再換**：換了舊的網址會失效，舊名稱也已經寫進公開的憑證紀錄。

**做完會看到**：「Machines」裡這台電腦的名稱是新的；電腦名稱與網域都沒有人名、信箱、公司或地點。

## 3. 打開 MagicDNS 與 HTTPS

1. 管理頁面的「DNS」→ 確認「MagicDNS」是開的（新帳號預設開）。
2. 同一頁的「HTTPS Certificates」→「Enable HTTPS」。**做這步之前，第 2 步一定要先做完**。

**做完會看到**：「DNS」頁面的 HTTPS 顯示已啟用。

## 4. 存取規則：只准自己的裝置連到伺服器

**為什麼**：預設的規則讓私人網路裡所有裝置互相連；之後如果邀請別人加入，他們就連得到伺服器。

1. 管理頁面的「Access controls」（存取規則，一份 JSON 格式的設定）。
2. 把原本「全部都准」的那條（`"src": ["*"]`、`"dst": ["*"]` 那種）換成下面這條：每個人只能連到自己的裝置。

    ```json
    "grants": [
      { "src": ["autogroup:member"], "dst": ["autogroup:self"], "ip": ["*"] }
    ]
    ```

    舊格式的檔案用的是 `"acls"`，同樣的意思寫成 `{ "action": "accept", "src": ["autogroup:member"], "dst": ["autogroup:self:*"] }`；兩種擇一，不要同時留著「全部都准」那條。

    局部取代容易多刪或少貼一個括號，存檔時出現 `invalid character` 的錯誤。剛建好、沒改過設定的私人網路，可以全選刪掉，整份換成下面這份（裡面沒有 `funnel`，第 5 步也一起做完；預設檔裡其他幾段 iStock 用不到）：

    ```json
    {
      "grants": [
        { "src": ["autogroup:member"], "dst": ["autogroup:self"], "ip": ["*"] },
      ],
    }
    ```
3. 存檔。
4. 不要把伺服器那台電腦「分享」（Machines → ⋯ → Share）給別人：Tailscale 的說明寫這條規則不擋經分享邀請進來的人。

**做完會看到**：存檔成功、沒有錯誤；「Machines」裡伺服器那台電腦沒有標著已分享；iPhone 照樣連得到伺服器（第 7 步之後試）。

## 5. 拿掉 Funnel 的權限

**為什麼**：Funnel 會把電腦上的服務公開到整個網際網路，iStock 永遠不用它。拿掉權限後，就算有人在這台電腦上打錯指令也開不起來。

1. 還在「Access controls」，找 `"nodeAttrs"` 那一段。
2. 如果有一條裡面寫著 `"attr": ["funnel"]`（有時和別的屬性寫在同一個陣列裡），把 `"funnel"` 拿掉；整條只剩 `funnel` 的就整條刪掉。沒有這段就不用動。
3. 存檔。

**做完會看到**：存取規則裡找不到 `funnel` 這個字。你自己在伺服器那台電腦的命令提示字元跑 `tailscale funnel status`，顯示沒有任何服務經 Funnel 公開（輸出可能帶網址，自己看就好）。

## 6. 伺服器那台電腦：無人值守模式、金鑰不過期

1. 系統匣的 Tailscale 圖示按右鍵 →「Preferences」→「Run unattended」→ 確認「Yes」。這樣開機就連上、登出 Windows 也不斷。
2. 管理頁面的「Machines」→ 這台電腦的「⋯」→「Disable key expiry」：不然大約半年後要重新登入，伺服器會突然連不到。

**做完會看到**：系統匣的「Preferences」裡「Run unattended」打勾；「Machines」裡這台電腦標著「Expiry disabled」；系統匣的圖示顯示已連線。被按過中斷連線（Disconnect）的話，伺服器與探針都接不上 Tailscale，在系統匣的選單按「Connect」。

## 7. iPhone、iPad 裝 Tailscale，打開 VPN On Demand

1. App Store 裝 Tailscale，用**同一個**帳號登入，允許加入 VPN 設定。
2. Tailscale App 裡點右上角自己的頭像 →「VPN On Demand」→ 打開，Wi-Fi 與行動網路都選「Always」（一直連著）。重開機、更新之後會自己連回。
3. 同一台裝置同時只能有一個 VPN App 用 On Demand；有別的 VPN App 開著 On Demand 時要先關掉。

**做完會看到**：iPhone 右上角（或控制中心）有 VPN 的標示；Tailscale App 的清單裡看得到伺服器那台電腦，點進去有它的完整網址（`名稱.私人網路的網域`）。

## 8. 伺服器那台電腦的 `tailscale serve` 只轉給 iStock

**為什麼**：瀏覽器的 cookie 只看主機、不看埠。同一台電腦經 `tailscale serve` 的其他埠或其他路徑開的服務，也收得到裝置的鑰匙，也能替這台電腦設 cookie。

1. 伺服器那台電腦除了 iStock，不用 `tailscale serve` 開別的服務（其他埠、其他路徑都不要）。第 2 段的探針用的 8443 埠，用完照說明拿掉。
2. 不用 `tailscale cert` 拿這台電腦的憑證給別的程式用。
3. iStock 每 30 秒查一次 `tailscale serve status --json`（輸出不寫進 log；裝成 Windows 服務時改讀 `dev-service.ps1` 建的系統排程每分鐘查到的結果，因為系統匣的 Tailscale 開著時服務帳號查不到）：查到別的轉送、Funnel 或 TCP 轉送時，配對與資料一律停掉，等拿掉之後下一次查詢自動恢復。

**做完會看到**：`pnpm istock-admin status` 的「轉送」一行是「有 HTTPS 轉送、沒有 Funnel」；有別的轉送時寫「這台電腦用 tailscale serve 開了別的服務」。

## 9. 確認

- 你自己在伺服器那台電腦跑 `tailscale serve status`：還沒有任何轉送（第 2 段的探針會用 `tools/probes/device/serve.mjs` 加一個 8443 埠的，用完拿掉）。
- iPhone 關掉 Wi-Fi、只用行動網路時，Tailscale 照樣是連著的。

## 10. 啟動 iStock 伺服器、接上 Tailscale、配對（骨架第 7 段，模擬行情）

這一步還是開發用的跑法：伺服器從 repo 直接跑、用模擬行情，關掉視窗就停。正式的安裝檔之後才做。指令都在 repo 的根目錄跑；AI 的每一次指令是新的 shell，所以每一步都是單獨一個指令。

1. 裝固定版本的 Node、pnpm 與套件：`node tools/probes/device/prepare.mjs`。輸出帶本機的資料夾路徑，這支會丟掉，只印成功或失敗。**做完會看到**：`pnpm install：完成`。
2. 打包網頁 App：`pnpm build:web`。**做完會看到**：結束代碼 0（輸出的路徑不用看）。
3. 啟動伺服器：`node apps/server/src/main.ts --clock session --start-at 09:00`（一直跑；AI 用背景執行，或另開一個視窗）。它只聽 `127.0.0.1:8700`。模擬行情的時鐘每次啟動都從開盤前的 08:30 開始，`--start-at 09:00` 讓它一開就是盤中。量 100 檔同時跳動時，停掉再加 `--scenario stress --subscription-limit 120` 重開（模擬的訂閱上限預設 20 檔）。**做完會看到**：`pnpm istock-admin status` 印出伺服器的狀態。
    - 這台電腦預設的 Node 不是 26 版時，`pnpm` 與 `node` 要用第 1 點裝好的那一份：自己開的 PowerShell 視窗先跑 `$env:Path = ((node --input-type=module -e "import { installedBin } from './tools/toolchain.mjs'; for (const n of ['node','pnpm']) console.log(installedBin(n))") -join ';') + ';' + $env:Path`。
    - 伺服器是 AI 從 Claude 桌面 App 裡啟動的話，Windows 會把它的資料夾轉存到 App 自己的位置；自己的視窗跑 `istock-admin` 時加 `--data-dir "$env:LOCALAPPDATA\Packages\<Claude App 的資料夾名稱>\LocalCache\Local\iStock"`（AI 會給完整的那一行），不然會看到「伺服器沒在跑」。
4. 接上 Tailscale：`node tools/probes/device/serve.mjs on --product`（443 埠轉到 `127.0.0.1:8700`）。不要直接打 `tailscale serve …`：成功時它會印出完整的私人網址。**做完會看到**：`接上 443 埠的轉送：成功`。
5. 設私人網路的網址（**使用者自己做**，AI 不經手）：在自己開的 PowerShell 視窗跑下面這行，它把 Tailscale 給這台電腦的完整名稱直接交給 `set-host`，不用手打（手打錯一個字，裝置會看到 421）：`(tailscale status --json | ConvertFrom-Json).Self.DNSName.TrimEnd('.') | pnpm istock-admin set-host`。伺服器只收這個網址來的請求。**做完會看到**：「存好了」；`pnpm istock-admin status` 的私人網路的網址是「已設定」。
6. 配對：`pnpm istock-admin pair` 印出 8 碼的配對碼（5 分鐘內有效、只能用一次）。iPhone、iPad 用 Safari 開 `https://名稱.私人網路的網域`（不用打埠），分享 →「加入主畫面」，從主畫面的圖示打開，輸入配對碼。每台裝置要各自一組配對碼；Safari 與主畫面 App 也各要一組（在 Safari 配對過，加到主畫面之後還是要再配對一次）。**做完會看到**：主畫面 App 出現看盤的版面；`pnpm istock-admin devices` 多一台。自選股一開始是空的，在自選股面板下方的輸入框貼上幾個代號（模擬行情是 `A001 A002 …`，空白隔開）。
7. 安全檢查：`pnpm istock-admin doctor`。**做完會看到**：每一項都是「通過」，包括「從這台電腦的區網與私人網路位址連不上伺服器」「log 裡沒有信箱、金鑰的樣式、配對碼、保管處的值」與「Funnel 的檢查」。伺服器剛啟動（還在登入來源、載入商品清單）時，連線的兩項會是「還在啟動」、「還沒查完」那行後面 pnpm 再印一行 `Command failed with exit code 3`，不是壞了：等一兩分鐘再跑一次。過了幾分鐘還是這樣，看 `istock-admin status` 的商品清單與 `istock-admin source`。
8. 用完：伺服器的視窗按 Ctrl+C；`node tools/probes/device/serve.mjs off --product`。**做完會看到**：`拿掉 443 埠的轉送：成功`。

## 11. 接永豐的真行情：註冊成服務、輸入金鑰、握手（骨架第 8 段）

> 2026-12-03～04 在基準機上走過一次（骨架第 8 段），下面照做過的結果改過。

伺服器改用 Windows 服務跑（虛擬服務帳號，關掉視窗也不停），行情從永豐的 `shioaji` 來。它和第 10 步用同一個 8700 埠與 443 的轉送，兩個不能同時開。

1. 先停掉第 10 步的伺服器（Ctrl+C），再跑 `node tools/probes/device/serve.mjs off --product`。**做完會看到**：`拿掉 443 埠的轉送：成功`。
2. 申請金鑰（**使用者自己做**）：照 [sinopac-api.md](sinopac-api.md)，只勾「行情/資料」與「正式環境」，不勾「交易」「帳務」，到期日設短。申請完回永豐網站的 API 管理頁再看一次權限（D-004 第 2 點）。**做完會看到**：API 管理頁那把金鑰只有這兩種權限。
    - 2026-12-29 以前要加勾「交易」，現在不用了（[原因](sinopac-api.md#istock-要的是哪一種金鑰)）。`source` 是 `running`、但 `status` 的商品清單過了幾分鐘還是「還沒有」、原因是 `disconnected`：先回報，不要自己加勾「交易」。
3. 伺服器那台電腦是筆電的話，改電源設定（**使用者自己做**，程式不替你改，D-004 第 1 點）。伺服器只在盤中要求不睡，13:45 之後放掉；收盤後的快照與 14:00 的盤後回補要幾分鐘，所以「接上電源」時的「睡眠」也設成「永不」或 30 分鐘以上（第 6 段補審 126③）。控制台 →「電源選項」→「選擇蓋上螢幕時的行為」，「接上電源」那一欄的「當我蓋上螢幕時」選「不執行任何動作」，按「儲存變更」。**做完會看到**：插著電闔上蓋子，Tailscale 的裝置清單裡這台電腦還是連線中。
4. 註冊服務：在開始選單對 PowerShell 按右鍵 →「以系統管理員身分執行」，切到 repo 的根目錄，跑
   `powershell -ExecutionPolicy Bypass -Command "& .\installer\dev-service.ps1 -Name istock -AutoStart -ServerArgs @('--source','sinopac','--measure')"`。
   `-AutoStart` 讓服務開機自動啟動；沒加的話電腦重開之後服務是停的，交易日早上要自己啟動：點兩下桌面的一鍵啟動捷徑（第 15 步），或跑 `Start-Service istock`。Windows Update 會在盤中自己重開機（第一批第 6 段遇過），所以建議加；已經裝好、沒加的，用系統管理員的 PowerShell 跑 `Set-Service -Name istock -StartupType Automatic`。另外到「設定」→「Windows Update」→「進階選項」→「使用時段」，設成涵蓋 08:00～14:30，**做完會看到**：使用時段顯示這段時間，這段時間 Windows 不會自動重開機。腳本也會建一個用 SYSTEM 每分鐘查 Tailscale 轉送的排程，並讓服務帳號讀得到效能數字；並讓你的帳號（執行這支腳本的帳號）可以啟動、停止這個服務（一鍵更新重開時不用跳確認視窗，第 12 步）；之前裝過的服務加 `-Update` 補上（也會把服務的停止時限改成 30 秒、Node 換成 repo 固定的版本，重開服務後生效；不改服務的啟動方式），再重開服務。
   服務跑的 Node 是 repo 固定的版本（`tools/toolchain.json`，裝在你帳號的 `.cache\istock\toolchain\`），不是電腦上另外裝的 Node：版本不在 `package.json` 的 `engines.node` 範圍裡，伺服器不啟動，原因寫在服務的 log。這台電腦要先有一個 Node（18 以上哪一版都可以，第 10 步），腳本用它下載固定的版本、核對雜湊。
   Windows 會跳出確認的視窗。平常不錄行情；要錄的時候（例如第 10 點的量測）才在 `-ServerArgs` 多加 `'--record','day1'`（`day1` 是檔名的開頭），量完就拿掉：它把每一筆原始推播寫進 repo 的 `.local\recordings\`（只有服務帳號讀得到），沒有大小上限，看盤用不到。`-Update` 不會改這一項。之前用自己的帳號錄過、那個資料夾已經在的話，腳本會停下，照訊息連同裡面的檔改擁有者再跑（不要刪，裡面是錄好的行情）。
   **做完會看到**：「已註冊服務 istock」與一行「管它：pnpm istock-admin status --data-dir "…"」。之後每個 `istock-admin` 指令都加這個 `--data-dir`（下面寫成 `<資料夾>`）。
   `pnpm istock-admin` 叫不起來（全域的 pnpm 捷徑壞了）時，先照第 10 步第 3 點把 Node 26 接進 PATH，再用 `node apps/server/src/admin-cli.ts` 代替 `pnpm istock-admin`，後面一樣。查詢的指令用一般（不是系統管理員）的視窗跑：8-3 要確認自己的帳號讀不到服務的資料夾。
5. 啟動：同一個系統管理員的視窗跑 `Start-Service istock`。還沒有金鑰，所以先不下載 `shioaji`；第 6 步存好金鑰、跑 `source-restart` 之後才下載固定版本、核對雜湊（第一次要幾秒到幾十秒，`source` 這時還是 `noKey`，不用再按一次）。**做完會看到**：`pnpm istock-admin status --data-dir <資料夾>` 印出伺服器的狀態（「行情：有真的來源」，還沒有金鑰所以「能不能服務：不行」）；`pnpm istock-admin source --data-dir <資料夾>` 的 `state.kind` 是 `noKey`（等金鑰）。
6. 輸入金鑰（**使用者自己做**，AI 不經手、不看）：在自己的視窗跑 `pnpm istock-admin set-secret sinopac.api-key --data-dir <資料夾>`，貼上 API Key（畫面不顯示）；再跑一次 `set-secret sinopac.secret-key`，貼上 Secret Key。不要手動跑 `shioaji`、不要貼它的輸出（它的錯誤訊息會印出金鑰的前 10 個字）。**做完會看到**：兩次都是「存好了」；`pnpm istock-admin secrets --data-dir <資料夾>` 列出這兩個名稱（不印值）；約 10 秒內伺服器拿到金鑰、啟動 `shioaji`，`source` 的 `state.process.kind` 是 `running`、`listener` 是 `ok`。
    - 金鑰在申請後的下一個交易日才生效（第三方教學的說法），生效前登入會被拒。`source` 寫 `restarting` 或 `failed`（`tooManyRestarts`）時，看 `lastExit`：`kinds` 是結束原因的種類（`login` 登入、`network` 網路、`port` 埠被占用、`permission` 權限、`crash` 當掉、`harness` 下單鎖的密鑰沒交接成功：直接回報給 AI，不要連按 `source-restart`，每次啟動都是一次登入），`codes` 是錯誤代碼，都不含原文與金鑰。shioaji 一天最多自己重啟 5 次，次數存在檔裡，重開服務也照算。
    - 金鑰生效之後再試：`pnpm istock-admin source-restart --data-dir <資料夾>`（今天的次數歸零、馬上啟動）。**做完會看到**：印出 `"requested": true`，約 10 秒後 `source` 是 `running`。
7. 握手（不必盤中，約 15 分鐘）：依序跑 `openapi`、`check-source`、`check-secrets`（都加 `--data-dir <資料夾>`）。**做完會看到**：`openapi` 印出的 `differences` 是空的 `[]`（不是空的就先停在這裡，回報給 AI；`extra` 是轉接器沒用到的多出來的欄位，不用管）；`check-source` 每一項都是「通過」；`check-secrets` 最後一行是「通過：0 處」。
8. 讓 iPhone、iPad 連到這個伺服器：照第 10 步的 4～7 點（接上 443 的轉送、`set-host`、配對、`doctor`），每個指令都加 `--data-dir <資料夾>`。服務的資料夾是新的，裝置要重新配對。
9. 伺服器那台電腦的時鐘要準（**使用者自己做**，一次就好）：系統管理員的 PowerShell 跑 `Set-Service w32time -StartupType Automatic`、`Start-Service w32time`、`w32tm /config /manualpeerlist:"time.windows.com,0x9" /syncfromflags:manual /update`、`w32tm /resync /force`。基準機的時間服務原本沒開，時鐘快了 1.3 秒，量出來的延遲跟著多 1.3 秒。**做完會看到**：最後一行是「命令已經成功完成」；`w32tm /stripchart /computer:time.windows.com /samples:3 /dataonly` 印出的差在 ±0.01 秒內。
10. 交易日要做的量測照 [skeleton.md 第 8 段](../docs/tasks/skeleton.md#第-8-段接真的來源永豐的轉接器在基準機上量)，AI 會一步一步給指令。
11. 做完：先在系統管理員的視窗跑 `Stop-Service istock`（伺服器停下時會請 `shioaji` 向永豐登出、清掉登入暫存，要用還有效的金鑰），再到永豐網站作廢這次用的金鑰（**使用者自己做**）。要移除服務時跑 `powershell -ExecutionPolicy Bypass -File installer\dev-service.ps1 -Name istock -Uninstall`（資料夾不會刪，裡面有保管處）。**做完會看到**：「已移除服務 istock」。

## 12. 更新到新版（開發期間）

伺服器直接跑 repo 裡的程式，不會自己更新（正式的自動更新在開放給其他人之前做，[D-008](../docs/decisions/D-008.md)）。有新版時，在檔案總管點兩下 repo 裡的 `installer\istock-update.cmd`。它會把固定版本的 Node 與 pnpm 接上，再跑 `pnpm istock-update`，做完停在視窗上讓你看結果，按任意鍵關掉。要放在桌面：對這個檔按右鍵 →「傳送到」→「桌面 (建立捷徑)」，之後點兩下桌面的捷徑就好（第一次要先照平常的方式 `git pull` 一次，repo 裡才有這個檔）。

用指令也可以：在 repo 的資料夾、用平常跑 `pnpm istock-admin` 的那種視窗（一般的，不是系統管理員）跑 `pnpm istock-update`。

它會拉新版，照「上次用它更新到的那一版」到最新版改到的檔，決定要不要裝套件、打包網頁 App、重開服務；中間自己手動 `git pull` 過也照樣補做。第一次用時三步都做。repo 換了固定的 Node 或 pnpm 的版本時，拉完先照新版裝好（已裝好就沿用），再用新的裝套件、打包，點一次就好。只改網頁 App 時不重開服務；要重開時先用你自己的帳號重開，不跳視窗（服務設定給了你的帳號這個權限，見下面）；你的帳號還沒有這個權限時，Windows 會跳出一次確認的視窗，按「是」。盤中（台北時間週一到週五 08:30～13:45）要重開時會先問，答 `n` 就整個不更新，收盤後再跑。repo 裡有自己改過、還沒提交的檔，或不在 `main` 分支時，它會停下、什麼都不動。服務名稱不是 `istock` 時加 `--service <名稱>`；`--dry-run` 只印要做的步驟。

**讓你的帳號能重開服務（一次就好）**：加這個功能之前註冊的服務要補一次。補了之後更新不再跳確認視窗，也能從別的裝置遠端操作這台電腦來更新。在開始選單對 PowerShell 按右鍵 →「以系統管理員身分執行」，切到 repo 的根目錄，跑 `powershell -ExecutionPolicy Bypass -File installer\dev-service.ps1 -Name istock -Update`。給的是第 11 步註冊服務時那個管理者帳號（服務設定裡的 `--operator-sid`），只能啟動、停止、查詢這一個服務，改不了服務的設定。**做完會看到**：一行「伺服器的管理者帳號可以重開服務 istock 了」；之後用一般的視窗跑 `Restart-Service istock` 不會再說權限不足。2026-12-11 之前註冊的服務，`-Update` 也會把 Tailscale 的排程搬到新的地方（見下面〈Tailscale 排程的結果改寫到別的地方〉），跑完要馬上重開服務，所以收盤後做。

**服務改用 repo 固定版本的 Node（一次就好，2026-12 之前註冊的服務）**：之前註冊的服務跑的是電腦上另外裝的 Node（例如 24 版），CI 與測試驗的是 26 版。新版的伺服器版本不對就不啟動。

- **第一次（剛換成這一版的時候）不要直接點一鍵更新**：一鍵更新先載入的是舊版的自己，它還不會查服務的 Node，會照樣重開，伺服器就起不來。照這個順序，收盤後做：
  1. 一般的 PowerShell，切到 repo 的根目錄，跑 `git pull --ff-only`。**做完會看到**：列出改了哪些檔，沒有錯誤。
  2. 開始選單對 PowerShell 按右鍵 →「以系統管理員身分執行」，切到 repo 的根目錄，跑 `powershell -ExecutionPolicy Bypass -File installer\dev-service.ps1 -Name istock -Update`。**做完會看到**：一行「服務改用 repo 固定版本的 Node（v26.…）」。
  3. 點一鍵更新。**做完會看到**：它重開伺服器，最後一行是「更新好了。」；等一兩分鐘後 `pnpm istock-admin doctor` 每一項都是「通過」（剛重開時連線的兩項先是「還在啟動」）。
  - 已經先點了一鍵更新、伺服器起不來的話：照第 2 點跑 `-Update`，再點一鍵啟動（第 15 步）。這時一鍵更新會說「已經是最新版。」、不會重開，所以要用一鍵啟動。
- **之後**：repo 換了新版的 Node 時，一鍵更新先裝好新的 Node 再裝套件；要重開時看到服務的 Node 不對，會跳出一次 Windows 的確認視窗，按「是」，它用系統管理員身分替你跑上面第 2 點的 `-Update`，查過對了才重開，點一次就好（這一段還沒在真的電腦上走過，沒照這樣走就用這一點後面的修法）。**做完會看到**：「服務換成新的 Node 了。」，最後一行是「更新好了。」。確認視窗按「否」、`-Update` 失敗（那個視窗會停著讓你看原因，按 Enter 關掉），或從別的裝置遠端操作電腦時，不會重開，舊版的伺服器照跑，並印出「服務設定裡的 Node 不對」和修法：照上面第 2 點跑一次 `-Update`，再點一次一鍵更新（它會補重開）。一鍵啟動看到服務的 Node 不對時一樣不啟動、印出修法。

服務的啟動方式（手動或自動）不會變。

**Tailscale 排程的結果改寫到別的地方（一次就好，2026-12-11 之前註冊的服務）**：之前的排程用 SYSTEM 寫進伺服器的資料夾，那個資料夾服務帳號改得動；新版改寫到只有系統管理員寫得進去的 `%ProgramData%\iStock\service\istock\tailscale`。一鍵更新之後（收盤後），開始選單對 PowerShell 按右鍵 →「以系統管理員身分執行」，切到 repo 的根目錄，跑 `powershell -ExecutionPolicy Bypass -File installer\dev-service.ps1 -Name istock -Update`，跑完**馬上**在同一個視窗跑 `Restart-Service istock`（一鍵啟動在服務跑著時不會重開，不能用它代替）。沒重開的話約 3 分鐘後伺服器讀到的結果過期、停送行情，直到重開。**做完會看到**：一行「Tailscale 的排程改寫到 …\tailscale」；重開之後 `istock-admin doctor` 的「Tailscale 排程的結果不寫在伺服器的資料夾」是「通過」。沒補之前伺服器照常（照舊讀伺服器資料夾裡的結果），只是 `doctor` 那一項「沒通過」。補過之後要退回這之前的版本：舊版的伺服器不認得 `--serve-status-dir`、會起不來，先 `-Uninstall` 再用舊版重新註冊。

**更新之後開不好，要退回更新前（Windows 電腦）**：Linux 主機會自己換回上一版；電腦不會，要照這裡做。先請 AI 看是哪裡壞了：多半等修好再點一次一鍵更新比較快，資料都還在。急著用舊的看盤才退回，AI 可以連到這台電腦陪你做，要按「系統管理員」的那個視窗只能你自己開。

先知道這三件事：

- 帳務檔換格式沒成功時，原本的檔沒有變，不用處理。換成功了，舊版的程式打不開新的帳務檔，也不會動它：看盤照常，只是帳務不收集。所以只想先看盤的話，做到第 3 步就好；要舊版也接著收集帳務，才做第 4 步。
- 升級前的那一份在伺服器資料夾的 `accounting\backups`，檔名是 `accounting-format<第幾版>-<時間>-….sqlite`，不會自己刪掉。
- 第 4 步不刪任何檔：新的那一份改名留著，之後合併回來。

1. 一般的 PowerShell，切到 repo 的資料夾、照第 10 步第 3 點接好 Node，跑 `Stop-Service istock`。**做完會看到**：沒有錯誤；`(Get-Service istock).Status` 印出 `Stopped`。
2. 換回更新前的程式：`git switch --detach 'main@{1}'`（`main@{1}` 是最近一次拉新版之前的那一版；這幾天更新過好幾次的，先用 `git reflog show main -10` 看是哪一個）。再跑 `pnpm install --frozen-lockfile`、`pnpm build:web`。**做完會看到**：`git log -1 --oneline` 是更新前的那一筆，後兩個指令沒有錯誤。
3. 跑 `Start-Service istock`。**做完會看到**：`node apps/server/src/admin-cli.ts status --data-dir "C:\ProgramData\iStock\data\istock"` 說可以服務。帳務檔已經換過格式的話，`accounting-status`（後面一樣加 `--data-dir`）會說帳務檔打不開、停著；沒這樣說就不用做第 4 步。伺服器起不來、log 說 Node 的版本不對的：照上面〈服務改用 repo 固定版本的 Node〉第 2 點跑一次 `-Update`。
4. 要讓舊版接著收集帳務才做：先再跑一次 `Stop-Service istock`，然後在系統管理員的 PowerShell 整段貼上（找不到升級前的那一份、或已經換過一次，它會停下、什麼都不動）：

    ```powershell
    & {
      $ErrorActionPreference = 'Stop'
      if ((Get-Service istock).Status -ne 'Stopped') { throw '先停掉伺服器：Stop-Service istock' }
      $d = Join-Path $env:ProgramData 'iStock\data\istock\accounting'
      $old = Get-ChildItem (Join-Path $d 'backups') -Filter 'accounting-format*.sqlite' | Sort-Object Name | Select-Object -Last 1
      if (-not $old) { throw '找不到升級前的那一份，沒有動任何檔' }
      if (Test-Path (Join-Path $d 'accounting.sqlite.replaced*')) { throw '已經換過一次了，沒有動任何檔：先問 AI' }
      Copy-Item $old.FullName (Join-Path $d 'accounting.sqlite.restoring')
      foreach ($part in '', '-wal', '-shm') { $f = Join-Path $d "accounting.sqlite$part"; if (Test-Path $f) { Rename-Item $f "accounting.sqlite.replaced$part" } }
      Rename-Item (Join-Path $d 'accounting.sqlite.restoring') 'accounting.sqlite'
      "換回來了：$($old.Name)"
    }
    ```

    **做完會看到**：一行「換回來了：accounting-format…」。再跑 `Start-Service istock`，`accounting-status` 不再說打不開。
5. 新版修好之後：`git switch main`，`Remove-Item .git\istock-update.json`（讓一鍵更新全部重做一次，不然它會以為已經是最新版），再點一鍵更新。做過第 4 步的，跑 `node apps/server/src/admin-cli.ts accounting-import --replaced --data-dir "C:\ProgramData\iStock\data\istock"`，把改名留著的那一份合併回來。**做完會看到**：「匯入好了」；`accounting-status` 不再提到 `accounting.sqlite.replaced`。

第 4 步的那一段每次改程式都用虛構的帳務自動跑一次（換回、舊版打得開、更新回來合併）；整套還沒在真的電腦上走過。

**從別的裝置遠端更新**：一樣跑 `pnpm istock-update`。沒有人在電腦前時（輸入不是鍵盤的視窗）它不問、不跳確認視窗：盤中要重開時不更新，確定現在要更新就加 `--yes`；你的帳號還沒有重開的權限時回報失敗，說要先補上面那一步。

**做完會看到**：最後一行是「更新好了。」或「已經是最新版。」；手機、平板上開著的 App 切回來時，上方出現「有新版本，點一下更新」，點了就換新畫面。

正式的安裝檔（程式複製到只有系統管理員改得動的地方、開機自動啟動）之後才做。

## 13. iPhone、iPad 的通知：到價提醒穿過專注模式（第一版第一批 4d）

到價提醒是網頁 App 的推播。iPhone、iPad 開了專注模式（勿擾、睡眠、工作⋯）或排程摘要時，沒加進允許清單的 App 的通知會被壓住，到價提醒就晚到或沒聲音。網頁推播能不能標成「時效性通知」自己穿過專注模式還沒驗過（第一批第 4 段的實機關卡），先用允許清單。每一台 iPhone、iPad 各做一次，每一個會開的專注模式都要加。

1. 先在 App 裡開通知：從主畫面打開 iStock →「設定」→「開啟通知」，跳出來的詢問按「允許」。**做完會看到**：「狀態：已開啟」；按「10 秒後送一則測試通知」，切到主畫面，10 秒後收到一則。從主畫面刪掉 iStock 再加回來（例如修頂端模糊）之後，那是新的一份 App，通知要再開一次，不然伺服器的推播只送到舊的那一份、這台收不到（第一批第 6 段遇過）。
2. 加進專注模式的允許清單：iPhone 的「設定」→「專注模式」→ 點一個會開的模式（例如「勿擾模式」）→「允許的通知」底下的「App」→「加入 App」→ 勾 iStock →「完成」。其他會開的模式照做一次。**做完會看到**：那個模式的「允許的通知」裡列著 iStock；開著那個模式時送測試通知，照樣跳出來。
3. 不放進排程摘要：「設定」→「通知」→「排程摘要」。沒開排程摘要的話不用做；開了的話，在「摘要中的 App」把 iStock 關掉。**做完會看到**：iStock 那一列是關的，測試通知馬上跳出來，不會等到摘要的時間。
4. 鎖定畫面：通知裡寫代號、條件與觸發的價格。鎖著時只響、要往上滑才看得到通知的，是「設定」→「通知」→ 最上面的「顯示方式」選了「數量」，改成「列表」或「堆疊」；iStock 那一頁「提示」底下的「鎖定畫面」也要勾。不想讓旁人在鎖定畫面看到的，到「設定」→「通知」→ iStock →「顯示預覽」選「解鎖時」。**做完會看到**：鎖著時通知只寫「iStock」，解鎖後才看得到內容。

## 14. 每年更新休市日（台股）

伺服器靠一張休市日的表判斷哪天開盤（`modules/market-tw/manifest.json` 的 `holidays`，上市、上櫃同一份；期貨在 `modules/market-taifex/manifest.json` 另寫一份，日子相同，更新時兩份一起改；美股在 `modules/market-us/manifest.json`，照 NYSE 的公告）。表上沒有的年份，伺服器當成每個星期一到五都開盤：國定假日那天 09:10 起畫面上方顯示「還沒有今天的成交」，盤中也照樣不讓電腦睡眠。

- **每年 11、12 月**：證交所公告隔年的「市場開休市日期」後，請 AI 把隔年的表填進去（AI 的雲端連不到證交所的網站，會請你打開[證交所的開休市日期](https://www.twse.com.tw/zh/trading/holiday.html)核對一次），合併後照第 12 步更新伺服器。12 月起 `doctor` 會檢查表上有沒有明年，沒有就印「沒通過｜休市日的表有今年（12 月起也要有明年）」。
- **颱風這類臨時休市**（臺北市宣布停止上班時，證交所會公告休市）：證交所的表上沒有，伺服器也不會自己判定成休市。在 repo 的資料夾、用平常跑 `istock-admin` 的那種視窗（一般的，不是系統管理員）跑 `node apps/server/src/admin-cli.ts mark-closed <日期> --data-dir <資料夾>`，日期寫成 `2027-01-01` 這樣。**做完會看到**：「標好了」；那天的市場狀態是「休市」。標記存在資料庫，重開服務也還在。台股與台指期一起標，美股照常（美股自己臨時休市時，日期後面多寫 `US`）；期貨的夜盤已經開始之後才標也可以，那一晚會改算進再下一個交易日。標錯了把 `mark-closed` 換成 `unmark-closed` 再跑一次，看到「取消了」。
- 已經過去的臨時休市，下次改表時補進表裡（註明是臨時休市），換日與「上一個交易日」才算得對。

## 15. 一鍵啟動伺服器（開發期間）

服務沒設開機自動啟動時，電腦重開之後伺服器是停的，手機、平板連不上。在檔案總管點兩下 repo 裡的 `installer\istock-start.cmd` 就會啟動。它會把固定版本的 Node 接上，查服務：停著就啟動，本來就在跑就不動；再等伺服器回應（最多約 30 秒），印出和 `istock-admin status` 一樣的狀態，停在視窗上讓你看，按任意鍵關掉。它不改服務的啟動方式（要不要開機自動啟動照第 11 步自己決定）。

要放在桌面：對這個檔按右鍵 →「傳送到」→「桌面 (建立捷徑)」，之後點兩下桌面的捷徑就好（第一次要先照第 12 步更新一次，repo 裡才有這個檔）。

啟動用你自己帳號的權限，不跳確認視窗（第 12 步〈讓你的帳號能重開服務〉補過的才有；沒補過的會跳一次 Windows 的確認視窗，按「是」）。服務名稱不是 `istock` 時加 `--service <名稱>`；用指令也可以：在 repo 的資料夾跑 `pnpm istock-start`。

啟動之前會先用服務設定裡的 Node 查版本：不對的話伺服器一啟動就會停下，所以它不啟動，印「沒有啟動：服務設定裡的 Node 不對」和修法（照第 12 步〈服務改用 repo 固定版本的 Node〉做一次）。

**做完會看到**：狀態的幾行（「能不能服務：可以」等），最後一行是「伺服器在跑了。」。看到「沒有叫 istock 的服務」是還沒照第 11 步註冊；看到「伺服器 30 秒內沒有回應」時等一下再點一次，一直這樣就看服務的 log 資料夾（`C:\ProgramData\iStock\service\istock\logs`）。

## 16. 控制面板：開始、更新、關閉（開發期間）

不想記三個捷徑時，用控制面板：點兩下桌面的「iStock」捷徑（建法見下面），或 repo 裡的 `installer\istock.cmd`，會打開一個小視窗（每 1.5 秒看一次伺服器的狀態）：

- **中間的大電源鈕**：伺服器開著時外環亮綠光，按了就關閉（停掉服務；盤中會先問一次：關掉之後手機、平板連不上，到價提醒也不會響，答 `y` 才關）。關著時是灰的，按了就開始（和第 15 步一樣）。
- **下面的「更新」**：隨時能按，做的事和第 12 步一樣（盤中要重開伺服器時會先問）。
- **下面的「裝置」**：打開裝置頁（伺服器開著才能用），取代第 10 步的 `pair`、`devices`、`revoke` 指令：
  - 「配對新裝置」：配對碼用大字顯示，旁邊有倒數（5 分鐘內有效、只能用一次）和「複製」；在手機或平板的 iStock 輸入，配好了會自動收起來、寫「✓ 配對好了：iPhone 主畫面 App」這類的字。每台裝置各要一組，Safari 與主畫面的 App 也各要一組。右下角圖示的右鍵選單也有「配對新裝置」。
  - 「配對過的裝置」：每台寫名稱、配對時間與最後連線；按「撤銷」會變成「確定撤銷？」，4 秒內再按一次才撤銷（那台馬上斷線，要再用得重新配對）。撤銷過的只寫台數。
  - 「改名」：伺服器只認得出「iPhone 主畫面 App」這類的名稱，同一種裝置有好幾台時分不出來，可以自己取名字（最多 20 個字，Enter 存、Esc 不改、清空就拿掉）。剛配好的那台會直接請你取名。名字只存在這台電腦、這個帳號的 `%APPDATA%\iStock\device-names.json`，不送到伺服器（伺服器的輸出與 log 不放人名）。已經配好、分不出是哪一支時：打開其中一台的 App，「最後連線」變成「剛剛」的就是它。
  - 在背景跑 `installer\istock-devices.cmd`，不開黑色視窗；權限和自己打 `istock-admin` 一樣。配對碼只出現在這個畫面，不寫進任何檔案或 log；按「複製」時標成不進 Windows 的剪貼簿歷程、不同步到雲端。伺服器 60 秒沒回應會寫「伺服器沒有回應；等一下再試。」（第一次用時 Node 可能要先下載套件，會久一點）。

按下去會另外開一個視窗顯示過程，看完按任意鍵關掉它；那個視窗還開著時，電源鈕外環變金色、兩顆鈕都先不能按，避免同時做兩件事。控制面板本身只讀服務的狀態，不改任何設定；開始、更新、關閉的權限和第 12、15 步一樣，用你自己的帳號，不跳確認視窗。視窗沒有 Windows 的標題列：按住上面那條可以拖曳。

**右下角的狀態圖示**：按右上的 ✕ 不會結束，面板收進工作列右下角的通知區（第一次收會跳一則通知）。圖示是深色方塊上的 iStock 標誌（三條斜線），顏色就是伺服器的狀態：藍白色是開著、灰色是關著、一閃一閃是正在處理；滑鼠移過去會寫「iStock：伺服器開著」這類的字。點一下圖示再打開面板；按右鍵可以開始或關閉伺服器、更新，或「結束控制面板」（只結束面板，伺服器照樣開著或關著）。圖示被 Windows 收進「^」裡面時，可以把它拖到外面常駐。再點一次桌面的捷徑不會開第二個面板，會把收起來的那個叫出來。

**桌面的「iStock」捷徑（一次就好）**：在檔案總管點兩下 repo 裡的 `installer\istock-shortcut.cmd`（第一次要先照第 12 步更新一次，repo 裡才有這個檔）。它在桌面建一個帶 iStock 圖示的捷徑，直接打開面板、不會閃黑色視窗；重跑一次就是更新捷徑。它也替控制面板向 Windows 登記名稱「iStock」與圖示（只寫在你自己帳號的設定裡，不用系統管理員），右下角跳的通知才會寫「iStock」，不寫「Windows PowerShell」。**做完會看到**：視窗寫「桌面多了一個「iStock」捷徑」，桌面上出現深色方塊、三條藍白斜線圖示的「iStock」（和右下角、手機主畫面的同一個）。之後圖示換了樣子，再點兩下這個檔重建捷徑就會換上。之前自己用「傳送到」建的 `istock.cmd`、一鍵更新、一鍵啟動捷徑可以刪掉。

只想關閉也可以直接點兩下 `installer\istock-stop.cmd`，或在 repo 的資料夾跑 `pnpm istock-stop`。每天 18:00 後伺服器會自動補當天的資料（官方日 K 等），關著就不會做，下次開著時才補，所以收盤後不急著關的話可以留到晚上。

**做完會看到**：一個圓角的深色小視窗，伺服器開著時電源鈕亮綠光、寫「伺服器開著」；按電源鈕跑完關閉之後變成灰色、寫「伺服器關著」。按 ✕ 之後右下角有 iStock 的三條斜線圖示，伺服器開著是藍白色、關著是灰色。按「裝置」→「配對新裝置」會出現 8 碼的配對碼和倒數，在手機輸入後裝置清單多一台。看到「找不到 iStock 的服務」是還沒照第 11 步註冊。

### 連接主機：一直開著的 Linux 主機也從這裡管

沒有這種主機的人可以跳過：沒連接之前，面板和上面寫的一樣，只在「更多」裡多一個「連接主機」。

1. 主機上的 iStock 裝好、也接上 Tailscale 之後，在主機的終端機輸入 `./istock panel`，它會印出網址與配對碼（5 分鐘內有效、只能用一次）。
2. 在面板按「更多」→「連接」，把網址和配對碼填進去，按「連接」。

**做完會看到**：上面多了「主機」與「這台電腦」兩個分頁，一頁管一台；圓點的顏色是那一台的狀態（綠：開著；黃：待命或正在處理；紅：連不到或有事要處理）。打開面板時先停在正在用的那一台。

- **同時只有一台在用**。在關著的那一頁按中間的大電源鈕，是「換過來」：面板先說會停掉另一台、手機要改開哪個網址，按了確認才做。自選股、備註、提醒、畫線和設定會跟著過去，大約 1 分鐘；Windows 跳出確認視窗時按「是」（要讀寫伺服器的資料夾）。
- **兩邊都改過時**，面板把兩邊各有幾檔、幾條線並排給你看，選要留哪一份；沒留的那一份先備份在這台電腦。
- **連不到主機時**（沒電、沒有網路），「先用這台電腦」用最近一次的備份開，按之前要勾「我確定主機那一份沒有在跑」。主機好了再按「換回主機」。用這台電腦時面板要開著（收在右下角也算），主機停電再回來時才知道不要自己開。
- **更新、裝置、更多**都只管目前這一頁的那一台。撤銷裝置例外：兩台的配對是分開的，會把兩邊的都列出來，手機弄丟時兩邊都要勾；現在連不到的那一邊先記著，開之前會先撤銷。
- 這台電腦關著當備援時，**一鍵更新不會把它開起來**：換好新版就停在那裡，下次開就是新版。
- 「更多」裡有：備份（面板開著時每天自動一次，留 14 份）、K 棒檔同步到你選的資料夾、把主機最近 14 天的記錄檔抓下來、主機的金鑰（要先在主機的終端機准許）、主機哪一天停止安全更新。
- **有打開「每天自動存下券商帳務」的人**，「更多」還有一列「帳務備份」。先按「開始」，把畫面上的復原碼收進密碼管理程式、勾「我已經收好了」。之後面板開著時每天備份一次，留 3 份，每一份都在這台電腦真的打開核對過；換到另一台時，兩邊的帳務會合併，不會用新的蓋掉舊的。帳務沒合成時看盤照樣換過去，分頁上會有一張卡說原因，可以再按一次。合併之後要照面板給的指令重新確認是哪個帳戶，確認前不會再收集。
    - 復原碼等於打開帳務備份的鑰匙：不要貼給任何人，也不要貼給 AI。電腦壞了要靠它在新的電腦打開備份（`istock-admin accounting-backup-key --restore`）。
    - 沒有收集帳務的人看不到這些。

主機的網址與面板的鑰匙存在這台電腦、這個帳號的 `%APPDATA%\iStock\host-istock.json`，鑰匙用 Windows 的 DPAPI 加密；備份與記錄檔在 `%LOCALAPPDATA%\iStock\host-istock\`（帳務的備份在裡面的 `accounting`，有加密，鑰匙在 `%APPDATA%\iStock\accounting-backup.json`，同樣用 DPAPI 加密）。不用了就到「這台電腦」那一頁的「更多」按「中斷」（正在用這台電腦的話，先換回主機）。

## 17. 裝在一直開著的 Linux 主機

> 整套在雲端的 Docker 跑過，換成真的行情那幾步還沒在真的主機上走完（[規格第 5 段](../docs/tasks/linux-host.md#第-5-段切換與試用)）；走過之後照實際的情形改。

電腦不用一直開著的做法：伺服器用容器裝在一台一直開著的 Linux 主機，電腦那一份留著當備援。同時只能有一份在用，不然兩份會用同一個人的帳戶搶著登入券商。

**主機要有**：x86-64 的處理器、Docker 與 Docker Compose（第 2 版，或 1.27 以上）、空著 1 GB 以上的記憶體（平常約用 300 MB，更新時打包網頁會多用一些）、連得到網際網路、時鐘有和網路校時。不用開任何埠，也不用在主機上另外裝 Tailscale 或 Node；主機上原本的 Tailscale 不會動到。電腦與私人網路先照第 1～7 步做好（名稱、HTTPS、存取規則、Funnel）。

**放真的金鑰之前先確認**：從網際網路連不到這台主機（沒有轉埠、沒有廠商的遠端連線服務）；作業系統與容器程式是最新的；管理員只有自己、登入有兩步驟驗證；主機上別的容器來源可靠、沒有高權限、沒有掛 Docker 的控制通道（`docker.sock`）。

### 17-1 裝起來

1. 在主機的容器管理介面新增一個專案，名稱 `istock`，上傳 [`installer/linux/compose.yml`](linux/compose.yml)。用終端機的話，在放那個檔的資料夾跑 `docker compose -p istock -f compose.yml up -d`。**做完會看到**：`istock`、`istock-tailscale`、`istock-builder` 三個一直在跑；`istock-prepare` 做完就停，`istock-forward` 登入後幾分鐘也會停，都是正常的。
2. 打開 `istock-tailscale` 的記錄，把裡面 `https://login.tailscale.com/` 開頭的網址用瀏覽器打開，用自己的帳號登入（10 分鐘沒登入會換一個新的網址）。**做完會看到**：一兩分鐘後記錄出現「轉送設好了」；Tailscale 管理頁面的「Machines」多一台 `istock-server`。已經有同名的機器時會變成 `istock-server-1`，要沿用原本的網址照 17-4 做。
3. 同一頁那一台的「⋯」→「Disable key expiry」。
4. 等它自己下載、安裝、打包，第一次約 5～20 分鐘。**做完會看到**：`istock` 的記錄出現「伺服器好了」。這時還沒有金鑰，沒有行情。

下面的 `./istock …` 都是在 `istock` 這個容器的終端機裡打（管理介面裡「開啟終端機」那一類的按鈕，或在主機上跑 `docker exec -it istock sh`）。只打 `./istock` 會列出全部的指令。

### 17-2 放金鑰、驗下單鎖

選沒有交易的時間做。**電腦上已經有自選股的，先把資料換過來**：電腦那一份還開著的時候，用控制面板連接主機、按「換回主機」（第 16 步）；做完電腦那一份會自己停掉，服務也會改成手動啟動，電腦重開時不會自己開起來和主機搶登入。不要先把電腦那一份停掉再連：面板分不出哪一邊的資料是新的，會停下來問你要留哪一份。沒有電腦那一份的直接往下做。

金鑰照 [sinopac-api.md](sinopac-api.md) 另外申請一把給主機用，只勾「行情/資料」與「正式環境」，**不勾「交易」**，到期日 90 天內。

1. `./istock keys allow`，看過說明、輸入 `allow`。**做完會看到**：「准許驗一次，到 … 為止」。60 分鐘內沒有驗過會自己關上，重新做一次就好。
2. `./istock admin set-secret sinopac.api-key`，貼上 API Key（畫面不顯示）；再跑 `./istock admin set-secret sinopac.secret-key`，貼上 Secret Key。**做完會看到**：兩次都是「存好了」。
3. 等一兩分鐘登入，再跑 `./istock admin check-source`。**做完會看到**：每一項都是「通過」，最後一項是「准許用真的金鑰」；`./istock keys` 寫「准許，下單鎖驗過了」。
    - 寫「下單鎖沒開」：它已經自己關上、停掉來源。馬上到券商網站作廢那把金鑰，回報，不要再准許。
    - 貼錯了：重新 `set-secret` 兩個值，再跑 `./istock stop`、`./istock start`。
4. `./istock pair`，每台裝置照第 10 步的第 6 點配對一次。

### 17-3 平常怎麼用

- **從電腦管**：控制面板連接主機一次（第 16 步〈連接主機〉），之後開關、更新、裝置、備份都在面板按。
- **看有沒有跑好**：`./istock status` 看現在，`./istock summary` 每天一行（記憶體、CPU、K 線多快、自己結束幾次），`./istock daily` 再加上提醒、行情中斷、用量、1 分 K 與帳務。
- **更新**：面板的「更新」，或 `./istock update`。新版開不起來會自己換回上一版。
- **主機重開、停電**：上次開著的話會自己回來，剛開機先等約 1 分半。主機本身要設成「電源恢復後自動開機」。
- **K 棒放在私人 repo 的人**：一次只能有一台上傳。換到主機**之前**，在電腦跑 `istock-admin kbars-publish`，`kbars-status` 的 `dividends` 看到 `"uploaded": true` 再換（除權息公告只有這裡有，過了補不回來）。換到主機時，在主機先 `./istock admin set-secret github.kbars-token` 存一把**主機自己的**權杖（不和電腦共用，之後才能分開作廢；要能讀寫那個私人 repo 的內容），再跑 `./istock admin kbars-restore 帳號/repo`，把 repo 上的檔拿回來、核對過，之後由主機接著上傳。拿完之前程式會擋住上傳；中斷了再跑一次同一行會接著做，進度看 `./istock admin kbars-status`：`restore` 那一段的 `state` 是 `done`、`job` 沒有 `error` 才是拿完；`never` 是還沒開始，`unfinished` 是中途停了，兩種都看 `job` 裡的 `error` 寫什麼。拿完之後跑 `./istock admin minute-auto on`，每天收盤後才會接著收全市場的 1 分 K（預設關著）。電腦連接過主機、換過去之後就不再上傳；以後不用主機、要改回電腦自己上傳時，在電腦跑 `istock-admin kbars-standby off`，再跑一次 `kbars-restore`；電腦的服務原本設成自動啟動的，換到主機時已經改成手動，要改回來照第 11 步的 `Set-Service`。
    - 寫「內容和清單對不上」：多半是電腦傳到一半就停了。照順序：控制面板換到這台電腦 → 在電腦跑 `istock-admin kbars-standby off`、再跑 `istock-admin kbars-publish`，`kbars-status` 看到 `"running": false`、`job` 沒有錯 → 跑 `istock-admin kbars-standby on` → 換回主機，在主機再跑一次 `kbars-restore`。
    - 寫哪個月的「1 分 K 檔不見了或壞了」、或「除權息公告的檔不見了或壞了」：再跑一次 `kbars-restore`，會拿回來。
- **把帳務匯出給別的軟體**（試算表、Python）：主機不出沒加密的檔，從電腦上最近一份備份匯出，不用連主機。在 iStock 的資料夾跑 `node apps/server/src/admin-cli.ts accounting-export <資料夾> --from <備份的資料夾> --csv`：第一個是要放在哪裡（要先建好，不能在 git 的資料夾或會同步到雲端硬碟的地方），第二個是第 16 步最後寫的那個 `accounting` 資料夾。**做完會看到**：裡面多一層資料夾，有一份完整的副本和每個檢視表一個 CSV。那是真的持股與金額，用完就刪。

### 17-4 沿用電腦原本的網址

網址跟著名稱走。電腦現在用 `istock-server`、想讓主機接手這個名稱時，**先把電腦改名，再裝主機**（或重新上傳），順序反了主機會變成 `istock-server-1`。

1. 電腦那一份還開著的時候，到 Tailscale 管理頁面的「Machines」→ 電腦那一台的「⋯」→「Edit machine name」，改成別的名稱（例如 `istock-standby`，一樣不能有個人資訊）。從這時起手機連不到，到主機接手為止。
2. 電腦上的轉送記在舊的網址底下，要重設。在 iStock 的資料夾一次跑一行：`tailscale serve reset`，再跑 `node tools/probes/device/serve.mjs on --product`。**做完會看到**：`接上 443 埠的轉送：成功`。
3. 照第 10 步的第 5 點再設一次私人網路的網址（跑成服務的要加 `--data-dir <資料夾>`）。**做完會看到**：「存好了」。
4. 做 17-1，再照 17-2 把資料換過來（那一步會停掉電腦那一份）。主機已經用別的名稱裝過的，重新上傳新的 `compose.yml`、啟動就好，不用重新登入 Tailscale；名稱換過去要等幾分鐘。
5. 主機還是拿到 `istock-server-1` 的話：確認電腦已經改名，在「Machines」用「Edit machine name」把主機那一台改成 `istock-server`，再把專案停掉、啟動一次。

**做完會看到**：`./istock pair` 印出來的網址和電腦原本的一樣。兩台的配對是分開的，每台裝置要在主機重新配對一次；提醒的通知也要打開 App 才會重新訂閱。

### 17-5 先用模擬行情試跑

把 `compose.yml` 裡的 `ISTOCK_SOURCE` 改成 `sim`、`ISTOCK_NAME` 改成別的名稱（例如 `istock-trial`）再上傳，會用假的行情跑，不用金鑰。試完上傳原本的 `compose.yml`：試跑的假資料（行情、自選股、配對過的裝置）會自己清掉，才開伺服器；自選股、備註、提醒、畫線裡只要有一個不是模擬的代號，就不清也不開，`./istock status` 會寫原因和怎麼辦。試跑時每天的摘要另外留著：`./istock summary --trial`。

## 18. 美股多年的日 K：接上 Tiingo

**為什麼**：永豐的美股歷史只有幾個月。多年的日 K、配息與分割（還原 K 線用）從 Tiingo 拿，用你自己的免費帳號。不做也可以：即時、走勢與最近幾個月的日 K 照樣看得到，圖的左下角會寫「還沒設定 Tiingo 的金鑰」。Tiingo 的資料只准自己用，iStock 不匯出。

1. 到 [tiingo.com](https://www.tiingo.com/) 按「Sign up」申請免費帳號，照它寄的信確認。
2. 登入後打開[金鑰的頁面](https://www.tiingo.com/account/api/token)，複製那一串「Token」。只貼進第 3 步的視窗，不要貼到聊天或檔案裡。
3. 在 repo 的資料夾、用平常跑 `istock-admin` 的那種視窗跑 `node apps/server/src/admin-cli.ts set-secret tiingo.api-key --data-dir <資料夾>`，貼上金鑰（畫面不顯示）、按 Enter。Linux 主機是 `./istock admin set-secret tiingo.api-key`。**做完會看到**：「存好了」。不用重開伺服器，15 秒內自己開始補。
4. 過幾分鐘跑 `node apps/server/src/admin-cli.ts tiingo-status --data-dir <資料夾>`。**做完會看到**：「金鑰：有」，「還在等的」慢慢變成 0 檔（一小時最多 45 檔）；美股的日 K 圖往左拉看得到兩年，週 K 五年、月 K 十年。
    - 寫「Tiingo 說不對」：重新做第 3 步。
    - 換了金鑰、或在 Tiingo 的網頁重設過：一樣重新做第 3 步。
