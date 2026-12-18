// 一種工具長什麼樣子（docs/plans/drawing.md 3.3）：一種工具一個檔，加工具不改核心。
// 這裡只放工具列與畫的時候要的：名稱、快捷鍵、圖示、要點幾下、畫完的線的預設樣子。幾何（線在某一刻的價格、怎麼擺到圖上）在 @istock/sdk 的
// 畫線底層（packages/model/src/drawing/geometry.ts）；線以外的畫法（填色、文字、買賣點、量尺）在 core/shapes.ts，用到時才載入。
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
  /** 畫完要點幾下（1：點一下就好；2：起點、終點；3：通道的底線兩點、再一點定寬）。 */
  points: 1 | 2 | 3;
  /** 畫的時候資訊列右側的提示：第幾下要做什麼（照已經點了幾下取）。 */
  steps: readonly string[];
  /** 新的線的樣子（照 P11-O：c1 青、c2 白（淺色是黑）、c3 粉、c4 灰、c5 紫）。 */
  style: DrawingStyle;
  /** 小工具列的「延伸」鈕（趨勢線、通道、矩形）。 */
  extendable?: boolean;
}
