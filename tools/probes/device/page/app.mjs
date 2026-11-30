// 探針頁（骨架第 2 段）。量測的定義照 docs/tasks/skeleton.md 第 5 段〈效能紀錄〉：
// 寫進畫面的時間用 rAF 回呼開始時的 performance.now()，不用回呼收到的時間參數；p95 用最近排名法。
import { createDockview, themeLight } from '/vendor/dockview-core.mjs';

const $ = (id) => document.getElementById(id);
const say = (id, text) => { $(id).textContent = text; };

// ── 統計 ─────────────────────────────────────────────────────────────
const sorted = (xs) => [...xs].sort((a, b) => a - b);
const median = (xs) => {
  if (!xs.length) return null;
  const s = sorted(xs);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const p95 = (xs) => (xs.length ? sorted(xs)[Math.ceil(0.95 * xs.length) - 1] : null);
const round = (n) => (n === null ? null : Math.round(n * 10) / 10);
const fmt = (n) => (n === null ? '—' : `${n.toFixed(1)} 毫秒`);

// ── 這台裝置 ──────────────────────────────────────────────────────────
const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const side = standalone ? 'app' : 'browser';
const ua = navigator.userAgent;
const device = /iPhone/.test(ua) ? 'iphone' : (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) ? 'ipad' : 'other';
const osMatch = /OS (\d+)_/.exec(ua) ?? /Version\/(\d+)/.exec(ua);
const osMajor = osMatch ? Number(osMatch[1]) : null;
say('mode', `${{ iphone: 'iPhone', ipad: 'iPad', other: '其他裝置' }[device]}、iOS ${osMajor ?? '不明'}、現在是${standalone ? '主畫面 App' : '瀏覽器（Safari）'}`);

const results = { idle: null, input: null, ws: null, big: null, dock: null, push: null };

// ── 1. 推播 ───────────────────────────────────────────────────────────
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});

$('push-test').addEventListener('click', async () => {
  if (!('Notification' in window) || !('PushManager' in window) || !('serviceWorker' in navigator)) {
    results.push = { permission: 'unsupported' };
    return say('push-out', '這裡不支援網頁推播。iPhone、iPad 要先加入主畫面，再從主畫面的圖示打開。');
  }
  // iOS 規定：請求權限要直接在按鈕的處理裡，前面不能先等別的事。
  const permission = await Notification.requestPermission();
  results.push = { permission };
  if (permission !== 'granted') return say('push-out', `通知權限：${permission}。要允許才收得到；改了設定後再按一次。`);
  try {
    say('push-out', '訂閱中…');
    const registration = await navigator.serviceWorker.ready;
    const { publicKey } = await (await fetch('/api/push/key', { cache: 'no-store' })).json();
    // 探針每次啟動換一組金鑰，舊的訂閱一律退掉重訂。
    const old = await registration.pushManager.getSubscription();
    if (old) await old.unsubscribe();
    const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    const response = await fetch('/api/push/test', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subscription: subscription.toJSON() }),
    });
    if (response.status === 409) return say('push-out', '上一則還在等，10 秒後再按。');
    if (!response.ok) return say('push-out', `探針拒絕了這個訂閱（${response.status}）。`);
    const { delayMs } = await response.json();
    say('push-out', `已排定：${delayMs / 1000} 秒後送出。現在鎖住螢幕，等通知跳出來。`);
    const until = Date.now() + delayMs + 30_000;
    const poll = async () => {
      const status = await (await fetch('/api/push/status', { cache: 'no-store' })).json();
      if (status.phase === 'sent') return say('push-out', `探針已送出（推播服務回 ${status.status}）。鎖螢幕時有沒有看到通知？請直接回覆。`);
      if (status.phase === 'failed') return say('push-out', `送出失敗：推播服務回 ${status.status}${status.reason ? `（${status.reason}）` : ''}。`);
      if (Date.now() < until) setTimeout(poll, 2000);
    };
    setTimeout(poll, 2000);
  } catch (error) {
    say('push-out', `訂閱失敗：${error?.name ?? '不明的錯誤'}`);
  }
});

// ── 2. cookie ─────────────────────────────────────────────────────────
const sideName = standalone ? '主畫面 App' : 'Safari';
async function cookie(action, method) {
  const response = await fetch(`/api/cookie/${action}?side=${side}`, { method, cache: 'no-store', credentials: 'same-origin' });
  return response.json();
}
$('cookie-set').addEventListener('click', async () => {
  const { set } = await cookie('set', 'POST');
  say('cookie-out', `在${sideName}設好了（${set}）。現在到另一邊按「看兩邊」。`);
});
$('cookie-see').addEventListener('click', async () => {
  const seen = await cookie('see', 'GET');
  say('cookie-out', `從${sideName}看：\n主畫面 App 設的：${seen.app ?? '看不到'}\nSafari 設的：${seen.browser ?? '看不到'}`);
});
$('cookie-clear').addEventListener('click', async () => {
  await cookie('clear', 'POST');
  say('cookie-out', `清掉了${sideName}這邊的兩個 cookie。`);
});

// ── 3. dockview ───────────────────────────────────────────────────────
// 拖拉的設定：dndStrategy 用預設的 'auto'（滑鼠用 HTML5 拖拉，觸控與筆用 pointer 事件）。產品（第 5 段）照這份設定，改了要重驗。
let moves = 0;
const dock = createDockview($('dock'), {
  theme: themeLight,
  createComponent: () => {
    const element = document.createElement('div');
    element.className = 'panel';
    return { element, init: (params) => { element.textContent = `${params.title ?? ''}：拖拉上面的分頁試試。`; } };
  },
});
dock.addPanel({ id: 'a', component: 'panel', title: '面板一' });
dock.addPanel({ id: 'b', component: 'panel', title: '面板二', position: { referencePanel: 'a', direction: 'right' } });
dock.addPanel({ id: 'c', component: 'panel', title: '面板三', position: { referencePanel: 'a', direction: 'below' } });
dock.addPanel({ id: 'd', component: 'panel', title: '面板四', position: { referencePanel: 'b', direction: 'below' } });
dock.onDidMovePanel(() => {
  moves += 1;
  results.dock = { moves };
  say('dock-out', `記到 ${moves} 次拖拉。`);
});

// ── 4. 畫面與輸入的時間 ────────────────────────────────────────────────
$('idle-run').addEventListener('click', () => {
  say('idle-out', '量測中，5 秒內別碰螢幕…');
  const gaps = [];
  let last;
  let hidden = false;
  const end = performance.now() + 5000;
  const onHide = () => { hidden = true; };
  document.addEventListener('visibilitychange', onHide, { once: true });
  const tick = () => {
    const now = performance.now();
    if (last !== undefined) gaps.push(now - last);
    last = now;
    if (now < end) return requestAnimationFrame(tick);
    document.removeEventListener('visibilitychange', onHide);
    if (hidden) return say('idle-out', '量測中頁面跑到背景，這次不算，再量一次。');
    const mid = median(gaps);
    results.idle = { samples: gaps.length, medianMs: round(mid), p95Ms: round(p95(gaps)), hz: round(1000 / mid) };
    say('idle-out', `中位數 ${fmt(mid)}（約 ${(1000 / mid).toFixed(0)} Hz）、p95 ${fmt(p95(gaps))}、${gaps.length} 個間隔`);
  };
  requestAnimationFrame(tick);
});

// busyQueued：卡住時放開的事件，timeStamp 早於卡住結束（事件記的是真的放開的時間，不是處理的時間）。
const taps = { normal: [], busy: [], busyQueued: 0, rafParamBeforeInput: 0, timeStampOk: 0 };
let tapCount = 0;
// 「卡住」：按下（pointerdown）時佔住主執行緒 300 毫秒，放開（pointerup）的事件在這段時間裡排隊，等主執行緒空了才處理，
// 和〈平台事實〉那列「主執行緒卡住時」的情況一樣（Chromium 量過，Safari 待驗）。
const BUSY_MS = 300;
let busyTap = false;
let busyEnd = 0;
$('tap').addEventListener('pointerdown', () => {
  busyTap = $('busy').checked;
  if (!busyTap) return;
  const until = performance.now() + BUSY_MS;
  while (performance.now() < until) { /* 故意佔住主執行緒 */ }
  busyEnd = performance.now();
});
function onInput(event) {
  const handlerStart = performance.now();
  const busy = event.type === 'pointerup' && busyTap;
  tapCount += 1;
  $('tap-count').textContent = String(tapCount);
  const input = event.timeStamp;
  if (handlerStart - input >= 0 && handlerStart - input < 1000) taps.timeStampOk += 1;
  if (busy && input < busyEnd) taps.busyQueued += 1;
  requestAnimationFrame((param) => {
    const now = performance.now();
    if (param < input) taps.rafParamBeforeInput += 1;
    (busy ? taps.busy : taps.normal).push(now - input);
    const all = taps.normal;
    results.input = {
      taps: all.length, medianMs: round(median(all) ?? 0), p95Ms: round(p95(all) ?? 0), maxMs: round(all.length ? Math.max(...all) : 0),
      busyTaps: taps.busy.length, busyQueued: taps.busyQueued, busyMedianMs: round(median(taps.busy)),
      rafParamBeforeInput: taps.rafParamBeforeInput, timeStampOk: taps.timeStampOk,
    };
    say('tap-out', `一般 ${all.length} 次：中位數 ${fmt(median(all))}、p95 ${fmt(p95(all))}\n卡住時 ${taps.busy.length} 次：中位數 ${fmt(median(taps.busy))}\n（一般的按 20 次以上）`);
  });
}
$('tap').addEventListener('pointerup', onInput);
document.addEventListener('keydown', (event) => {
  if (event.key === ' ' || event.key === 'Enter') {
    event.preventDefault();
    onInput(event);
  }
});

// ── 5. 連線 ───────────────────────────────────────────────────────────
$('ws-run').addEventListener('click', () => {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(`${scheme}://${location.host}/ws`);
  const rtts = [];
  let sent = 0;
  const total = 20;
  const finish = (note) => {
    clearTimeout(timer);
    results.ws = { sent, received: rtts.length, medianMs: round(median(rtts)), maxMs: round(rtts.length ? Math.max(...rtts) : null) };
    say('ws-out', `WebSocket：送 ${sent} 則、收回 ${rtts.length} 則，來回中位數 ${fmt(median(rtts))}${note ? `（${note}）` : ''}`);
    if (socket.readyState === WebSocket.OPEN) socket.close();
  };
  const timer = setTimeout(() => finish('10 秒到了'), 10_000);
  const next = () => {
    if (sent >= total) return finish();
    sent += 1;
    socket.send(String(performance.now()));
  };
  socket.onopen = next;
  socket.onmessage = (event) => {
    rtts.push(performance.now() - Number(event.data));
    next();
  };
  socket.onerror = () => finish('連線出錯');
  say('ws-out', 'WebSocket：連線中…');
});

$('big-run').addEventListener('click', async () => {
  const controller = new AbortController();
  let received = 0;
  let aborted = false;
  say('big-out', '大下載：開始…');
  try {
    const response = await fetch('/api/big', { signal: controller.signal, cache: 'no-store' });
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      if (received >= 1024 * 1024) {
        controller.abort();
        aborted = true;
        break;
      }
    }
  } catch (error) {
    if (error?.name === 'AbortError') aborted = true;
    else say('big-out', `大下載出錯：${error?.name ?? '不明'}`);
  }
  results.big = { receivedBytes: received, aborted };
  say('big-out', `大下載：收到 ${(received / 1048576).toFixed(1)} MB 後${aborted ? '取消' : '結束（沒有取消）'}。探針那邊會記下連線有沒有關掉。`);
});

// ── 6. 送回結果 ───────────────────────────────────────────────────────
$('report').addEventListener('click', async () => {
  const body = { device, osMajor, standalone, lowPower: $('low-power').checked, ...results };
  const response = await fetch('/api/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  say('report-out', response.ok ? '送到了，謝謝。' : `探針不收（${response.status}）。`);
});
