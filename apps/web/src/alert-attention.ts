// 到價時人不在這個視窗（縮小、在別的分頁、在用別的程式）：分頁與工作列上的標題輪流換成「🔔 股名 條件」，
// 裝成 App 的圖示上寫還有幾則（瀏覽器支援才有）；回到這個視窗就換回來。
const BLINK_MS = 1000;

export interface Attention {
  /** 還開著的提示：最新那一則的字與總共幾則；沒有了給 undefined。 */
  set(text: string | undefined, count?: number): void;
  dispose(): void;
}

export function createAttention(): Attention {
  const normal = document.title;
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  let text: string | undefined;
  let count = 0;
  let badge: number | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const away = () => document.visibilityState === 'hidden' || !document.hasFocus();
  const setBadge = (n: number) => {
    if (n === badge) return;
    badge = n;
    const nav = navigator as Navigator & { setAppBadge?(n: number): Promise<void>; clearAppBadge?(): Promise<void> };
    void (n ? nav.setAppBadge?.(n) : nav.clearAppBadge?.())?.catch(() => undefined);
  };
  const sync = () => {
    clearInterval(timer);
    timer = undefined;
    if (text === undefined || !away()) { document.title = normal; setBadge(0); return; }
    const alert = `🔔 ${text}`;
    document.title = alert;
    setBadge(count);
    if (!still.matches) timer = setInterval(() => { document.title = document.title === alert ? normal : alert; }, BLINK_MS);
  };
  window.addEventListener('focus', sync);
  window.addEventListener('blur', sync);
  document.addEventListener('visibilitychange', sync);
  sync(); // 上次關掉 App 時留在圖示上的數字先清掉
  return {
    set(next, n = 0) { text = next; count = n; sync(); },
    dispose() {
      text = undefined;
      sync();
      window.removeEventListener('focus', sync);
      window.removeEventListener('blur', sync);
      document.removeEventListener('visibilitychange', sync);
    },
  };
}
