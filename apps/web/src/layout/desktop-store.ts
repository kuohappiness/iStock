// 電腦版版面的存檔格式（docs/tasks/desktop-layout.md 第 1 段第 6 點、〈3.2〉）：存在這台裝置的 localStorage，
// 外面包一層帶格式版本的物件 { v, dock }，dock 是 dockview 的 toJSON()。
// - 骨架版存的（沒有版本欄、直接是 dockview 的 JSON，含連動群組 B）與讀不懂的：換成新的預設版面一次，存成新格式。
// - 比這一版新的格式（新版用過、又退回這一版）：這次用預設版面，但不覆蓋那一份，回到新版時還在。
// 鎖定與否不存：每次打開都是鎖定的。
export const LAYOUT_STORE = 'istock.layout.desktop';
export const LAYOUT_VERSION = 2;

export type StoredLayout =
  | { kind: 'none' }
  | { kind: 'current'; dock: object }
  | { kind: 'old' }
  | { kind: 'newer' };

export function readLayout(raw: string | null): StoredLayout {
  if (raw === null) return { kind: 'none' };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { kind: 'old' }; }
  if (typeof parsed !== 'object' || parsed === null) return { kind: 'old' };
  const { v, dock } = parsed as { v?: unknown; dock?: unknown };
  if (typeof v !== 'number' || !Number.isInteger(v) || v < LAYOUT_VERSION) return { kind: 'old' };
  if (v > LAYOUT_VERSION) return { kind: 'newer' };
  return typeof dock === 'object' && dock !== null && !Array.isArray(dock) ? { kind: 'current', dock } : { kind: 'old' };
}

export function writeLayout(dock: object): string {
  return JSON.stringify({ v: LAYOUT_VERSION, dock });
}

/** 預設左欄的寬度：1536 寬時 256 px，畫面窄的照比例縮（iPad 先照電腦版排，見〈2. 範圍〉），最窄 200。 */
export function defaultSideWidth(width: number): number {
  return Math.max(200, Math.min(256, Math.round((width * 256) / 1536)));
}
