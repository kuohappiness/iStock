// 矩形：對角兩點，框起一段時間與價格，淡淡填色；可以往右延伸到最新。
import type { ToolDef } from './types.ts';

export const rect: ToolDef = {
  kind: 'rect',
  title: '矩形',
  key: 'B',
  icon: 'M2 4 H14 V12 H2 Z',
  points: 2,
  steps: ['點一下放下一角', '點一下放下對角'],
  style: { color: 'c4', width: 1, px: 0.5, dash: 'solid' },
  extendable: true,
};
