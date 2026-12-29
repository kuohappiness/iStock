// 頂端一行右邊的連線狀態（docs/plans/ui-design.md〈手機版（談定的樣子）〉〈電腦版（談定的樣子）〉的頂端一行）：
// 手機和電腦寫法一樣（docs/tasks/desktop-layout.md DL-2-2），只差正常時電腦寫「即時連線」、手機寫「即時」（草稿 P04、P07）。
// 手機正常、休市時不顯示（只給讀螢幕念），連線有狀況才浮出來（使用者 2026-12-14）。
import type { ConnectionState } from '@istock/sdk';

export interface TopStatus { text: string; tone: 'ok' | 'quiet' | 'warn' | 'bad'; clock: boolean }

/**
 * 電腦版平常是小圓點加「即時連線」、不搶眼（手機平常不顯示），斷線一定要明顯（紅字）。clock 是要不要接著寫時間：
 * 只有連上伺服器、行情正常時寫，斷線時的時間是舊的、不寫。desktop 是電腦版（正常時寫「即時連線」）。
 * session：正在看的那一檔的市場現在是哪一段盤中（夜盤）；台股休市、它開著時寫這個，不寫「休市」（週五的夜盤開到週六早上）。
 */
export function topStatus(state: ConnectionState, desktop = false, session?: string): TopStatus {
  if (state.device === 'closed') return { text: '斷線 · 重新連線中', tone: 'bad', clock: false };
  if (state.device === 'connecting') return { text: '連線中', tone: 'warn', clock: false };
  // 不會自己好，不寫「重新連線中」；代碼給人照著查（docs/tasks/linux-host.md 3.2）。
  if (state.sourceBlocked) return { text: `行情沒有啟動 · ${state.sourceBlocked}`, tone: 'bad', clock: false };
  if (state.source === 'down' || state.market === 'sourceDown') return { text: '行情斷線 · 重新連線中', tone: 'bad', clock: false };
  if (state.source === 'reconnecting') return { text: '行情重連中', tone: 'warn', clock: false };
  if (state.market === 'closed' && session) return { text: session, tone: 'ok', clock: true };
  if (state.market === 'closed') return { text: '休市', tone: 'quiet', clock: true };
  if (state.market === 'unknown') return { text: '還沒有今天的成交', tone: 'quiet', clock: true };
  return { text: desktop ? '即時連線' : '即時', tone: 'ok', clock: true };
}
