// 群組摘要（docs/tasks/watchlist-editing.md 第 4 段第 4 點）：一組裡上漲、下跌、平盤各幾檔與平均幅度。
// 手機在「自選股 ▾」打開的群組清單裡每組一行；電腦放哪裡等電腦版設計談定。
// - 漲跌照成交價和參考價比（SDK 的 change()，和每一列的漲跌色同一個算法）；平均幅度是有算到的那幾檔的幅度相加除以檔數。
// - 💡 還沒有成交價或參考價的（今天還沒成交、剛上市、商品清單還沒到）不算進任何一邊，也不算進平均，另外寫「N 檔沒有成交」。
// - 這台沒收即時成交的（Quote.realtime 是 false：裝置只訂正在看的那一組，別組的價格是 30 分鐘一次的快照）照樣算，
//   另外寫「N 檔是快照」，看得出這一行有一部分不是即時的（獨立查核第 1 輪 4）。
// - 試撮的價格照算：和那一列寫的幅度一樣（摘要的數字要和列上的對得起來）。
// 這個檔在 Node 也要載得了：不碰 DOM。
import { change, formatPct } from '@istock/sdk';
import type { InstrumentId, Quote } from '@istock/sdk';

export interface GroupSummary {
  up: number;
  down: number;
  flat: number;
  /** 還沒有成交價或參考價、沒算進去的檔數。 */
  none: number;
  /** 算進去的裡面，價格是快照（這台沒收它的即時成交）的檔數。 */
  snapshot: number;
  /** 平均幅度（百分比，1.23 是 +1.23%，和 change() 的 pct 一樣）；一檔都沒算到是 undefined。 */
  avgPct: number | undefined;
}

export function groupSummary(ids: readonly InstrumentId[], quote: (id: InstrumentId) => Quote | undefined): GroupSummary {
  const s: GroupSummary = { up: 0, down: 0, flat: 0, none: 0, snapshot: 0, avgPct: undefined };
  let sum = 0;
  for (const id of ids) {
    const q = quote(id);
    const c = change(q?.last, q?.referencePrice);
    if (!c) { s.none++; continue; }
    s[c.direction]++;
    sum += c.pct;
    if (q?.realtime === false) s.snapshot++;
  }
  const counted = s.up + s.down + s.flat;
  if (counted) s.avgPct = sum / counted;
  return s;
}

/** 寫給人看的一行：「漲 3・跌 2・平 1・平均 +0.85%」；空的群組是空字串。 */
export function summaryText(s: GroupSummary): string {
  const counted = s.up + s.down + s.flat;
  if (!counted && !s.none) return '';
  const parts = [`漲 ${s.up}`, `跌 ${s.down}`, `平 ${s.flat}`];
  if (s.avgPct !== undefined) parts.push(`平均 ${formatPct(s.avgPct)}`);
  if (s.none) parts.push(`${s.none} 檔沒有成交`);
  if (s.snapshot) parts.push(`${s.snapshot} 檔是快照`);
  return parts.join('・');
}

/** 平均幅度的方向（摘要那一行的顏色）。 */
export const summaryDirection = (s: GroupSummary): 'up' | 'down' | 'flat' => (s.avgPct === undefined || s.avgPct === 0 ? 'flat' : s.avgPct > 0 ? 'up' : 'down');
