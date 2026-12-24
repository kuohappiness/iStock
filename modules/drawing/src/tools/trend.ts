// 趨勢線：兩個錨點連成一段，可以往左、往右延伸（style.extend）。
import type { ToolDef } from './types.ts';

export const trend: ToolDef = {
  kind: 'trend',
  title: '趨勢線',
  key: 'T',
  icon: 'M3 13 L13 3 M2 14 h2 v-2 h-2 z M12 4 h2 v-2 h-2 z',
  points: 2,
  steps: ['點一下放下起點', '點一下放下終點'],
  style: { color: 'c1', width: 1, px: 0.5, dash: 'solid' },
  extendable: true,
};
