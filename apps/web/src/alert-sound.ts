// 到價提示音（電腦版、iPad；使用者 2026-12-29）：用 Web Audio 當場合成的兩聲「叮咚」，不放音檔。開關這台裝置自己記（localStorage），預設開。
// - 瀏覽器在使用者點過、按過這個頁面之前不准出聲：第一次點或按鍵時先把聲音打開（unlock）；還沒點過就觸發的回 'blocked'，
//   由提示寫出來（alert-desk.ts）。
// - 沒在響的時候把 AudioContext 停住（suspend）：不佔音效卡、不耗電。
// - 這個檔在 Node 也要載得了：最上層不碰 DOM。
const STORE = 'istock.alert.sound';
/** 💡 連著好幾則觸發時，這麼久之內只響一次（毫秒）。 */
export const QUIET_MS = 3000;
/** 💡 等聲音打開多久還沒好，就先告訴使用者沒有出聲（毫秒）。 */
const START_MS = 500;
/** 💡 音效裝置醒得慢、或使用者晚一點才點頁面：離觸發這麼久之內打開的照樣補響，再久就不響了（毫秒）。 */
const LATE_MS = 5000;
/** 💡 等上一次停好最多多久（毫秒）。 */
const REST_MS = 300;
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
let resting: Promise<unknown> | undefined;
let opening: Promise<boolean> | undefined;
/** 要響、還沒響的那一次是什麼時候要的。 */
let wanted: number | undefined;
/** 瀏覽器可能要等使用者點一下才准出聲。 */
let locked = true;
let onOpened = () => {};

const wait = (ms: number) => new Promise<false>((r) => { setTimeout(() => r(false), ms); });

/** 打開聲音。瀏覽器不准時會一直等到使用者點頁面；打開的那一刻把還沒響的補響（opened）。 */
function open(): Promise<boolean> {
  if (opening) return opening;
  clearTimeout(idle);
  const now = (async () => {
    try {
      ctx ??= new AudioContext();
      // 沒在停就不等：Safari 要在點的當下叫 resume()
      const stopping = resting;
      if (stopping) { await Promise.race([stopping, wait(REST_MS)]); resting = undefined; }
      if (stopping || ctx.state !== 'running') await ctx.resume();
    } catch { return false; }
    if (ctx.state !== 'running') return false;
    opened(ctx);
    return true;
  })();
  opening = now;
  void now.then(() => { if (opening === now) opening = undefined; });
  return now;
}

function opened(c: AudioContext): void {
  const now = performance.now();
  const ring = wanted !== undefined && now - wanted <= LATE_MS;
  wanted = undefined;
  locked = false;
  if (ring) {
    scheduleChime(c, c.currentTime + 0.05);
    lastPlayed = now;
    busyUntil = now + (CHIME_SECONDS + 0.3) * 1000;
  }
  // 響完（沒有要響的就馬上）停住
  clearTimeout(idle);
  idle = setTimeout(() => {
    const done = c.suspend().catch(() => undefined).then(() => { if (resting === done) resting = undefined; });
    resting = done;
  }, Math.max(0, busyUntil - now));
  onOpened();
}

/** 響一次；START_MS 內沒打開回 false，之後才打開的話，離現在還不久就補響。 */
async function ring(): Promise<boolean> {
  wanted = performance.now();
  if (await Promise.race([open(), wait(START_MS)])) return true;
  if (wanted === undefined) return true; // 剛好在逾時的那一刻響了
  locked = true;
  return false;
}

/** 到價了：響一次。 */
export async function playAlertSound(): Promise<PlayResult> {
  if (!soundOn()) return 'off';
  if (performance.now() - lastPlayed < QUIET_MS) return 'quiet';
  return (await ring()) ? 'played' : 'blocked';
}

/** 設定頁的「試聽」：關著也響。 */
export const testAlertSound = (): Promise<boolean> => ring();

/** 使用者點頁面或按鍵時先把聲音打開（之後觸發時才響得了；被電話之類的中斷過也靠這裡打開）；打開了就叫 fn。開關關著時不碰。 */
export function unlockAlertSound(fn: () => void): () => void {
  const events = ['pointerdown', 'pointerup', 'keydown'] as const;
  const tryOpen = () => {
    if (!locked || !soundOn()) return;
    const stuck = opening;
    if (!stuck || !ctx) { void open(); return; }
    // 前一次 resume() 還在等：在點的當下再叫一次才算數；前一次一直不回來也照樣收尾
    const c = ctx;
    void c.resume().then(() => {
      if (opening !== stuck || c.state !== 'running') return;
      opening = undefined;
      opened(c);
    }).catch(() => undefined);
  };
  onOpened = fn;
  for (const name of events) window.addEventListener(name, tryOpen, { capture: true, passive: true });
  return () => {
    onOpened = () => {};
    for (const name of events) window.removeEventListener(name, tryOpen, true);
  };
}
