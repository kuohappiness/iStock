// 均線（istock.indicator-ma）：裝置與伺服器跑同一份（docs/tasks/skeleton.md 5a 第 3 點、5-5）。
// 簡單移動平均：第 i 根的值是第 i-period+1 根到第 i 根收盤價的平均；前 period-1 根算不出來，填 NaN。
// 每一根都把那 period 個收盤價從頭加一次再除（不用「加新的、減舊的」的滾動和）：只有加與除，同樣的輸入在每個 JavaScript
// 引擎上算出逐位元相同的數字，而且不會一路累積誤差。period 最多 400，一檔十年約 2,500 根日 K 也只是一百萬次加法以內。
import type { IndicatorFunction } from '@istock/sdk';

export const DEFAULT_PERIOD = 20;

export const computeMa: IndicatorFunction = (input, params) => {
  const raw = params.period ?? DEFAULT_PERIOD;
  const period = typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 400 ? raw : DEFAULT_PERIOD;
  const close = input.close;
  const out = new Float64Array(close.length).fill(Number.NaN);
  for (let i = period - 1; i < close.length; i++) {
    let sum = 0;
    for (let k = i - period + 1; k <= i; k++) sum += close[k]!;
    out[i] = sum / period;
  }
  return { ma: out };
};

export const indicators = { ma: computeMa };
