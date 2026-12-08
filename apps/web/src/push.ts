// 推播（docs/tasks/skeleton.md 5c 第 4 點）：訂閱、測試通知，與金鑰換了之後自動重新訂閱（5-18）。
// - 伺服器的公鑰（VAPID）會換（保管處重建、伺服器搬家）：原本的訂閱就失效、通知靜靜地收不到。
//   App 每次打開時比對伺服器現在的公鑰和訂閱時用的那一把（存在裝置上），不一樣就退掉舊的、用新的重新訂閱。
import * as api from './data/api.ts';

const KEY = 'istock.push.key';

const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

const toBytes = (b64url: string): Uint8Array<ArrayBuffer> => {
  const text = atob(b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64url.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(text.length));
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
};

async function registration(): Promise<ServiceWorkerRegistration | undefined> {
  if (!supported()) return undefined;
  return (await navigator.serviceWorker.getRegistration('/')) ?? undefined;
}

export async function pushStatus(): Promise<string> {
  if (!supported()) return '這個瀏覽器不支援通知（iPhone、iPad 要從主畫面打開）';
  const reg = await registration();
  if (!reg) return '還沒準備好（重新整理再試一次）';
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return Notification.permission === 'denied' ? '通知被封鎖了（到瀏覽器的設定打開）' : '還沒開啟';
  return '已開啟';
}

/** 這台有沒有訂了推播（提醒面板的提示用）：不支援、沒訂都算沒有。 */
export async function pushEnabled(): Promise<boolean> {
  try {
    const reg = await registration();
    return !!(await reg?.pushManager.getSubscription());
  } catch {
    return false;
  }
}

async function subscribe(reg: ServiceWorkerRegistration, publicKey: string): Promise<boolean> {
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toBytes(publicKey) });
  const ok = await api.pushSubscribe(sub.toJSON());
  if (ok) try { localStorage.setItem(KEY, publicKey); } catch { /* 下次打開會再比對一次 */ }
  return ok;
}

export async function enablePush(): Promise<string> {
  const reg = await registration();
  if (!reg) return '這個瀏覽器不支援通知。';
  if ((await Notification.requestPermission()) !== 'granted') return '沒有允許通知。';
  const key = await api.pushKey().catch(() => undefined);
  if (!key?.enabled || !key.publicKey) return '伺服器沒有開啟推播。';
  const old = await reg.pushManager.getSubscription();
  if (old) { await api.pushUnsubscribe(old.endpoint).catch(() => false); await old.unsubscribe(); }
  return (await subscribe(reg, key.publicKey)) ? '通知開啟了。' : '伺服器沒有收下這個訂閱。';
}

/** 開 App 時：有訂閱、而且伺服器的公鑰和訂閱時的不一樣，就重新訂閱（5-18）。一樣就什麼都不做。 */
export async function resubscribeIfKeyChanged(): Promise<'unchanged' | 'resubscribed' | 'none'> {
  const reg = await registration();
  const sub = await reg?.pushManager.getSubscription();
  if (!reg || !sub) return 'none';
  const key = await api.pushKey().catch(() => undefined);
  if (!key?.enabled || !key.publicKey) return 'none';
  let stored: string | null = null;
  try { stored = localStorage.getItem(KEY); } catch { /* 當成不知道：重新訂閱 */ }
  if (stored === key.publicKey) return 'unchanged';
  await api.pushUnsubscribe(sub.endpoint).catch(() => false);
  await sub.unsubscribe().catch(() => false);
  return (await subscribe(reg, key.publicKey)) ? 'resubscribed' : 'none';
}

export async function sendTestPush(): Promise<string> {
  // 這台還沒訂閱時伺服器沒有對象可送，測試通知會靜靜丟掉：先提醒開啟（第 7 段 iPhone 實機）。
  const reg = supported() ? await registration() : undefined;
  if (!(await reg?.pushManager.getSubscription())) return '這台還沒開啟通知：先按「開啟通知」並允許，再送測試通知。';
  const result = await api.pushTest().catch(() => undefined);
  if (!result) return '連不上伺服器。';
  return result.ok ? '10 秒後會收到一則測試通知（App 在背景時才看得到）。' : '已經排了一則還沒送，或伺服器沒有開啟推播。';
}
