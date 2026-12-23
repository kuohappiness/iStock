// 電腦版的版面用哪一種排法（docs/tasks/desktop-layout.md 第 7 段第 6 點）：看主要的指標是不是手指、畫面是橫的還是直的。
// 只有版面與外殼的頂端一行看這個，不傳給模組（模組原子化）。
// - desk：滑鼠（Windows、Mac，含接了滑鼠的觸控筆電）：電腦版，和之前一樣，視窗直的也一樣。
// - landscape、portrait：手指（iPad；接了觸控板的 iPad 主要的指標還是手指）。
// 螢幕鍵盤跳出來時高度變小、寬度不變：寬度沒變就不換，打字打到一半版面不會重排（轉向時寬度一定會變）。
export type Form = 'desk' | 'landscape' | 'portrait';

export interface Size { width: number; height: number }

/** 純計算：before 是上一次的排法與那時的寬度（第一次沒有）。 */
export function formFor(touch: boolean, size: Size, before?: { form: Form; width: number }): Form {
  if (!touch) return 'desk';
  if (before && before.form !== 'desk' && before.width === size.width) return before.form;
  return size.height > size.width ? 'portrait' : 'landscape';
}
