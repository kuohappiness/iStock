// 自動切換（docs/tasks/skeleton.md 5c 第 2 點）：照自選股的順序，用程式送出鍵盤事件（方向鍵往下）切換，
// 每次等 K 線完整（這一筆紀錄寫進來），再隨機等 💡 0.2～1 秒。輸入的時間用送出事件前的 performance.now()，另外歸成一類。
import type { PerfRecorder } from './recorder.ts';

export async function autoSwitch(recorder: PerfRecorder, times: number, options: { signal?: AbortSignal; onStep?: (done: number) => void } = {}): Promise<number> {
  const target = document.querySelector<HTMLElement>('[data-panel="watchlist"][data-link="A"] [data-keys]');
  if (!target) throw new Error('找不到群組 A 的自選股面板');
  // 只有 0 或 1 檔時按方向鍵選的不會變，不會有新的紀錄（審查 R1-S6）
  if (document.querySelectorAll('[data-panel="watchlist"][data-link="A"] tbody tr[data-instrument]').length < 2) throw new Error('自選股至少要 2 檔才能自動切換');
  let done = 0;
  for (let i = 0; i < times; i++) {
    if (options.signal?.aborted) break;
    const finished = recorder.next();
    recorder.markAuto(performance.now());
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    // 💡 30 秒沒有紀錄（切換沒開始）就停下來；按「停止」也馬上停
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort = () => {};
    const outcome = await Promise.race([
      finished.then(() => 'done' as const),
      new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), 30_000); }),
      new Promise<'aborted'>((resolve) => { onAbort = () => resolve('aborted'); options.signal?.addEventListener('abort', onAbort, { once: true }); }),
    ]);
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    if (outcome === 'aborted') break;
    if (outcome === 'timeout') throw new Error('切換沒有開始（30 秒沒有新的紀錄），自動切換停下來');
    done++;
    options.onStep?.(done);
    await new Promise((resolve) => setTimeout(resolve, 200 + Math.random() * 800));
  }
  return done;
}
