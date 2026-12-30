// istock-admin tiingo-status、tiingo-check 印出來的樣子：只有日期、筆數與一不一樣，不印價格。
import { microsToLocalText, parseInstrumentId } from '@istock/model';
import type { TiingoStatus } from './tiingo.ts';
import type { TiingoCheck } from './tiingo-check.ts';

const KEYS: Record<TiingoStatus['key'], string> = {
  ok: '有', noKey: '沒有：先用 set-secret tiingo.api-key 存', badKey: 'Tiingo 說不對：重新存一次（存了馬上再試，不然隔一天才再試）', // leak-ok: 保管處裡的名稱，不是金鑰
};
const SESSIONS: Readonly<Record<string, string>> = { overnight: '夜盤', pre: '盤前', regular: '正規盤', post: '盤後' };
const offText = (c: { days: number; off: number }) => `比了 ${c.days} 天，差超過 0.1% 的 ${c.off} 天`;

export function tiingoStatusLines(s: TiingoStatus): string[] {
  return [
    `金鑰：${KEYS[s.key]}`,
    `有在看的美股：${s.watched} 檔｜有多年日 K 的 ${s.withHistory} 檔｜還在等的 ${s.waiting} 檔｜上次沒查成、晚點再試的 ${s.failed} 檔｜要補到 ${s.target}`,
    ...(s.notFound.length ? [`Tiingo 沒有這個代號：${s.notFound.map((id) => parseInstrumentId(id).symbol).join('、')}`] : []),
    `現在：${s.running ? '正在查' : s.pausedUntil ? `停到台北 ${microsToLocalText(s.pausedUntil, 'TWSE').slice(0, 16).replace('T', ' ')}` : '沒有在查'}`,
    `用了：這一小時 ${s.used.hour} 次、24 小時 ${s.used.day} 次、31 天 ${s.used.symbols} 檔與 ${Math.ceil(s.used.bytes / 1e6)} MB｜從頭到現在 ${s.used.total} 次`,
    `看不懂或不合理、沒存的列：${s.bad}`,
    `還原的收盤和 Tiingo 還原的比：${offText(s.adjusted)}`,
    `永豐合的日 K 換成 Tiingo 的時候，收盤：${offText(s.closes)}`,
  ];
}

export function tiingoCheckLines(c: TiingoCheck): string[] {
  const symbol = parseInstrumentId(c.instrument).symbol;
  if (!c.daily.bars) return [`${symbol}：還沒有 Tiingo 的日 K`];
  return [
    `${symbol} 的日 K：${c.daily.from}～${c.daily.to}，${c.daily.bars} 根｜最近一年缺的交易日：${c.daily.missing.length ? c.daily.missing.join('、') : '沒有'}（休市日的表沒有去年的，去年的假日會列出來）`,
    `配息 ${c.actions.dividend} 筆、分割 ${c.actions.split} 筆`,
    `還原的收盤和 Tiingo 還原的比：${c.adjusted ? offText(c.adjusted) : '沒有紀錄'}`,
    `永豐的 1 分 K 合的收盤和 Tiingo 的比：${offText(c.minute)}、完全一樣的 ${c.minute.same} 天`,
    '最近幾天的 1 分 K（core 是伺服器自己合成的，sinopac 是永豐補過的；括號裡是短碼，補過之後會變）：',
    ...c.sessions.map((d) => `  ${d.day}｜${d.sessions.map((s) => `${SESSIONS[s.id] ?? s.id} ${Object.entries(s.sources).map(([source, n]) => `${source} ${n} 根`).join('、') || '沒有'}（${s.digest}）`).join('｜')}`),
  ];
}
