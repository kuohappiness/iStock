# 容器的第一個程序（istock）：先挑要用哪一版（$1 是挑版本的程式），再把那一版的管家開起來。
# 收到停止的訊號就轉給正在跑的那一個、等它做完；沒人管的孤兒程序由 bash 收掉。管家結束，整個容器就結束，由 Docker 重開。
set -u
child=""
stopping=""
watching=""
launch=""
trap 'stopping=1; [ -z "$child" ] || kill -TERM "$child" 2>/dev/null' TERM INT
# 還沒確定開得好的新版（launch.json 裡有 unproven）：在試的時候（有 trial）10 分鐘內沒說開好了，就當它停住了，結束它：下一次開會再試，或換回上一版。
# 數圈數（一圈 2 秒），不看時鐘：開機時校時會跳。用 read 等，不用 sleep：多出來的程序會被管家當成伺服器留下的清掉。
watch() {
  left=300
  while kill -0 "$child" 2>/dev/null; do
    read -r -t 2 -u 9 _
    { read -r launch < /app/launch.json; } 2>/dev/null
    case "$launch" in *'"unproven"'*) ;; *) return ;; esac
    # 伺服器關著，還沒開始試：開的時候才算。
    case "$launch" in *'"trial"'*) ;; *) left=300 ;; esac
    left=$((left - 1))
    [ "$left" -gt 0 ] || break
  done
  kill -0 "$child" 2>/dev/null || return
  echo "[啟動] 新版 10 分鐘內沒有開好，結束它"
  # 不用 TERM：那是使用者要停，不算它開不好。
  kill -USR2 "$child" 2>/dev/null
  left=50
  while kill -0 "$child" 2>/dev/null && [ "$left" -gt 0 ]; do read -r -t 2 -u 9 _; left=$((left - 1)); done
  kill -KILL "$child" 2>/dev/null
}
run() {
  [ -z "$stopping" ] || return 143
  "$@" &
  child=$!
  # 剛好在這兩行之間收到停止的話，上面的 trap 還不知道要轉給誰。
  [ -z "$stopping" ] || kill -TERM "$child" 2>/dev/null
  [ -z "$watching" ] || watch
  # 收到訊號時 wait 會先回來，程序不一定結束了。
  while kill -0 "$child" 2>/dev/null; do wait "$child"; done
  wait "$child"
  code=$?
  child=""
  return "$code"
}
rm -f /tmp/istock-version
run node --input-type=module -e "$1" || exit $?
version=$(cat /tmp/istock-version) || exit 1
[ -p /tmp/istock-wait ] || mkfifo /tmp/istock-wait || exit 1
exec 9<> /tmp/istock-wait
watching=1
# 把轉好的程式存起來重用，管家的記憶體少一半（第二次啟動起）。
NODE_COMPILE_CACHE=/app/cache/manager run node --max-semi-space-size=2 "/app/versions/$version/apps/server/src/platform/linux/manager/main.ts" \
  --app /app --data /data --keys /keys --sockets /run/istock --serve-status /serve-status --ask /ask --build /build --version "$version"
code=$?
# 管家自己壞掉、不是被叫停：記下是哪一版。還沒確定開得好的新版壞三次，挑版本的程式就換回上一版。
[ "$code" -eq 0 ] || [ -n "$stopping" ] || echo "$version" >> /app/crashes
exit "$code"
