// 畫線模組的底層（docs/tasks/drawing.md 第 1 段，D-014）：線的格式、交易分鐘軸、價格基準的換算、每種線的幾何與吸附。
// 都是純計算，裝置（畫線模組）與伺服器（之後的碰線提醒）共用同一份，看到的和提醒的不會差一點點。
export * from './format.ts';
export * from './trading-minutes.ts';
export * from './basis.ts';
export * from './slots.ts';
export * from './snap.ts';
export * from './geometry.ts';
