# 容器的第一個程序（builder）：每 5 秒看一次有沒有新的要求，有才把打包的程式（$1）開起來。平常只有這支很小的 shell 在跑。
# 打包完就結束、由 Docker 重開：網路上來的套件留下的程序跟著不見，影響不到下一次。
set -u
child=""
stopping=""
trap 'stopping=1; [ -z "$child" ] || kill -TERM "$child" 2>/dev/null' TERM INT
run() {
  "$@" &
  child=$!
  [ -z "$stopping" ] || kill -TERM "$child" 2>/dev/null
  while kill -0 "$child" 2>/dev/null; do wait "$child"; done
  wait "$child"
  code=$?
  child=""
  return "$code"
}
# 不是一般的檔就當成沒做過：讀具名管道會一直等。
same() { [ -f /build/done.json ] && cmp -s /ask/build.json /build/done.json; }
while [ -z "$stopping" ]; do
  if [ -w /build ] && [ -s /ask/build.json ] && ! same; then
    run node --input-type=module -e "$1" || [ -n "$stopping" ] || { echo "[打包] 中途出錯，1 分鐘後再試"; run sleep 60; }
    exit 0
  else
    run sleep 5
  fi
done
exit 0
