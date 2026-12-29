// 網頁 App 的開機（docs/tasks/skeleton.md 5a）：
// 1. 註冊 service worker（外殼的離線快取）；有新版時上方出現「點一下更新」（update.ts）。
// 2. 沒配對過（裝置上沒有配對的 id）→ 配對頁。
// 3. 打開這個配對的 IndexedDB；💡 14 天沒有通過伺服器的驗證就先清掉全部快取（D-004 第 6 點、5-10）。
// 4. 資料中心開始（商品清單、自選股、快照、WebSocket），掛上版面：寬的畫面用多面板，窄的（手機）用單欄。
// 5. 點到價提醒的通知（第一批 4d 第 3 點）：App 沒開時打開 /?instrument=<代碼>，開著時 service worker 送 {type:'open', url}；
//    兩種都切到那一檔的個股頁（連動群組 A；手機滑到個股那一頁）。service worker 送來的一開機就聽、先排著，商品清單到了再切；
//    手機的版面還沒建好的話，BoardNav 記著、建好再滑（審查 M4）。
// 任何要鑰匙的請求回 401（配對撤銷）：清掉 IndexedDB 與裝置上存的東西，重新載入（記憶體也一起清掉）→ 配對頁。
import { mount } from 'svelte';
import { createAccountHub } from './data/account.ts';
import { DataCenter, hostOf } from './data/center.ts';
import { Cache, deleteAllCaches, expired } from './data/idb.ts';
import { BoardNav } from './layout/nav.ts';
import { Links } from './links.ts';
import { groupTypes, indicatorList, loadGroup, loadIndicator, readsAccount } from './modules.ts';
import { createPrivacy } from './privacy.ts';
import type { PrivacyEnv } from './privacy.ts';
import { PerfRecorder } from './perf/recorder.ts';
import { resubscribeIfKeyChanged } from './push.ts';
import { APPEARANCE_KEY } from './theme.ts';
import App from './ui/App.svelte';
import Pair from './ui/Pair.svelte';
import { watchForUpdates } from './update.ts';

export const DEVICE_KEY = 'istock.device';
/** 💡 畫面寬度小於這個（CSS 像素）用手機的單欄版面。 */
export const PHONE_MAX_WIDTH = 700;

/** 撤銷配對時留著的：只是這台裝置的外觀，沒有資料。 */
const KEEP_ON_UNPAIR = new Set<string>([APPEARANCE_KEY]);

/** 清掉裝置上這個 App 存的一切（撤銷、換配對）：IndexedDB、localStorage（版面、選的股票、效能紀錄）。 */
export async function forgetDevice(): Promise<void> {
  let deviceId: string | null = null;
  try { deviceId = localStorage.getItem(DEVICE_KEY); } catch { /* 沒有 localStorage */ }
  await deleteAllCaches(deviceId ? [deviceId] : []).catch(() => undefined);
  // localStorage 最後清：刪資料庫的這段時間裡畫面還可能寫進去（例如連動群組、效能紀錄），先清的話會被寫回、帶到下一次配對（審查 R1-N1）。
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith('istock.') && !KEEP_ON_UNPAIR.has(key)) localStorage.removeItem(key);
  } catch { /* 沒有 localStorage */ }
}

/** 網址裡要看的那一檔（/?instrument=<代碼>）：認得的代碼才回。 */
export function instrumentFromUrl(url: string, known: (id: string) => boolean): string | undefined {
  try {
    const id = new URL(url, location.origin).searchParams.get('instrument');
    return id && known(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** 遮住金額的開關要看的（privacy.ts）：進背景、回前景在捕捉階段就叫，比別的程式先遮上。 */
const privacyEnv = (): PrivacyEnv => ({
  storage: (() => { try { return localStorage; } catch { return undefined; } })(),
  hidden: () => document.visibilityState === 'hidden',
  onVisibility: (fn) => {
    document.addEventListener('visibilitychange', fn, true);
    window.addEventListener('pagehide', fn, true);
    window.addEventListener('pageshow', (e) => { if (e.persisted) fn(); }, true);
  },
  onStorage: (fn) => { window.addEventListener('storage', (e) => fn(e.key)); },
});

function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator) || import.meta.env.DEV) return;
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((error: unknown) => console.warn('service worker 註冊失敗', error));
  watchForUpdates();
}

export async function boot(target: HTMLElement): Promise<void> {
  registerServiceWorker();
  let deviceId: string | null = null;
  try { deviceId = localStorage.getItem(DEVICE_KEY); } catch { /* 當成沒配對 */ }
  if (!deviceId) {
    await deleteAllCaches().catch(() => undefined);
    mount(Pair, { target, props: { onPaired: (id: string) => { try { localStorage.setItem(DEVICE_KEY, id); } catch { /* 下次要重新配對 */ } location.replace('/'); } } });
    return;
  }

  // 點通知送來的：一開機就聽，商品清單還沒到之前先排著。
  const opens: string[] = [];
  let openInstrument: ((url: string) => void) | undefined;
  navigator.serviceWorker?.addEventListener('message', (event: MessageEvent<{ type?: string; url?: unknown }>) => {
    if (event.data?.type !== 'open' || typeof event.data.url !== 'string') return;
    if (openInstrument) openInstrument(event.data.url); else opens.push(event.data.url);
  });

  let cache: Cache | undefined;
  try {
    cache = await Cache.open(deviceId);
    if (expired(await cache.validatedAt(), Date.now())) {
      cache.close();
      await deleteAllCaches([deviceId]);
      cache = await Cache.open(deviceId);
    }
  } catch {
    cache = undefined; // 沒有 IndexedDB（隱私模式）：只用記憶體
  }

  const phone = window.matchMedia(`(max-width: ${PHONE_MAX_WIDTH}px)`).matches;
  let unpairing = false;
  const center = new DataCenter({
    cache,
    deviceId,
    loadIndicator,
    indicators: indicatorList,
    groupModules: [...new Set(groupTypes.map((g) => g.module))],
    retryHidden: !phone,
    onUnauthorized: () => {
      if (unpairing) return;
      unpairing = true;
      center.stop();
      cache?.close();
      void forgetDevice().finally(() => location.replace('/'));
    },
    onIncompatible: () => { document.body.dataset.incompatible = '1'; },
  });
  const privacy = createPrivacy(privacyEnv());
  const account = createAccountHub(center, readsAccount, privacy);
  // 自動群組（自選股第 5 段）：開 App 時就建好提供者（例如最近看過要一直記），不等自選股面板打開
  void hostOf(center).autoGroups.start(groupTypes, loadGroup, (module) => {
    const access = account.accountFor(module);
    return { data: center, settings: center.settingsFor(module), ...(access ? { account: access } : {}) };
  });
  const recorder = new PerfRecorder({
    marketNow: () => center.now(),
    rttMs: () => center.rttMs(),
    takeFromBackground: () => { const v = center.fromBackground; center.fromBackground = false; return v; },
  });
  const links = new Links({
    onViewing: (ids) => center.setViewing(ids),
    onBegin: (instrument, input) => { void recorder.begin(instrument, input); },
  });
  const nav = new BoardNav();
  mount(App, { target, props: { center, account, privacy, recorder, links, phone, nav } });
  await center.start();
  // 群組還沒選過股票：A 用自選股的第一檔、B 用第二檔。自選股還不夠的時候，加了再選（B 不和 A 選同一檔）。
  const ensure = () => {
    const items = center.watchlist.groups()[0]?.items ?? [];
    links.ensure('A', items[0]);
    links.ensure('B', items[1]);
  };
  // 點通知打開的：先切到那一檔、換到個股頁，再補沒選過的群組；網址拿掉參數（重新整理不會又切一次）。
  openInstrument = (url: string) => {
    const id = instrumentFromUrl(url, (x) => center.info(x) !== undefined);
    if (!id) return;
    links.select('A', id, { timeStamp: performance.now(), kind: 'pointer', repeat: false });
    nav.request('stock');
  };
  if (location.search) {
    openInstrument(location.href);
    history.replaceState(null, '', location.pathname + location.hash);
  }
  for (const url of opens.splice(0)) openInstrument(url);
  ensure();
  center.watchlist.onChange(ensure);
  void resubscribeIfKeyChanged().catch(() => undefined);
  window.dispatchEvent(new Event('istock:ready'));
}
