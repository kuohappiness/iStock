// tools/leak-scan.mjs 給 TypeScript 看的型別：伺服器的 log 模組沿用同一套金鑰的樣式（docs/tasks/skeleton.md 3a 第 7 點）。
// 只宣告伺服器用到的部分。
export interface Finding { line: number; col: number; rule: string }
export function scanText(text: string, options?: { path?: string; kind?: 'file' | 'message' | 'path' | 'ref' | 'ident' }): Finding[];
