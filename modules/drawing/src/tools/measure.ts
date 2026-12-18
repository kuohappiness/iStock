// 量尺：起點、終點兩下（或沒選工具時按住 Shift 拖一下），畫成尺寸標註：漲跌、漲跌幅、幾根、幾天（日曆天）。
// 平常是臨時的，下一次點圖就消失；按小工具列的「釘住」才存成一條線、同步到每台（使用者 2026-12-18）。
import type { ToolDef } from './types.ts';

export const measure: ToolDef = {
  kind: 'measure',
  title: '量尺',
  key: 'M',
  icon: 'M2 2 V14 H14 M1 3 L3 1 M13 15 L15 13',
  points: 2,
  steps: ['點一下放下起點', '點一下放下終點'],
  style: { color: 'accent', width: 1, dash: 'solid' },
};
