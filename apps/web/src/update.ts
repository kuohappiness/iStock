// 網頁 App 換新版（升級規劃第 3 題，使用者 2026-12-07 選「現在先做」）：
// - 外殼是快取優先（sw-template.js），新版的 service worker 在背景下載、裝好就接手；畫面上跑的還是舊的程式，要重新載入才換。
// - 新版接手時（controllerchange，而且這個頁面原本就有 service worker 管）上方出現「有新版本，點一下更新」，點了重新載入。
//   第一次安裝時也會接手，那時候本來就是最新的，不出現。
// - iPhone、iPad 的主畫面 App 多半是從背景切回來、不是重新打開，瀏覽器不會自己去看有沒有新版：
//   切回前景時、和開著的時候每 30 分鐘，主動問一次（只抓一個小的 sw.js）。
// - 協定和伺服器不合時（connection.ts），先拿到新版的外殼再重新載入，不然第一次載入拿到的還是快取裡舊的那一份。
const CHECK_EVERY_MS = 30 * 60_000;
/** 💡 切回前景時，距離上一次問不到這麼久就不問。 */
const MIN_GAP_MS = 60_000;

let lastCheck = 0;

async function registration(): Promise<ServiceWorkerRegistration | undefined> {
  if (!('serviceWorker' in navigator)) return undefined;
  return (await navigator.serviceWorker.getRegistration('/')) ?? undefined;
}

/** 問伺服器有沒有新版的 service worker；有的話瀏覽器在背景下載、裝好後接手（controllerchange）。 */
export async function checkForUpdate(): Promise<void> {
  lastCheck = Date.now();
  try { await (await registration())?.update(); } catch { /* 伺服器連不上：下次再問 */ }
}

function showBanner(): void {
  if (document.querySelector('.update-banner')) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'update-banner';
  button.textContent = '有新版本，點一下更新';
  button.addEventListener('click', () => location.reload());
  document.body.append(button);
}

/** 開機時呼叫一次：新版接手時顯示提示，切回前景與定時去問有沒有新版。 */
export function watchForUpdates(): void {
  if (!('serviceWorker' in navigator)) return;
  let controlled = navigator.serviceWorker.controller !== null;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (controlled) showBanner();
    controlled = true;
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastCheck >= MIN_GAP_MS) void checkForUpdate();
  });
  setInterval(() => { if (document.visibilityState === 'visible') void checkForUpdate(); }, CHECK_EVERY_MS);
}

/**
 * 協定不合、要重新載入之前：問一次新版，有的話等它接手（最多 timeoutMs）。
 * 逾時或沒有新版就直接回來，照樣重新載入；晚到的接手只會讓下一次載入拿到新版（新版的頁面不會再顯示提示）。
 */
export async function takeNewShell(timeoutMs = 10_000): Promise<void> {
  const reg = await registration().catch(() => undefined);
  if (!reg) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, timeoutMs);
    function done() {
      clearTimeout(timer);
      navigator.serviceWorker.removeEventListener('controllerchange', done);
      resolve();
    }
    navigator.serviceWorker.addEventListener('controllerchange', done);
    reg.update().then(() => { if (!reg.installing && !reg.waiting) done(); }, done);
  });
}
