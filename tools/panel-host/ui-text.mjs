// 控制面板上的時間與大小怎麼寫（ui.mjs、ui-pages.mjs 共用）；時間都是這台電腦的。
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
