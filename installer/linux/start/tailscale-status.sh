# 健康檢查，也是伺服器看得到的唯一一份 Tailscale 狀態：問一次現在轉送到哪裡，寫成檔。
# 先寫暫存檔再改名，讀的那邊不會讀到寫一半的。查不到就把錯誤寫進 .err，伺服器會停止開放。
folder=/serve-status
new="$folder/.new.$$"
if timeout 20 tailscale --socket=/control/tailscaled.sock serve status --json >"$new" 2>"$new.err"; then
  mv "$new" "$folder/serve-status.json"
  rm -f "$new.err" "$folder/serve-status.err"
  exit 0
fi
rm -f "$new"
mv "$new.err" "$folder/serve-status.err"
exit 1
