// 一種工具長什麼樣子（docs/plans/drawing.md 3.3）：一種工具一個檔，加工具不改核心。
// 這裡只放工具列與畫的時候要的：名稱、快捷鍵、圖示、要點幾下、畫完的線的預設樣子。幾何（線在某一刻的價格、怎麼擺到圖上）在 @istock/sdk 的
// 畫線底層（packages/model/src/drawing/geometry.ts），畫線模組的核心（core/）照 kind 畫，不認得哪一種工具。
// 這個檔與工具的檔不引用任何重的東西：工具列在進入點（沒有線的股票也要顯示），核心用到時才載入（DR-4-7）。
import type { DrawingKind, DrawingStyle } from '@istock/sdk';

export interface ToolDef {
  kind: DrawingKind;
  /** 工具列上的名稱（滑鼠移上去顯示）。 */
  title: string;
  /** Alt＋這個鍵選這個工具（大寫英文字母）。 */
  key: string;
  /** 圖示：16×16 的 SVG path（stroke 畫，顏色跟著文字）。 */
  icon: string;
  /** 畫完要點幾下（1：點一下就好；2：起點、終點）。 */
  points: 1 | 2;
  /** 新的線的樣子（💡 第 5 段照 P11-O 換）。 */
  style: DrawingStyle;
}
