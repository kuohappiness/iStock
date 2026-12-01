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
