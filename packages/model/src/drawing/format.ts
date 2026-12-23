// 使用者畫的線（核心格式 2.9 的 annotation，D-014 第 2 點，docs/plans/drawing.md 4.5）：型別與檢查。
// 是使用者的資料（品質規範的高風險範圍「使用者資料的格式」）：之後只加選填的欄位、不刪不改（核心格式 1.7）。
// - 錨點存真實的時間（epoch 微秒）與原始價格（×10^priceDecimals，可以有小數：從還原價換回來的不一定落在升降單位上）。
// - basis 是畫在哪一種圖上；固定價格的水平線沒有錨點時間（價格就是原始價格，每一種圖都畫在同一個價位）。
// - 顏色存主題的顏色編號，不存色碼；text 是個人的資料：檢查的結果只回原因的代碼，不帶任何內容，呼叫的人也不把線寫進 log。
// - 檢查不複製物件：不認得的欄位（之後的版本加的）原樣留著，舊裝置收到、存回去也不會刪掉。
import { minutesOf } from '../bars.ts';
import { isValidInstrument } from '../time.ts';
import type { InstrumentId, Micros } from '../types.ts';

export const DRAWING_KINDS = ['trend', 'hline', 'ray', 'channel', 'rect', 'text', 'measure', 'mark'] as const;
/** 趨勢線、水平線、射線、平行通道、矩形、文字註記、量尺（釘住的）、買賣點標記。 */
export type DrawingKind = (typeof DRAWING_KINDS)[number];

/** 每種線要幾個錨點：水平線 1、趨勢線 2、通道 3（前兩點是底線，第三點定平行線的位置）。 */
export const DRAWING_POINTS: Readonly<Record<DrawingKind, number>> = { trend: 2, hline: 1, ray: 2, channel: 3, rect: 2, text: 1, measure: 2, mark: 1 };

export const PRICE_BASES = ['raw', 'adjusted', 'futures-continuous'] as const;
/** 線畫在哪一種圖上：原始、還原權息、期貨連續月（D-010 的換月調平）。 */
export type PriceBasis = (typeof PRICE_BASES)[number];

export const SNAP_AT = ['open', 'high', 'low', 'close'] as const;
export type SnapAt = (typeof SNAP_AT)[number];

/**
 * 吸附：這個錨點是「span 那個週期裡、包含 t 的那一根的 at」（D-014：記住是哪一天的最高或最低）。
 * span 是畫的時候那張圖的週期，例如 1d：在日 K 吸到最高價，換到 5 分 K 時落在當天最高的那一根（drawing/snap.ts）。
 */
export interface DrawingSnap { at: SnapAt; span: string }

export interface DrawingPoint {
  /** 時間點（epoch 微秒）。只有固定價格的水平線沒有。 */
  t?: Micros;
  /** 原始價格（×10^priceDecimals，可以有小數）。 */
  p: number;
  snap?: DrawingSnap;
}

export const DRAWING_DASHES = ['solid', 'dash', 'dot'] as const;
export const DRAWING_EXTENDS = ['none', 'left', 'right', 'both'] as const;
export type DrawingDash = (typeof DRAWING_DASHES)[number];
export type DrawingExtend = (typeof DRAWING_EXTENDS)[number];

/**
 * 顏色：主題的第幾號畫線顏色（c1、c2…，💡 第 5 段照 P11-O 在主題裡定幾號），或上漲色、下跌色、重點色。
 * 號碼收到 c99：之後主題多幾號，舊裝置收到不認得的號碼也不會擋掉那條線（畫的時候超過主題的號碼就輪回去）。
 */
export type DrawingColor = `c${number}` | 'up' | 'down' | 'accent';
const COLOR = /^(?:c[1-9]\d?|up|down|accent)$/;

export interface DrawingStyle {
  color: DrawingColor;
  /** 線的粗細（畫面的點）：1～4 的整數。比整數細的另外寫 px，這裡放進位後的整數（舊裝置照它畫）。 */
  width: number;
  /** 實際的粗細（0 < px ≤ 4，可以有小數，例如 0.5）；進位後和 width 不同時不算數（舊裝置改過 width，照 width 畫）。 */
  px?: number;
  dash: DrawingDash;
  /** 往哪邊延伸（趨勢線、通道；矩形只看 right）；不寫是 none。射線本來就往第二點那邊延伸，水平線本來就是整條。 */
  extend?: DrawingExtend;
}

/** 粗細能選的幾種（畫線與 K 線圖上的均線共用；畫面的點）。 */
export const STROKES = [0.5, 1, 1.5, 2, 3, 4] as const;
/** 這條線畫多粗。 */
export const strokeOf = (style: Pick<DrawingStyle, 'width' | 'px'>): number => (style.px !== undefined && Math.ceil(style.px) === style.width ? style.px : style.width);
/** 換粗細：整數只寫 width，有小數的加寫 px。 */
export function withStroke(style: DrawingStyle, stroke: number): DrawingStyle {
  const { px: _px, ...rest } = style;
  const width = Math.ceil(stroke);
  return width === stroke ? { ...rest, width } : { ...rest, width, px: stroke };
}

export interface Drawing {
  type: 'annotation';
  /** 格式版本：第 1 版是 0（核心格式 1.7）。 */
  v: 0;
  /** 裝置產生的編號（離線也能先建）：英數、_ 與 -，8～64 字。 */
  id: string;
  instrument: InstrumentId;
  kind: DrawingKind;
  basis: PriceBasis;
  points: DrawingPoint[];
  style: DrawingStyle;
  /** 線上的字（文字註記必填）：最多 200 字，可以換行；個人的資料，不寫進 log。 */
  text?: string;
  /** 買賣點標記的買或賣（mark 必填）。 */
  side?: 'buy' | 'sell';
  /** 哪些週期顯示：all 是每個週期都顯示（整條短於 MIN_DRAW_PX 的不畫），或自己勾的週期。 */
  intervals: 'all' | string[];
  locked: boolean;
  hidden: boolean;
  /** 這條線的版本（伺服器每改一次加 1，後到的算數）。 */
  revision: number;
  /** 最後修改的時間點（epoch 微秒）。 */
  updatedAt: Micros;
}

/** 💡 上限：文字 200 字（code point）；整條線寫成 JSON 最多 4 KB（擋住塞了很大的未知欄位）；自己勾的週期最多 12 個。 */
export const DRAWING_LIMITS = { textLength: 200, jsonBytes: 4096, intervals: 12 } as const;
/** 時間點的上限：2^52 微秒（約 2112 年），比這個大的不是合理的時間。 */
const MAX_TIME = 2 ** 52;
/** 💡 週期是 all 的線，在某個週期整條短於這麼多個點（CSS 像素）就不畫（docs/plans/drawing.md 4.5）。 */
export const MIN_DRAW_PX = 8;

export type DrawingRejectCode =
  | 'badShape' | 'badType' | 'badVersion' | 'badId' | 'badInstrument' | 'unknownKind' | 'unknownBasis'
  | 'badPoints' | 'badTime' | 'badPrice' | 'badSnap' | 'badStyle' | 'badColor' | 'badText' | 'textTooLong'
  | 'badSide' | 'badIntervals' | 'badFlags' | 'badRevision' | 'tooLarge';

export type DrawingCheck = { ok: true; drawing: Drawing } | { ok: false; code: DrawingRejectCode };

const ID = /^[A-Za-z0-9_-]{8,64}$/;
/** 文字裡不收的控制字元（換行 \n 可以）。 */
const TEXT_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isTime = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) < MAX_TIME;
const isPrice = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0 && value < MAX_TIME;
const oneOf = <T extends string>(list: readonly T[], value: unknown): value is T => typeof value === 'string' && (list as readonly string[]).includes(value);

/** 圖上用的週期（分 K 1～240 分鐘、1d、1w、1mo）。 */
export const isChartInterval = (value: unknown): value is string =>
  typeof value === 'string' && (value === '1d' || value === '1w' || value === '1mo' || minutesOf(value) !== undefined);

/** 字數：照 Unicode 的字（code point），一個中文字、一個英文字母都是 1（和自選股的備註一樣）。 */
export const drawingTextLength = (text: string): number => [...text].length;

/** 檢查樣子（顏色、粗細、線型、延伸）：合格回 undefined。 */
export function checkStyle(style: unknown): 'badStyle' | 'badColor' | undefined {
  if (!isRecord(style)) return 'badStyle';
  if (typeof style.color !== 'string' || !COLOR.test(style.color)) return 'badColor';
  if (!Number.isInteger(style.width) || (style.width as number) < 1 || (style.width as number) > 4) return 'badStyle';
  if (style.px !== undefined && !(typeof style.px === 'number' && style.px > 0 && style.px <= 4)) return 'badStyle';
  if (!oneOf(DRAWING_DASHES, style.dash)) return 'badStyle';
  if (style.extend !== undefined && !oneOf(DRAWING_EXTENDS, style.extend)) return 'badStyle';
  return undefined;
}

/**
 * 檢查一條線（伺服器收指令、裝置收推播與從裝置的存檔讀出來時都用）：合格回 { ok: true, drawing }，drawing 就是傳進來的那個物件
 * （不複製，不認得的欄位留著）；不合格回原因的代碼。
 */
export function checkDrawing(value: unknown): DrawingCheck {
  const fail = (code: DrawingRejectCode): DrawingCheck => ({ ok: false, code });
  if (!isRecord(value)) return fail('badShape');
  if (value.type !== 'annotation') return fail('badType');
  if (value.v !== 0) return fail('badVersion');
  if (typeof value.id !== 'string' || !ID.test(value.id)) return fail('badId');
  if (!isValidInstrument(value.instrument)) return fail('badInstrument');
  if (!oneOf(DRAWING_KINDS, value.kind)) return fail('unknownKind');
  if (!oneOf(PRICE_BASES, value.basis)) return fail('unknownBasis');
  const kind = value.kind;
  const points = value.points;
  if (!Array.isArray(points) || points.length !== DRAWING_POINTS[kind]) return fail('badPoints');
  for (const point of points) {
    if (!isRecord(point)) return fail('badPoints');
    if (point.t === undefined) {
      // 只有固定價格的水平線沒有時間；沒有時間就不能吸附
      if (kind !== 'hline' || point.snap !== undefined) return fail('badTime');
    } else if (!isTime(point.t)) return fail('badTime');
    if (!isPrice(point.p)) return fail('badPrice');
    if (point.snap !== undefined && (!isRecord(point.snap) || !oneOf(SNAP_AT, point.snap.at) || !isChartInterval(point.snap.span))) return fail('badSnap');
  }
  const style = checkStyle(value.style);
  if (style) return fail(style);
  if (value.text !== undefined) {
    const text = value.text;
    if (typeof text !== 'string' || !text.isWellFormed() || TEXT_CONTROL.test(text)) return fail('badText');
    // 很長的字串不必一個字一個字數（一個字最多佔 2 個 UTF-16 單位）
    if (text.length > DRAWING_LIMITS.textLength * 2 || drawingTextLength(text) > DRAWING_LIMITS.textLength) return fail('textTooLong');
  }
  if (kind === 'text' && (typeof value.text !== 'string' || value.text.trim() === '')) return fail('badText');
  if (value.side !== undefined && value.side !== 'buy' && value.side !== 'sell') return fail('badSide');
  if (kind === 'mark' && value.side === undefined) return fail('badSide');
  const intervals = value.intervals;
  if (intervals !== 'all') {
    if (!Array.isArray(intervals) || intervals.length === 0 || intervals.length > DRAWING_LIMITS.intervals) return fail('badIntervals');
    if (!intervals.every(isChartInterval) || new Set(intervals).size !== intervals.length) return fail('badIntervals');
  }
  if (typeof value.locked !== 'boolean' || typeof value.hidden !== 'boolean') return fail('badFlags');
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 0) return fail('badRevision');
  if (!isTime(value.updatedAt)) return fail('badRevision');
  let json: string;
  try { json = JSON.stringify(value); } catch { return fail('badShape'); }
  if (new TextEncoder().encode(json).length > DRAWING_LIMITS.jsonBytes) return fail('tooLarge');
  return { ok: true, drawing: value as unknown as Drawing };
}

/** 固定價格的水平線（沒有錨點時間）：每一種圖都畫在同一個價位，除權息、換月都不動（D-014）。 */
export const isFixedPrice = (drawing: Pick<Drawing, 'kind' | 'points'>): boolean => drawing.kind === 'hline' && drawing.points[0]?.t === undefined;
