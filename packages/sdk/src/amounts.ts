// 帳務的數字寫成字（docs/tasks/accounting.md 第 3 段 3b 第 4、5 點）：只有這裡把股數、均價、市值與損益金額寫成字，
// 遮住時一律是一樣長的圓點，看不出幾位數、正負。有 account.read 的模組都用這個，不自己寫；要畫在圖上的也向這裡要字。
// 百分比、現價不遮。顏色與持股比重照樣看得到（遮不住的寫在設定頁的說明）。
import { formatPct } from './display.ts';
import type { PrivacyAccess } from './index.ts';

/** 遮住時寫的。 */
export const MASKED = '••••';

// 格式器只建一次：每次 toLocaleString 都重建一個，50 檔一起跳動時光這件事就讓畫面多掉幾格
const integer = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const twoDecimals = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const whole = (n: number): string => integer.format(Math.abs(Math.round(n)));

export interface AmountText {
  /** 股數：1,000。 */
  quantity(n: number): string;
  /** 均價：n 是乘上 10^decimals 的整數，寫到小數兩位。 */
  price(n: number, decimals: number): string;
  /** 市值這類沒有正負的金額（元）：2,079,000。 */
  money(n: number): string;
  /** 損益（元）：+126,500、-3,900、0。 */
  gain(n: number): string;
}

export function amountText(privacy: Pick<PrivacyAccess, 'masked'>): AmountText {
  const show = (text: () => string) => (privacy.masked() ? MASKED : text());
  return {
    quantity: (n) => show(() => whole(n)),
    price: (n, decimals) => show(() => twoDecimals.format(n / 10 ** decimals)),
    money: (n) => show(() => `${Math.round(n) < 0 ? '-' : ''}${whole(n)}`),
    gain: (n) => show(() => `${Math.round(n) > 0 ? '+' : Math.round(n) < 0 ? '-' : ''}${whole(n)}`),
  };
}

/** 損益的百分比（1 是 100%）：不遮。四捨五入到 0 的不寫正負。 */
export const ratioText = (ratio: number): string => formatPct(Math.round(ratio * 10_000) / 100);
