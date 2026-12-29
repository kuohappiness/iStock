# 設轉送的容器：把 443 與 8443 轉給 iStock 的兩個 Unix socket，設好就結束。設定存在 Tailscale 自己的狀態裡，之後重開不用再設。
# 為什麼另外一個：Tailscale 只准系統管理員（uid 0）把轉送的目標設成 Unix socket。這個容器是系統管理員、但沒有任何特權、
# 沒有網路，只看得到 Tailscale 的控制通道；常駐的那三個就都不用是。
trap 'exit 0' TERM INT
nap() { sleep "$1" & wait $!; }
slow() { timeout 660 tailscale --socket=/control/tailscaled.sock "$@" & wait $!; }
echo "[轉送] 等 Tailscale 登入（登入的網址在 istock-tailscale 的記錄）"
until tailscale --socket=/control/tailscaled.sock status >/dev/null 2>&1; do nap 3; done
# 這台 Tailscale 只給 iStock 用：從空的開始設，只留這兩個。
until slow serve reset && slow serve --bg --https=443 unix:/run/istock/server.sock && slow serve --bg --https=8443 unix:/run/istock/manager.sock; do
  echo "[轉送] 還設不了，30 秒後再試（上面有要開啟的網址的話，用瀏覽器打開它）"
  nap 30
done
echo "[轉送] 設好了"
