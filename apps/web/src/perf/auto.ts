// 自動切換（docs/tasks/skeleton.md 5c 第 2 點）：照自選股的順序，用程式送出鍵盤事件（方向鍵往下）切換，
// 每次等 K 線完整（這一筆紀錄寫進來），再隨機等 💡 0.2～1 秒。輸入的時間用送出事件前的 performance.now()，另外歸成一類。
import type { PerfRecorder } from './recorder.ts';

export async function autoSwitch(recorder: PerfRecorder, times: number, options: { signal?: AbortSignal; onStep?: (done: number) => void } = {}): Promise<number> {
  const target = document.querySelector<HTMLElement>('[data-panel="watchlist"][data-link="A"] [data-keys]');
  if (!target) throw new Error('找不到群組 A 的自選股面板');
  let done = 0;
  for (let i = 0; i < times; i++) {
    if (options.signal?.aborted) break;
    const finished = recorder.next();
    recorder.markAuto(performance.now());
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await finished;
    done++;
    options.onStep?.(done);
    await new Promise((resolve) => setTimeout(resolve, 200 + Math.random() * 800));
  }
  return done;
}
