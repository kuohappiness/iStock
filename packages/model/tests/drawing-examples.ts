// 畫線格式的範例清單（使用者資料：每一種線都有一份合格的例子）。格式的往返與冪等測試對清單裡每一份都跑；
// 第 2 段把線存進 userdata 時，伺服器的範例清單也從這裡拿，之後加的例子自動受保護（code-quality〈寫規格〉）。
// 代號、文字都是自編的；時間是 2026 年 3 月的台北時間，價格是 ×100 的整數（還原換回來的可以有小數）。
import type { Drawing } from '@istock/model/drawing';

const T = (day: number, h: number, m = 0) => Date.UTC(2026, 2, day, h - 8, m) * 1000;

const base = {
  type: 'annotation', v: 0, instrument: 'SIM:9101', basis: 'raw',
  style: { color: 'c1', width: 1, dash: 'solid' }, intervals: 'all', locked: false, hidden: false, revision: 0, updatedAt: T(6, 14),
} as const;

export const DRAWING_EXAMPLES: readonly Drawing[] = [
  { ...base, id: 'ex-trend-0001', kind: 'trend', points: [{ t: T(2, 10), p: 10000 }, { t: T(4, 12), p: 10600 }], style: { color: 'c3', width: 1, dash: 'solid', extend: 'right' } },
  { ...base, id: 'ex-trend-adj1', kind: 'trend', basis: 'adjusted', points: [{ t: T(2, 11, 15), p: 9876.543210987, snap: { at: 'low', span: '1d' } }, { t: T(5, 11, 15), p: 10234.5 }] },
  { ...base, id: 'ex-hline-0001', kind: 'hline', points: [{ t: T(3, 11, 15), p: 60000, snap: { at: 'high', span: '1d' } }], text: '自編的壓力線', basis: 'adjusted' },
  { ...base, id: 'ex-hline-fix1', kind: 'hline', points: [{ p: 55000 }], text: '停損', style: { color: 'down', width: 2, dash: 'dash' } },
  { ...base, id: 'ex-hline-thin', kind: 'hline', points: [{ p: 54000 }], style: { color: 'c8', width: 1, px: 0.5, dash: 'dash' } },
  { ...base, id: 'ex-ray-000001', kind: 'ray', points: [{ t: T(4, 9, 30), p: 10100 }, { t: T(2, 9, 30), p: 9900 }] },
  { ...base, id: 'ex-channel-01', kind: 'channel', points: [{ t: T(2, 10), p: 10000 }, { t: T(5, 10), p: 10300 }, { t: T(3, 10), p: 10500 }], style: { color: 'c5', width: 1, dash: 'solid', extend: 'both' } },
  { ...base, id: 'ex-rect-00001', kind: 'rect', points: [{ t: T(2, 9), p: 9800 }, { t: T(5, 13), p: 10400 }], style: { color: 'accent', width: 1, dash: 'dot', extend: 'right' }, intervals: ['1d', '1w'] },
  { ...base, id: 'ex-text-00001', kind: 'text', points: [{ t: T(3, 12), p: 10700 }], text: '第一行\n第二行 😀' },
  { ...base, id: 'ex-measure-01', kind: 'measure', points: [{ t: T(2, 9, 1), p: 10000 }, { t: T(6, 13, 29), p: 10900 }], locked: true },
  { ...base, id: 'ex-mark-buy01', kind: 'mark', points: [{ t: T(3, 10, 5), p: 10150 }], side: 'buy', hidden: true, revision: 7 },
  { ...base, id: 'ex-mark-sell1', kind: 'mark', points: [{ t: T(5, 13, 20), p: 10450 }], side: 'sell', text: '自編的賣點', intervals: ['5m'] },
];
