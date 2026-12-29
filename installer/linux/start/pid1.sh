# 容器的第一個程序（istock）：先挑要用哪一版（$1 是挑版本的程式），再把那一版的管家開起來。
# 收到停止的訊號就轉給正在跑的那一個、等它做完；沒人管的孤兒程序由 bash 收掉。管家結束，整個容器就結束，由 Docker 重開。
set -u
child=""
stopping=""
trap 'stopping=1; [ -z "$child" ] || kill -TERM "$child" 2>/dev/null' TERM INT
run() {
  [ -z "$stopping" ] || return 143
  "$@" &
  child=$!
  # 剛好在這兩行之間收到停止的話，上面的 trap 還不知道要轉給誰。
  [ -z "$stopping" ] || kill -TERM "$child" 2>/dev/null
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
# 把轉好的程式存起來重用，管家的記憶體少一半（第二次啟動起）。
NODE_COMPILE_CACHE=/app/cache/manager run node --max-semi-space-size=2 "/app/versions/$version/apps/server/src/platform/linux/manager/main.ts" \
  --app /app --data /data --keys /keys --sockets /run/istock --serve-status /serve-status --ask /ask --build /build --version "$version"
exit $?
