// 控制面板上的時間與大小怎麼寫（ui.mjs、ui-pages.mjs 共用）；時間都是這台電腦的。
/** 換到一半沒做成、原本開著的也開不回去時接在原因後面（flows.mjs）；之後看到有一邊開著，畫面會把它收掉。 */
export const BOTH_OFF = '現在兩邊可能都關著';
/** 不知道有沒有做到一半的：那一邊的伺服器可能要先確認帳戶才會再收集。 */
export const CUT = new Set(['stopped', 'interrupted', 'unreachable']);
const pad = (n) => String(n).padStart(2, '0');
/** 「12-28」；不是今年的帶年份。 */
export function day(ms, now = Date.now()) {
  const d = new Date(ms);
  const short = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return d.getFullYear() === new Date(now).getFullYear() ? short : `${d.getFullYear()}-${short}`;
}
/** 「今天 08:12」、「12-28 21:14」。 */
export function moment(ms, now) {
  const d = new Date(ms);
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${d.toDateString() === new Date(now).toDateString() ? '今天' : day(ms, now)} ${clock}`;
}
/** 「42 MB」。 */
export const size = (bytes) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`);
