// 到價提示音（電腦版、iPad；使用者 2026-12-29）：用 Web Audio 當場合成的兩聲「叮咚」，不放音檔。開關這台裝置自己記（localStorage），預設開。
// - 瀏覽器在使用者點過、按過這個頁面之前不准出聲：第一次點或按鍵時先把聲音打開（unlock）；還沒點過就觸發的回 'blocked'，
//   由提示寫出來（alert-desk.ts）。
// - 沒在響的時候把 AudioContext 停住（suspend）：不佔音效卡、不耗電。
// - 這個檔在 Node 也要載得了：最上層不碰 DOM。
const STORE = 'istock.alert.sound';
/** 💡 連著好幾則觸發時，這麼久之內只響一次（毫秒）。 */
export const QUIET_MS = 3000;
/** 💡 等聲音打開最多多久，超過當成瀏覽器不准（毫秒）。 */
const START_MS = 500;
/** 每一聲：幾秒時敲、多高（Hz）。高的一聲接低的一聲，兩遍。 */
const NOTES: readonly (readonly [at: number, hz: number])[] = [[0, 1318.5], [0.22, 1046.5], [0.8, 1318.5], [1.02, 1046.5]];
/** 整段多長（秒）。 */
export const CHIME_SECONDS = 1.9;

export type PlayResult = 'played' | 'blocked' | 'off' | 'quiet';

export function soundOn(): boolean {
  try { return localStorage.getItem(STORE) !== '0'; } catch { return true; }
}
export function setSoundOn(on: boolean): void {
  try { localStorage.setItem(STORE, on ? '1' : '0'); } catch { /* 存不了也照常 */ }
}

/** 把整段提示音排進去，從 start（秒）開始。像鐘聲：基音加兩個高一點的泛音，很快敲響、慢慢收掉。 */
export function scheduleChime(ctx: BaseAudioContext, start: number): void {
  for (const [at, hz] of NOTES) {
    for (const [times, loud, seconds] of [[1, 0.3, 0.85], [2, 0.1, 0.5], [3, 0.05, 0.25]] as const) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const t = start + at;
      osc.frequency.value = hz * times;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(loud, t + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + seconds);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + seconds);
    }
  }
}

let ctx: AudioContext | undefined;
let busyUntil = 0;
let lastPlayed = -Infinity;
let idle: ReturnType<typeof setTimeout> | undefined;
/** 正在停住：等停好再打開，不然剛排進去的聲音會跟著停掉。 */
let resting: Promise<void> | undefined;

/** 打開聲音，回報真的打開了沒有。瀏覽器不准時 resume() 會一直等到使用者點頁面，所以自己限時。 */
async function start(): Promise<AudioContext | undefined> {
  try { ctx ??= new AudioContext(); } catch { return undefined; }
  const c = ctx;
  if (resting) await resting; // 沒有就不等：Safari 要在點的當下叫 resume()
  if (c.state !== 'running') {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([c.resume().catch(() => undefined), new Promise((r) => { timer = setTimeout(r, START_MS); })]);
    clearTimeout(timer);
  }
  return c.state === 'running' ? c : undefined;
}

/** 這一段響完就停住。 */
function rest(): void {
  clearTimeout(idle);
  idle = setTimeout(() => { resting = ctx?.suspend().catch(() => undefined).finally(() => { resting = undefined; }); }, Math.max(0, busyUntil - performance.now()));
}

async function ring(): Promise<boolean> {
  clearTimeout(idle);
  const c = await start();
  if (!c) return false;
  scheduleChime(c, c.currentTime + 0.05);
  busyUntil = performance.now() + (CHIME_SECONDS + 0.3) * 1000;
  rest();
  return true;
}

/** 到價了：響一次。 */
export async function playAlertSound(): Promise<PlayResult> {
  if (!soundOn()) return 'off';
  const now = performance.now();
  if (now - lastPlayed < QUIET_MS) return 'quiet';
  lastPlayed = now;
  if (await ring()) return 'played';
  lastPlayed = -Infinity;
  return 'blocked';
}

/** 設定頁的「試聽」：關著也響。 */
export const testAlertSound = (): Promise<boolean> => ring();

/** 第一次點頁面或按鍵時先把聲音打開（之後觸發時才響得了）；打開了就叫 onUnlock。開關關著時不碰。 */
export function unlockAlertSound(onUnlock: () => void): () => void {
  const events = ['pointerdown', 'pointerup', 'keydown'] as const;
  const stop = () => { for (const name of events) window.removeEventListener(name, tryOpen, true); };
  const tryOpen = () => {
    if (!soundOn()) return;
    void start().then((c) => {
      if (!c) return;
      stop();
      rest();
      onUnlock();
    });
  };
  for (const name of events) window.addEventListener(name, tryOpen, { capture: true, passive: true });
  return stop;
}
