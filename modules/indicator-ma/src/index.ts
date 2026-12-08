// 均線（istock.indicator-ma）：裝置與伺服器跑同一份（docs/tasks/skeleton.md 5a 第 3 點、5-5；docs/tasks/ma-lines.md）。
// 兩個算法都只用加減乘除：同樣的輸入在每個 JavaScript 引擎上算出逐位元相同的數字。
// - ma 簡單移動平均：第 i 根的值是第 i-period+1 根到第 i 根收盤價的平均；前 period-1 根算不出來，填 NaN。
//   每一根都把那 period 個收盤價從頭加一次再除（不用「加新的、減舊的」的滾動和）：不會一路累積誤差。
//   period 最多 400，一檔十年約 2,500 根日 K 也只是一百萬次加法以內。
// - ema 指數均線：第 period 根是前 period 根的簡單平均，之後每一根是 α × 收盤價 + (1 − α) × 前一根，α = 2 / (period + 1)；
//   前 period-1 根填 NaN（TradingView 與多數看盤軟體的寫法，ma-lines.md 3.4）。
import type { IndicatorFunction, ParamValues } from '@istock/sdk';

export const DEFAULT_PERIOD = 20;
export const MAX_PERIOD = 400;

const periodOf = (params: ParamValues) => {
  const raw = params.period ?? DEFAULT_PERIOD;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= MAX_PERIOD ? raw : DEFAULT_PERIOD;
};

export const computeMa: IndicatorFunction = (input, params) => {
  const period = periodOf(params);
  const close = input.close;
  const out = new Float64Array(close.length).fill(Number.NaN);
  for (let i = period - 1; i < close.length; i++) {
    let sum = 0;
    for (let k = i - period + 1; k <= i; k++) sum += close[k]!;
    out[i] = sum / period;
  }
  return { ma: out };
};

export const computeEma: IndicatorFunction = (input, params) => {
  const period = periodOf(params);
  const close = input.close;
  const out = new Float64Array(close.length).fill(Number.NaN);
  if (close.length < period) return { ema: out };
  let sum = 0;
  for (let k = 0; k < period; k++) sum += close[k]!;
  let prev = sum / period;
  out[period - 1] = prev;
  const alpha = 2 / (period + 1);
  const keep = 1 - alpha;
  for (let i = period; i < close.length; i++) {
    prev = alpha * close[i]! + keep * prev;
    out[i] = prev;
  }
  return { ema: out };
};

export const indicators = { ma: computeMa, ema: computeEma };
