// 文字註記：點一下放下位置，接著打字（Enter 完成、Shift＋Enter 換行、Esc 取消）；最多 200 字。左邊一條色條、字描一圈底色（P11-O）。
import type { ToolDef } from './types.ts';

export const text: ToolDef = {
  kind: 'text',
  title: '文字',
  key: 'A',
  icon: 'M3 3 H13 M8 3 V14',
  points: 1,
  steps: ['點一下放下文字的位置'],
  style: { color: 'c2', width: 1, dash: 'solid' },
};
