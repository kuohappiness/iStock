// 探針頁（骨架第 2 段）。量測的定義照 docs/tasks/skeleton.md 第 5 段〈效能紀錄〉：
// 寫進畫面的時間用 rAF 回呼開始時的 performance.now()，不用回呼收到的時間參數；p95 用最近排名法。
const $ = (id) => document.getElementById(id);
const say = (id, text) => { $(id).textContent = text; };

// ── 出錯時看得到 ──────────────────────────────────────────────────────
// 裝置上沒有主控台可看：錯誤的名稱寫在頁面最上面、算進送回的結果。只寫名稱（TypeError 之類），不寫訊息。
let pageErrors = 0;
function pageError(where, error) {
  pageErrors += 1;
  const name = typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(error.name) ? error.name : '不明的錯誤';
  const box = $('errors');
  box.hidden = false;
  box.textContent = `頁面出錯 ${pageErrors} 次，最近一次：${where}（${name}）。請把這一行的字打給 AI，不要截圖（Safari 的網址列有私人網址）。`;
  return name;
}
window.addEventListener('error', (event) => pageError('程式', event.error));
window.addEventListener('unhandledrejection', (event) => pageError('程式', event.reason));
/** 按鈕的處理包一層：出錯時寫在那一段的輸出與最上面，不會無聲無息。 */
const on = (id, outId, handler) => $(id).addEventListener('click', async (event) => {
  try {
    await handler(event);
  } catch (error) {
    say(outId, `出錯了（${pageError($(id).textContent.trim(), error)}）：網路斷了的話，等一下再按一次。`);
  }
});

// ── 統計 ─────────────────────────────────────────────────────────────
const sorted = (xs) => [...xs].sort((a, b) => a - b);
const median = (xs) => {
  if (!xs.length) return null;
  const s = sorted(xs);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const p95 = (xs) => (xs.length ? sorted(xs)[Math.ceil(0.95 * xs.length) - 1] : null);
const round = (n) => (n === null || n === undefined ? null : Math.round(n * 10) / 10);
const fmt = (n) => (n === null || n === undefined ? '—' : `${n.toFixed(1)} 毫秒`);

// ── 這台裝置 ──────────────────────────────────────────────────────────
const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const side = standalone ? 'app' : 'browser';
const ua = navigator.userAgent;
const device = /iPhone/.test(ua) ? 'iphone' : (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) ? 'ipad' : 'other';
// iOS 的版本只信 UA 的 Version/：Safari 26 起 UA 裡的「OS 18_x」是凍結的假版本。iOS 27 的主畫面 App 也有 Version/，和設定裡的
// 主版本一樣（docs/tasks/skeleton.md〈平台事實〉）；更早的版本沒量過，讀不到時才請使用者自己選（第 2 段獨立查核 S2）。
const versionMatch = /Version\/(\d+)/.exec(ua);
let osMajor = versionMatch ? Number(versionMatch[1]) : null;
let osSource = versionMatch ? 'ua' : 'unknown';
function showMode() {
  const os = osMajor === null ? '不明' : `${osMajor}（${osSource === 'ua' ? '瀏覽器自稱' : '你選的'}）`;
  say('mode', `${{ iphone: 'iPhone', ipad: 'iPad', other: '其他裝置' }[device]}、iOS ${os}、現在是${standalone ? '主畫面 App' : '瀏覽器（Safari）'}`);
}
showMode();
// 選的版本記在這個來源的 localStorage：從「設定」回來時 iOS 可能重新載入頁面，不用再選一次（第 2 段獨立查核第 2 輪 S3）。
const OS_SLOT = 'istock-probe-os-major';
function pickOs(value) {
  osMajor = Number.isInteger(value) && value > 0 ? value : null;
  osSource = osMajor === null ? 'unknown' : 'user';
  showMode();
}
if (!versionMatch) {
  $('os-pick').hidden = false;
  let saved = null;
  try { saved = Number(localStorage.getItem(OS_SLOT)); } catch { /* 不能存就每次選 */ }
  if (saved && [...$('os-major').options].some((option) => option.value === String(saved))) {
    $('os-major').value = String(saved);
    pickOs(saved);
  }
}
$('os-major').addEventListener('change', () => {
  pickOs(Number($('os-major').value));
  try { localStorage.setItem(OS_SLOT, $('os-major').value); } catch { /* 不能存就算了 */ }
});

// 各段最近量到、還沒送出的結果。送出後清成 null，下一份只帶之後重量的段落：探針的 log 裡每一行都是這一份才量的，讀的人不用分辨哪幾行是沿用的。
const results = { idle: null, input: null, ws: null, big: null, dock: null, push: null };
let sending = false;
const SECTION_NAME = { idle: '閒著的畫面', input: '點按', ws: 'WebSocket', big: '大下載', dock: '面板拖拉', push: '通知權限' };

// ── 1. 推播 ───────────────────────────────────────────────────────────
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((error) => pageError('service worker', error));

on('push-test', 'push-out', async () => {
  if (!('Notification' in window) || !('PushManager' in window) || !('serviceWorker' in navigator)) {
    results.push = { permission: 'unsupported' };
    return say('push-out', '這裡不支援網頁推播。iPhone、iPad 要先加入主畫面，再從主畫面的圖示打開。');
  }
  // iOS 規定：請求權限要直接在按鈕的處理裡，前面不能先等別的事。
  const permission = await Notification.requestPermission();
  results.push = { permission };
  if (permission !== 'granted') return say('push-out', `通知權限：${permission}。要允許才收得到；改了設定後再按一次。`);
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
  if (response.status === 409) return say('push-out', '上一則還在等（另一台裝置剛按過也算），過 10 秒再按。');
  if (!response.ok) return say('push-out', `探針拒絕了這個訂閱（${response.status}）。`);
  const { delayMs } = await response.json();
  say('push-out', `已排定：約 ${delayMs / 1000} 秒後送出。現在鎖住螢幕，等通知跳出來。`);
  const until = Date.now() + delayMs + 30_000;
  const poll = async () => {
    try {
      const status = await (await fetch('/api/push/status', { cache: 'no-store' })).json();
      if (status.phase === 'sent') return say('push-out', `探針已送出（推播服務回 ${status.status}）。鎖螢幕時有沒有看到通知？請直接回覆。`);
      if (status.phase === 'failed') return say('push-out', `送出失敗：推播服務回 ${status.status}${status.reason ? `（${status.reason}）` : ''}。`);
    } catch {
      // 鎖螢幕時頁面停住、網路斷一下都會失敗；到時間前再試，探針那邊的 log 一樣記得送出的結果。
    }
    if (Date.now() < until) setTimeout(poll, 2000);
  };
  setTimeout(poll, 2000);
});

// ── 2. cookie ─────────────────────────────────────────────────────────
const sideName = standalone ? '主畫面 App' : 'Safari';
async function cookie(action, method) {
  const response = await fetch(`/api/cookie/${action}?side=${side}`, { method, cache: 'no-store', credentials: 'same-origin' });
  if (!response.ok) throw Object.assign(new Error('cookie'), { name: `HTTP${response.status}` });
  return response.json();
}
on('cookie-set', 'cookie-out', async () => {
  const { set } = await cookie('set', 'POST');
  say('cookie-out', `在${sideName}設好了（${set}）。現在到另一邊按「看兩邊」。`);
});
on('cookie-see', 'cookie-out', async () => {
  const seen = await cookie('see', 'GET');
  say('cookie-out', `從${sideName}看：\n主畫面 App 設的：${seen.app ?? '看不到'}\nSafari 設的：${seen.browser ?? '看不到'}`);
});
on('cookie-clear', 'cookie-out', async () => {
  await cookie('clear', 'POST');
  say('cookie-out', `清掉了${sideName}這邊的兩個 cookie。`);
});

// ── 3. dockview ───────────────────────────────────────────────────────
// 拖拉的設定：dndStrategy 用預設的 'auto'（滑鼠用 HTML5 拖拉，觸控與筆用 pointer 事件）。產品（第 5 段）照這份設定，改了要重驗。
// 用動態載入、包起來：dockview 在某台裝置上出錯時，只有這一段不能用，後面幾段照常。
let dockMoves = 0; // 上次送出之後拖了幾次
async function initDock() {
  const { createDockview, themeLight } = await import('/vendor/dockview-core.mjs');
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
  results.dock = { moves: dockMoves };
  dock.onDidMovePanel(() => {
    dockMoves += 1;
    results.dock = { moves: dockMoves };
    say('dock-out', `記到 ${dockMoves} 次拖拉。`);
  });
}
initDock().catch((error) => say('dock-out', `面板載入失敗（${pageError('面板拖拉', error)}），這一段不能做；其他段照常。`));

// ── 4. 畫面與輸入的時間 ────────────────────────────────────────────────
// 低耗電的勾一變就清掉這一段與連線那一段的數字：一般與低耗電的不混在一起（第 2 段獨立查核 S1）。
// 量到一半切換的也不算：開始時記下 powerRound，結束時不一樣就丟掉。
let powerRound = 0;
/** 丟掉切換前開始的那一次。切換時那一格已經清空；有字就是新模式的已經開始量了，不蓋掉它。 */
const dropStale = (id) => { if (!$(id).textContent) say(id, '量測中切換了低耗電模式，這次不算，再量一次。'); };
$('low-power').addEventListener('change', () => {
  powerRound += 1;
  resetInput();
  Object.assign(results, { idle: null, ws: null, big: null });
  for (const id of ['idle-out', 'ws-out', 'big-out']) say(id, '');
  say('tap-out', `已切換成${$('low-power').checked ? '低耗電' : '一般'}模式，樣本清掉了：重新量閒著的畫面，再按 20 次；第 5 段的數字也清掉了，要的話重量。`);
});

$('idle-run').addEventListener('click', () => {
  say('idle-out', '量測中，5 秒內別碰螢幕…');
  const gaps = [];
  let last;
  let hidden = false;
  const startRound = powerRound;
  const end = performance.now() + 5000;
  const onHide = () => { hidden = true; };
  document.addEventListener('visibilitychange', onHide, { once: true });
  const tick = () => {
    const now = performance.now();
    if (last !== undefined) gaps.push(now - last);
    last = now;
    if (now < end) return requestAnimationFrame(tick);
    document.removeEventListener('visibilitychange', onHide);
    if (startRound !== powerRound) return dropStale('idle-out');
    if (hidden) return say('idle-out', '量測中頁面跑到背景，這次不算，再量一次。');
    const mid = median(gaps);
    results.idle = { samples: gaps.length, medianMs: round(mid), p95Ms: round(p95(gaps)), hz: round(1000 / mid) };
    // Safari 的時鐘只到 1 毫秒，中位數會是 16 或 17：看「5 秒內幾個間隔」比較準（300 上下是 60 Hz，150 上下是 30 Hz）。
    say('idle-out', `5 秒內 ${gaps.length} 個間隔（300 上下是 60 Hz，150 上下是 30 Hz）；中位數 ${fmt(mid)}、p95 ${fmt(p95(gaps))}`);
  };
  requestAnimationFrame(tick);
});

// 每次放開（或按空白鍵、Enter）量三個數：
// - 「輸入到畫面」：寫入後第一個 rAF 回呼開始時的 performance.now() − event.timeStamp（5c 的定義）。
// - 「處理到畫面」：同一個回呼的時間 − 處理開始的 performance.now()，不靠 event.timeStamp，基準壞掉時仍有數字。
// - 「偏移」：處理開始的 performance.now() − event.timeStamp，有正負號。負的或超過 1 秒算基準不對：不進「輸入到畫面」，另外計數。
// 卡住的一組只算「放開時正在卡住」（timeStamp 早於卡住結束）的點按；按下去卡住、卻等卡完才放開的另外計數。
const BUSY_MS = 300;
const STAMP_LIMIT_MS = 1000;
let taps;
function newGroup() {
  return { toFrame: [], handlerToFrame: [], offsets: [], badStamps: 0, rafParamBeforeInput: 0 };
}
function resetInput() {
  taps = { normal: newGroup(), busy: newGroup(), busyNotQueued: 0, repeats: 0 };
  results.input = null;
  $('tap-count').textContent = '0';
}
resetInput();

function summary(group) {
  const toFrame = group.toFrame;
  return {
    taps: toFrame.length,
    medianMs: round(median(toFrame)), p95Ms: round(p95(toFrame)), maxMs: round(toFrame.length ? Math.max(...toFrame) : null),
    handlerToFrameMedianMs: round(median(group.handlerToFrame)),
    offsetMedianMs: round(median(group.offsets)),
    offsetMinMs: round(group.offsets.length ? Math.min(...group.offsets) : null),
    offsetMaxMs: round(group.offsets.length ? Math.max(...group.offsets) : null),
    badStamps: group.badStamps, rafParamBeforeInput: group.rafParamBeforeInput,
  };
}

let busyTap = false;
let busyEnd = 0;
$('tap').addEventListener('pointerdown', () => {
  busyTap = $('busy').checked;
  if (!busyTap) return;
  // 「卡住」：按下時佔住主執行緒 300 毫秒，放開的事件在這段時間裡排隊，等主執行緒空了才處理（〈平台事實〉那列，Safari 待驗）。
  const until = performance.now() + BUSY_MS;
  while (performance.now() < until) { /* 故意佔住主執行緒 */ }
  busyEnd = performance.now();
});

function onInput(event) {
  if (sending) return; // 送出的那一下子不收點按：送過的和新的才分得開
  const handlerStart = performance.now();
  const round = taps;
  const input = event.timeStamp;
  const offset = handlerStart - input;
  const stampOk = offset >= 0 && offset <= STAMP_LIMIT_MS;
  const busy = event.type === 'pointerup' && busyTap;
  let group = taps.normal;
  if (busy) {
    if (stampOk && input >= busyEnd) {
      taps.busyNotQueued += 1;
      group = null;
    } else group = taps.busy;
  }
  $('tap-count').textContent = String(Number($('tap-count').textContent) + 1);
  if (!group) return show();
  group.offsets.push(offset);
  if (!stampOk) group.badStamps += 1;
  requestAnimationFrame((param) => {
    if (taps !== round) return; // 等畫面時樣本已經清掉（切換低耗電，或剛送出）
    const now = performance.now();
    if (param < input) group.rafParamBeforeInput += 1;
    group.handlerToFrame.push(now - handlerStart);
    if (stampOk) group.toFrame.push(now - input);
    show();
  });
}

function show() {
  const normal = summary(taps.normal);
  const busy = summary(taps.busy);
  results.input = { normal, busy, busyNotQueued: taps.busyNotQueued, repeats: taps.repeats };
  const bad = normal.badStamps + busy.badStamps;
  const offsets = [...taps.normal.offsets, ...taps.busy.offsets];
  say('tap-out', [
    `一般 ${normal.taps} 次：放開到畫面中位數 ${fmt(normal.medianMs)}、p95 ${fmt(normal.p95Ms)}（一般的按 20 次以上）`,
    `卡住時放開 ${busy.taps} 次：中位數 ${fmt(busy.medianMs)}${taps.busyNotQueued ? `（等卡完才放開的 ${taps.busyNotQueued} 次不算）` : ''}`,
    bad ? `事件時間的基準不對 ${bad} 次（偏移 ${fmt(round(Math.min(...offsets)))}～${fmt(round(Math.max(...offsets)))}），這幾次只記「處理到畫面」` : '',
  ].filter(Boolean).join('\n'));
}

$('tap').addEventListener('pointerup', onInput);
document.addEventListener('keydown', (event) => {
  if (event.key !== ' ' && event.key !== 'Enter') return;
  // 只收頁面本身與「按我」的按鍵：選單、勾選框、別的按鈕照常用鍵盤操作，不算成點按。
  if (event.target !== document.body && event.target !== $('tap')) return;
  event.preventDefault();
  // 按住不放的自動重複不算（5c：另記 event.repeat）。
  if (event.repeat) {
    taps.repeats += 1;
    return;
  }
  onInput(event);
});

// ── 5. 連線 ───────────────────────────────────────────────────────────
on('ws-run', 'ws-out', () => {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(`${scheme}://${location.host}/ws`);
  const rtts = [];
  let sent = 0;
  let done = false;
  const total = 20;
  const startRound = powerRound;
  const finish = (note) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    if (socket.readyState === WebSocket.OPEN) socket.close();
    if (startRound !== powerRound) return dropStale('ws-out');
    results.ws = { sent, received: rtts.length, medianMs: round(median(rtts)), maxMs: round(rtts.length ? Math.max(...rtts) : null) };
    say('ws-out', `WebSocket：送 ${sent} 則、收回 ${rtts.length} 則，來回中位數 ${fmt(median(rtts))}${note ? `（${note}）` : ''}`);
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

on('big-run', 'big-out', async () => {
  const controller = new AbortController();
  let received = 0;
  let aborted = false;
  const startRound = powerRound;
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
    else {
      // 讀到一半出錯時也取消，請求不留在背景繼續收。
      controller.abort();
      if (startRound !== powerRound) return dropStale('big-out');
      say('big-out', `大下載出錯：${pageError('大下載', error)}`);
      return;
    }
  }
  if (startRound !== powerRound) return dropStale('big-out');
  results.big = { receivedBytes: received, aborted };
  say('big-out', `大下載：收到 ${(received / 1048576).toFixed(1)} MB 後${aborted ? '取消' : '結束（沒有取消）'}。探針那邊會記下連線有沒有關掉。`);
});

// ── 6. 送回結果 ───────────────────────────────────────────────────────
on('report', 'report-out', async () => {
  if (sending) return; // 連按兩下只送一份
  sending = true;
  try {
    await sendReport();
  } finally {
    sending = false;
  }
});

async function sendReport() {
  say('report-out', '送出中…');
  const sent = { ...results };
  const body = { device, osMajor, osSource, standalone, lowPower: $('low-power').checked, pageErrors, ...sent };
  const response = await fetch('/api/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) return say('report-out', `探針不收（${response.status}）。`);
  const { rejected } = await response.json();
  const osMissing = device !== 'other' && body.osMajor === null;
  // 版本還沒選的那一份要整份重送，數字留著；送的這段時間裡又量到的新結果也留著。
  if (!osMissing) {
    for (const key of Object.keys(sent)) if (results[key] === sent[key]) results[key] = null;
    // 點按與拖拉是累計的：送過的也要從累計裡拿掉，不然下一份又帶著。
    if (sent.input) resetInput();
    if (sent.dock) {
      dockMoves -= sent.dock.moves;
      results.dock = dockMoves ? { moves: dockMoves } : null;
    }
  }
  const names = Object.keys(sent).filter((key) => sent[key] !== null).map((key) => SECTION_NAME[key]);
  const sentNote = names.length ? `\n這一份有：${names.join('、')}。` : '\n這一份沒有新量到的數字：上次送過的不會再送，要重量才有。';
  const osNote = osMissing ? '\niOS 的版本還沒選：在最上面選好，再送一次。' : '';
  say('report-out', `${rejected?.length ? `送到了，但有 ${rejected.length} 段的格式不對、沒收（探針的 log 寫了是哪段）。` : '送到了，謝謝。'}${sentNote}${osNote}`);
}
