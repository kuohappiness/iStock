// 指標說明書的暖機算式（docs/tasks/ma-lines.md 3.5）：說明書的檢查（manifest.ts）與裝置（SDK 轉出）用同一個解析。

/**
 * 說明書的 warmup（參數的算式，例如 period - 1、slow + signal）算成根數：只認數字、參數名稱、+ − × ÷ 與括號；
 * 看不懂、參數不是數字、算出來不是正數都回 0（只是少暖機，畫面左邊少一段，不會畫錯）。不是整數往上取整。
 */
export function warmupBars(expr: string, params: Readonly<Record<string, number | string | boolean>>): number {
  const v = evaluateWarmup(expr, params);
  return v === undefined || !Number.isFinite(v) || v <= 0 ? 0 : Math.ceil(v);
}

/** 算式的值；看不懂（語法錯、參數不是數字）回 undefined。說明書的檢查用它擋寫錯的算式。 */
export function evaluateWarmup(expr: string, params: Readonly<Record<string, number | string | boolean>>): number | undefined {
  const parts = expr.match(/\d+(?:\.\d+)?|[A-Za-z][A-Za-z0-9]*|[-+*/()]|\S/g) ?? [];
  let i = 0;
  const fail = () => { throw new Error('warmup'); };
  const atom = (): number => {
    const t = parts[i++];
    if (t === undefined) return fail();
    if (t === '(') { const v = sum(); if (parts[i++] !== ')') fail(); return v; }
    if (/^\d/.test(t)) return Number(t);
    if (/^[A-Za-z]/.test(t)) { const v = params[t]; return typeof v === 'number' && Number.isFinite(v) ? v : fail(); }
    return fail();
  };
  const product = (): number => {
    let v = atom();
    while (parts[i] === '*' || parts[i] === '/') {
      const op = parts[i++];
      const r = atom();
      v = op === '*' ? v * r : v / r;
    }
    return v;
  };
  const sum = (): number => {
    let v = product();
    while (parts[i] === '+' || parts[i] === '-') {
      const op = parts[i++];
      const r = product();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  };
  try {
    const v = sum();
    return i === parts.length ? v : undefined;
  } catch {
    return undefined;
  }
}
