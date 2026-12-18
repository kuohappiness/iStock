// 買賣點標記（手動點的）：點在 K 棒下半是買、上半是賣（之後小工具列可以換）；三角形指著那個價位，旁邊一個「買 1」「賣 2」小框。
// 從成交紀錄自動標的是之後交易紀錄模組的另一層，不在這裡（docs/tasks/drawing.md〈不做〉）。
import type { ToolDef } from './types.ts';

export const mark: ToolDef = {
  kind: 'mark',
  title: '買賣點',
  key: 'S',
  icon: 'M8 2 L13 10 H3 Z M8 10 V15',
  points: 1,
  steps: ['點在 K 棒下半是買點、上半是賣點'],
  style: { color: 'up', width: 1, dash: 'solid' },
};
