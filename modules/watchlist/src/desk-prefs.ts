// 電腦版自選股的設定（docs/tasks/desktop-layout.md 第 3 段第 1、3 點、〈3.2〉）：排列（直式／橫式）、要顯示的欄位與 K 線上的備註，存在這台裝置上（localStorage），
// 每台裝置各記；手機不用這一份（手機的欄位照草稿 P04 固定）。同一頁開著的自選股面板一起換（onPrefs）。
// 讀不懂的那一項用預設，其他照用；格式帶版本號 v，比這一版新的不覆蓋（退回舊版再回新版時還在）。
// 這個檔在 Node 也要載得了：最上層不碰 DOM、不碰 localStorage。

export const PREFS_STORE = 'istock.watchlist.desktop';
export const PREFS_VERSION = 1;

/** v 是直式（左欄的清單），h 是橫式（每檔一欄、左右捲動）。 */
export type Arrange = 'v' | 'h';

export interface DeskPrefs {
  arrange: Arrange;
  /** 每列的走勢簡圖（電腦版預設不顯示：和左下的今日走勢重複；〈整體原則〉）。 */
  spark: boolean;
  /** 漲跌（點數）。 */
  diff: boolean;
  /** 成交量。 */
  volume: boolean;
  /** 版面給比較寬的一塊時（iPad 直放，PanelPlace.roomy）另外記的漲跌、成交量：沒選過就是顯示（草稿 P08），和平常寬度的開關互不影響。 */
  roomyDiff?: boolean;
  roomyVolume?: boolean;
  /** K 線標題下面的備註那一行（note-line.ts；預設顯示，草稿 P10）。 */
  note: boolean;
}

export const DEFAULT_PREFS: Readonly<DeskPrefs> = Object.freeze({ arrange: 'v', spark: false, diff: false, volume: false, note: true });

/** 讀存檔：沒有、讀不懂的用預設；newer 是比這一版新的格式（這次照讀得懂的用，但不覆蓋）。 */
export function readPrefs(raw: string | null): { prefs: DeskPrefs; newer: boolean } {
  const prefs: DeskPrefs = { ...DEFAULT_PREFS };
  if (raw === null) return { prefs, newer: false };
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return { prefs, newer: false }; }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return { prefs, newer: false };
  const o = v as Record<string, unknown>;
  if (o.arrange === 'v' || o.arrange === 'h') prefs.arrange = o.arrange;
  for (const k of ['spark', 'diff', 'volume', 'note'] as const) if (typeof o[k] === 'boolean') prefs[k] = o[k];
  for (const k of ['roomyDiff', 'roomyVolume'] as const) if (typeof o[k] === 'boolean') prefs[k] = o[k];
  const newer = typeof o.v === 'number' && o.v > PREFS_VERSION;
  return { prefs, newer };
}

export function writePrefs(prefs: DeskPrefs): string {
  return JSON.stringify({ v: PREFS_VERSION, arrange: prefs.arrange, spark: prefs.spark, diff: prefs.diff, volume: prefs.volume, note: prefs.note, roomyDiff: prefs.roomyDiff, roomyVolume: prefs.roomyVolume });
}

/** 這一塊現在要顯示的：比較寬的一塊用另外記的那兩個開關。 */
export function shownPrefs(prefs: DeskPrefs, roomy: boolean): DeskPrefs {
  return roomy ? { ...prefs, diff: prefs.roomyDiff ?? true, volume: prefs.roomyVolume ?? true } : prefs;
}

/** localStorage 的那兩個方法（測試換成記憶體的）。 */
export interface PrefsStore { getItem(key: string): string | null; setItem(key: string, value: string): void }

const listeners = new Set<(prefs: DeskPrefs) => void>();

/**
 * 這一頁改過的設定：存不進去（比這一版新的格式、localStorage 寫不了）時，同一頁之後建立的面板（換排法會重建）
 * 和下一次改都從這一份接著，不會讀回存檔的舊值又跳回去（第 3 段第 1 輪查核 S2）。只活在這一頁。
 */
const pageCopy = new WeakMap<PrefsStore, DeskPrefs>();
let noStoreCopy: DeskPrefs | undefined;

/** 讀這台裝置的設定（這一頁改過的優先；沒有 localStorage 時用預設）。 */
export function loadPrefs(store: PrefsStore | undefined): DeskPrefs {
  const copy = store ? pageCopy.get(store) : noStoreCopy;
  if (copy) return { ...copy };
  try { return readPrefs(store?.getItem(PREFS_STORE) ?? null).prefs; } catch { return { ...DEFAULT_PREFS }; }
}

/** 改一項：存起來（比這一版新的格式不覆蓋），同一頁的自選股面板一起換。 */
export function savePrefs(store: PrefsStore | undefined, change: Partial<DeskPrefs>): DeskPrefs {
  let current: { prefs: DeskPrefs; newer: boolean } = { prefs: { ...DEFAULT_PREFS }, newer: false };
  try { current = readPrefs(store?.getItem(PREFS_STORE) ?? null); } catch { /* 用預設 */ }
  const next = { ...loadPrefs(store), ...change };
  // 存得進去就照存檔（別的視窗之後改的也讀得到）；存不進去才留這一頁的一份（第 2 輪查核 S6）
  let stored = false;
  if (!current.newer && store) try { store.setItem(PREFS_STORE, writePrefs(next)); stored = true; } catch { /* 存不了：這次照樣換 */ }
  if (stored) { if (store) pageCopy.delete(store); } else if (store) pageCopy.set(store, next); else noStoreCopy = next;
  for (const l of [...listeners]) l(next);
  return next;
}

/** 設定變了（同一頁別的面板改的也算）；回傳的函式取消。 */
export function onPrefs(listener: (prefs: DeskPrefs) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
