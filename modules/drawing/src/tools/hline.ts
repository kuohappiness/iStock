// 水平線：一個錨點。預設跟著 K 棒（錨點記時間，除權息時跟著那根 K 棒移動）；選取後可以改成固定價格（拿掉時間，D-014）。
import type { ToolDef } from './types.ts';

export const hline: ToolDef = {
  kind: 'hline',
  title: '水平線',
  key: 'H',
  icon: 'M1 8 H15 M7 7 h2 v2 h-2 z',
  points: 1,
  steps: ['點一下放下水平線'],
  style: { color: 'c4', width: 1, px: 0.5, dash: 'dash' },
};
