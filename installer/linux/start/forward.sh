# 設轉送的容器：把 443 與 8443 轉給 iStock 的兩個 Unix socket，設好就結束。設定存在 Tailscale 自己的狀態裡，之後重開不用再設。
# 轉送記在當時的網址底下。主機改名（compose.yml 的 ISTOCK_NAME）之後的第一次，這裡可能比新的名稱早一步，所以設好之後再看兩分鐘。
# 為什麼另外一個：Tailscale 只准系統管理員（uid 0）把轉送的目標設成 Unix socket。這個容器是系統管理員、但沒有任何特權、
# 沒有網路，只看得到 Tailscale 的控制通道；常駐的那三個就都不用是。
trap 'exit 0' TERM INT
nap() { sleep "$1" & wait $!; }
slow() { timeout 660 tailscale --socket=/control/tailscaled.sock "$@" & wait $!; }
echo "[轉送] 等 Tailscale 登入（登入的網址在 istock-tailscale 的記錄）"
until tailscale --socket=/control/tailscaled.sock status >/dev/null 2>&1; do nap 3; done
# 這台 Tailscale 只給 iStock 用：從空的開始設，只留這兩個。
forward() {
  until slow serve reset && slow serve --bg --https=443 unix:/run/istock/server.sock && slow serve --bg --https=8443 unix:/run/istock/manager.sock; do
    echo "[轉送] 還設不了，30 秒後再試（上面有要開啟的網址的話，用瀏覽器打開它）"
    nap 30
  done
}
forward
ts() { timeout 20 tailscale --socket=/control/tailscaled.sock "$@" 2>/dev/null; }
for round in 1 2 3 4 5 6 7 8 9 10 11 12; do
  nap 10
  name=$(ts status --json --peers=false | sed -n 's/.*"DNSName": "\([^"]*\)\.".*/\1/p')
  [ -z "$name" ] || ts serve status --json | grep -qF "\"$name:443\"" || { echo "[轉送] 網址換了，再設一次"; forward; }
done
echo "[轉送] 設好了"
