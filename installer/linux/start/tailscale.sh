# 容器的第一個程序（tailscale）：開 Tailscale、第一次登入時把網址印在 log。轉送由 forward.sh 設。
# 用使用者空間模式，不用任何特權；$1 是寫狀態檔的那一段（和健康檢查同一份）。
set -u
say() { echo "[連線] $*"; }
ts() { tailscale --socket=/control/tailscaled.sock "$@"; }
daemon=""
stopping=""
trap 'stopping=1; [ -z "$daemon" ] || kill -TERM "$daemon" 2>/dev/null' TERM INT
# 睡覺時也要聽得到停止的訊號；tailscaled 自己結束了就跟著結束，由 Docker 重開。
nap() { [ -n "$stopping" ] || { sleep "$1" & wait $!; }; [ -z "$stopping" ] && kill -0 "$daemon" 2>/dev/null; }
# 會等很久的指令放到背景等：放在前景的話，停止的訊號要等它做完才輪得到。
slow() { timeout 660 tailscale --socket=/control/tailscaled.sock "$@" & wait $!; }
finish() {
  [ -z "$daemon" ] || { kill -TERM "$daemon" 2>/dev/null; while kill -0 "$daemon" 2>/dev/null; do wait "$daemon"; done; }
  [ -n "$stopping" ] && exit 0
  say "Tailscale 結束了，重新開"
  exit 1
}

until [ -w /state ] && [ -w /control ] && [ -w /serve-status ] && [ -x /run/istock ]; do
  [ -z "$stopping" ] || exit 0
  sleep 1 & wait $!
done
rm -f /serve-status/.new.*
tailscaled --tun=userspace-networking --statedir=/state --socket=/control/tailscaled.sock --no-logs-no-support &
daemon=$!
until ts status --json >/dev/null 2>&1; do nap 1 || finish; done

# 已經登入過的馬上就好；第一次會印出登入的網址，10 分鐘沒登入就換一個新的網址再等。
say "登入 Tailscale（第一次的話，用瀏覽器打開下面的網址）"
until slow up --hostname="$ISTOCK_NAME" --accept-dns=false --accept-routes=false --timeout=600s; do nap 5 || finish; done
say "登入好了"
sh -c "$1"
for wait in 5 10 20 30 60 60; do
  grep -q 'unix:/run/istock/server.sock' /serve-status/serve-status.json 2>/dev/null && break
  nap "$wait" || finish
  sh -c "$1"
done
if grep -q 'unix:/run/istock/server.sock' /serve-status/serve-status.json 2>/dev/null; then say "轉送設好了，用 ./istock pair 看網址"
else say "還沒有轉送：看 istock-forward 的記錄；它沒有在跑的話，把整個專案停掉再啟動一次"; fi
# 一直等到 Tailscale 結束（自己結束或收到停止的訊號）；收到訊號時 wait 會先回來。
while kill -0 "$daemon" 2>/dev/null; do wait "$daemon"; done
finish
