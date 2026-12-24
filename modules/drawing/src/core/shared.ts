// 同一個 App 裡每張 K 線圖共用的（畫線第 4 段）：
// - 拖到一半的線（draft）：同一檔的兩張 K 線，一張拖、另一張同一格跟著動（設計 6.1）。拖的時候不送伺服器（backlog「拖動時每一步就是一則指令」），
//   放開才 store.update 一次。
// - 上一步、下一步：每檔各記最近 💡 100 步（設計 6.4），兩張圖看同一檔時共用。
// - 剪貼簿：Ctrl＋C 的那一條（可以貼到同一檔或另一檔）。
// 都只放記憶體：重新整理就清掉（不存線的文字）。
// - 右側價格關掉的線（每台裝置各自記，和到價提醒的線一樣放 localStorage、不同步）：只記線的編號。
import type { Drawing, InstrumentId } from '@istock/sdk';

const PRICE_OFF = 'istock.drawing.price-off';
const readPriceOff = (): string[] => {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(PRICE_OFF) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch { return []; }
};
let priceOff: Set<string> | undefined;
const priceListeners = new Set<() => void>();
/** 這條線的價格要不要標在右側的價格軸上。 */
export const priceShown = (id: string): boolean => !(priceOff ??= new Set(readPriceOff())).has(id);
/** 打開或收起這幾條的右側價格；alive 說這條線還在不在（刪掉的順便不記了）。 */
export function showPrices(ids: readonly string[], on: boolean, alive: (id: string) => boolean): void {
  const next = new Set(readPriceOff().filter((id) => alive(id)));
  for (const id of ids) if (on) next.delete(id); else next.add(id);
  priceOff = next;
  try { localStorage.setItem(PRICE_OFF, JSON.stringify([...next])); } catch { /* 存不了也照常 */ }
  for (const fn of [...priceListeners]) fn();
}
export const onPrices = (fn: () => void): (() => void) => { priceListeners.add(fn); return () => { priceListeners.delete(fn); }; };

export const HISTORY_LIMIT = 100;

type Listener = (id: string) => void;

const drafts = new Map<string, Drawing>();
const draftListeners = new Map<InstrumentId, Set<Listener>>();

/** 拖到一半的那一條（沒在拖是 undefined）。 */
export const draftOf = (id: string): Drawing | undefined => drafts.get(id);

/** 有拖到一半的那幾條（給整檔重算時套上）。 */
export function draftsFor(instrument: InstrumentId): Drawing[] {
  const out: Drawing[] = [];
  for (const d of drafts.values()) if (d.instrument === instrument) out.push(d);
  return out;
}

/** 換掉（或拿掉，drawing 為 undefined）一條拖到一半的：通知看這一檔的每張圖（同一個工作，下一格一起畫）。 */
export function setDraft(instrument: InstrumentId, id: string, drawing: Drawing | undefined): void {
  if (drawing) drafts.set(id, drawing); else drafts.delete(id);
  for (const fn of [...(draftListeners.get(instrument) ?? [])]) fn(id);
}

export function onDraft(instrument: InstrumentId, listener: Listener): () => void {
  let set = draftListeners.get(instrument);
  if (!set) { set = new Set(); draftListeners.set(instrument, set); }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!set.size) draftListeners.delete(instrument);
  };
}

/** 一步：幾條線各自從 before 變成 after（undefined 是沒有這一條）。 */
export interface Step { changes: { id: string; before: Drawing | undefined; after: Drawing | undefined }[] }

interface History { undo: Step[]; redo: Step[] }
const histories = new Map<InstrumentId, History>();
const historyOf = (instrument: InstrumentId): History => {
  let h = histories.get(instrument);
  if (!h) { h = { undo: [], redo: [] }; histories.set(instrument, h); }
  return h;
};

/** 做了一步（新的一步清掉下一步）。 */
export function pushStep(instrument: InstrumentId, step: Step): void {
  if (!step.changes.length) return;
  const h = historyOf(instrument);
  h.undo.push(step);
  if (h.undo.length > HISTORY_LIMIT) h.undo.splice(0, h.undo.length - HISTORY_LIMIT);
  h.redo.length = 0;
}

/** 拿出上一步（拿到的要做 before）；沒有是 undefined。 */
export function takeUndo(instrument: InstrumentId): Step | undefined {
  const h = historyOf(instrument);
  const step = h.undo.pop();
  if (step) h.redo.push(step);
  return step;
}

/** 拿出下一步（拿到的要做 after）。 */
export function takeRedo(instrument: InstrumentId): Step | undefined {
  const h = historyOf(instrument);
  const step = h.redo.pop();
  if (step) h.undo.push(step);
  return step;
}

export const historySize = (instrument: InstrumentId): { undo: number; redo: number } => {
  const h = histories.get(instrument);
  return { undo: h?.undo.length ?? 0, redo: h?.redo.length ?? 0 };
};

let clipboard: Drawing | undefined;
export const copyDrawing = (drawing: Drawing): void => { clipboard = structuredClone(drawing); };
export const clipboardDrawing = (): Drawing | undefined => (clipboard ? structuredClone(clipboard) : undefined);

/** 測試用：清掉全部。 */
export function resetShared(): void {
  drafts.clear();
  histories.clear();
  clipboard = undefined;
}
