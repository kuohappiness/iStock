// 看盤那支斷過幾次線：帳務的探針與每天的收集拿來看有沒有把它擠掉。
// 轉接器補訂之後會故意說「重連中」又馬上說「連著」，好讓核心補缺口：行情沒斷，不算一次。

export interface Drops { readonly count: number; seen(connected: boolean): void }

export function countDrops(): Drops {
  let count = 0;
  /** 第幾次斷線；連著是 undefined。一開始還沒連上，不算斷過。 */
  let down: symbol | undefined = Symbol('start');
  return {
    get count() { return count; },
    seen(connected) {
      if (connected) { down = undefined; return; }
      if (down) return;
      const mine = down = Symbol('drop');
      setImmediate(() => { if (down === mine) count++; });
    },
  };
}
