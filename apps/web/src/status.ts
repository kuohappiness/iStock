// 上方狀態列的字（docs/tasks/skeleton.md 5a 第 2 點）：裝置與伺服器的連線、來源的狀態、市場的狀態，一直顯示。
import type { ConnectionState } from '@istock/sdk';

export interface StatusItem { kind: 'device' | 'source' | 'market'; text: string; tone: 'ok' | 'warn' | 'bad' }

export function connectionText(state: ConnectionState): StatusItem[] {
  const out: StatusItem[] = [];
  if (state.device === 'open') out.push({ kind: 'device', text: '已連線', tone: 'ok' });
  else if (state.device === 'connecting') out.push({ kind: 'device', text: '連線中', tone: 'warn' });
  else out.push({ kind: 'device', text: '連不上伺服器', tone: 'bad' });
  if (state.device === 'open') {
    if (state.source === 'down' || state.market === 'sourceDown') out.push({ kind: 'source', text: '行情來源斷線', tone: 'bad' });
    else if (state.source === 'reconnecting') out.push({ kind: 'source', text: '行情來源重連中', tone: 'warn' });
    else out.push({ kind: 'source', text: '行情來源正常', tone: 'ok' });
    if (state.market === 'closed') out.push({ kind: 'market', text: '休市', tone: 'warn' });
    else if (state.market === 'unknown') out.push({ kind: 'market', text: '還沒有今天的成交', tone: 'warn' });
  }
  return out;
}

/**
 * 手機頂端一行右邊的連線狀態（docs/plans/ui-design.md〈手機版（談定的樣子）〉頂端一行）：平常是小圓點加「即時」、不搶眼，
 * 斷線一定要明顯（紅字）。clock 是要不要接著寫時間：只有連上伺服器、行情正常時寫，斷線時的時間是舊的、不寫。
 */
export function phoneStatus(state: ConnectionState): { text: string; tone: 'ok' | 'quiet' | 'warn' | 'bad'; clock: boolean } {
  if (state.device === 'closed') return { text: '斷線 · 重新連線中', tone: 'bad', clock: false };
  if (state.device === 'connecting') return { text: '連線中', tone: 'warn', clock: false };
  if (state.source === 'down' || state.market === 'sourceDown') return { text: '行情斷線 · 重新連線中', tone: 'bad', clock: false };
  if (state.source === 'reconnecting') return { text: '行情重連中', tone: 'warn', clock: false };
  if (state.market === 'closed') return { text: '休市', tone: 'quiet', clock: true };
  if (state.market === 'unknown') return { text: '還沒有今天的成交', tone: 'quiet', clock: true };
  return { text: '即時', tone: 'ok', clock: true };
}
