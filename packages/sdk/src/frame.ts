// 切換個股時「主要資訊先出」（藍圖第 6 節第 7 點）：價格在按下去的下一個畫面寫進去，K 線、逐筆這類比較重的等那個畫面畫出來再做，
// 不然它們的工作會擠在同一個畫面裡，價格跟著晚出來（第 5 段的量測：記憶體裡有資料時，只有 4% 的切換趕上下一個畫面）。
// 只在瀏覽器裡呼叫（Node 沒有 requestAnimationFrame）；這個檔最上層不碰 DOM，伺服器也載得了。

// SDK 的型別檢查沒有 DOM 的型別（伺服器也用 SDK），只宣告這裡用到的這一個。
declare const requestAnimationFrame: (callback: (time: number) => void) => number;

/** 下一個畫面畫完之後：先等 requestAnimationFrame（那個畫面要寫的東西排在它前面），再等一個 task（畫面在兩者之間畫出來）。 */
export function afterPaint(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
      channel.port2.postMessage(undefined);
    });
  });
}
