// 射線：從第一個錨點經過第二個錨點，一直往第二點那一邊延伸。
import type { ToolDef } from './types.ts';

export const ray: ToolDef = {
  kind: 'ray',
  title: '射線',
  key: 'R',
  icon: 'M3 13 L15 1 M2 14 h2 v-2 h-2 z',
  points: 2,
  steps: ['點一下放下起點', '點一下定方向'],
  style: { color: 'c1', width: 1, px: 0.5, dash: 'solid' },
};
