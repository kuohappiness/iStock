// 平行通道：前兩點是底線，第三點定另一條平行線的位置；兩條之間淡淡填色，中間一條虛線（P11-O）。
import type { ToolDef } from './types.ts';

export const channel: ToolDef = {
  kind: 'channel',
  title: '平行通道',
  key: 'C',
  icon: 'M1 11 L11 1 M5 15 L15 5',
  points: 3,
  steps: ['點一下放下底線的起點', '點一下放下底線的終點', '點一下定通道的寬'],
  style: { color: 'c5', width: 1, px: 0.5, dash: 'solid' },
  extendable: true,
};
