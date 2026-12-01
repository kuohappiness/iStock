// 推播的訂閱與送出的佇列（docs/tasks/skeleton.md 4b 第 1 點；送出的加密與 VAPID 在第 5 段第 4 點）。
// - 端點只收已知推播服務的 HTTPS 網址（💡 Apple、Google、Mozilla、Microsoft 的推播網域），不准帳密、不准別的埠、不准 IP。
//   不然網站能把任意網址交給伺服器，讓伺服器替它送請求。被拒絕的端點不存、伺服器不對它送任何請求。
// - 送的時候不跟著轉址走（redirect: manual）：回 3xx 就當失敗、刪掉那個訂閱；404、410 表示訂閱沒了，也刪掉。
// - 通知 💡 只留 60 秒（TTL）：撤銷之前已經交給推播服務的可能晚到（4b 寫明做不到的事）。
// - 撤銷裝置：資料庫的訂閱在撤銷的同一個交易刪掉（userdata-db.ts）；這裡把那台還沒送出的通知從佇列拿掉。
// - 端點與加密的內容不寫進 log。
import type { Logger } from '../core/log.ts';
import type { Storage } from '../storage/storage.ts';
import type { PushSubscriptionRecord } from '../storage/userdata-db.ts';

/** 已知的推播服務：主機名稱完全一樣，或是它的子網域。 */
const PUSH_DOMAINS = ['push.apple.com', 'fcm.googleapis.com', 'push.services.mozilla.com', 'notify.windows.com'];
export const PUSH_TTL_SECONDS = 60;
const MAX_ENDPOINT = 2048;

export function isPushEndpoint(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_ENDPOINT) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port !== '') return false;
  const host = url.hostname.toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host) || /^[\d.]+$/.test(host)) return false;
  return PUSH_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

const isKey = (value: unknown, min: number, max: number): value is string => typeof value === 'string' && value.length >= min && value.length <= max && /^[A-Za-z0-9_-]+={0,2}$/.test(value);

export type SendOutcome = 'sent' | 'gone' | 'redirect' | 'failed';

/** 送一則已經加密好的通知（第 5 段接上 RFC 8291 的加密與 VAPID）。 */
export type PushTransport = (subscription: PushSubscriptionRecord, body: Uint8Array, headers: Record<string, string>) => Promise<SendOutcome>;

/** 用 fetch 送：不跟著轉址走。 */
export function fetchTransport(fetchImpl: typeof fetch = fetch): PushTransport {
  return async (subscription, body, headers) => {
    if (!isPushEndpoint(subscription.endpoint)) return 'failed';
    let response: Response;
    try {
      response = await fetchImpl(subscription.endpoint, { method: 'POST', body, headers: { ...headers, TTL: String(PUSH_TTL_SECONDS) }, redirect: 'manual' });
    } catch {
      return 'failed';
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.status >= 300 && response.status < 400) return 'redirect';
    if (response.type === 'opaqueredirect') return 'redirect';
    if (response.status === 404 || response.status === 410) return 'gone';
    return response.ok ? 'sent' : 'failed';
  };
}

export interface PushJob {
  deviceId: string;
  body: Uint8Array;
  headers: Record<string, string>;
}

export interface PushServiceOptions {
  storage: Pick<Storage, 'savePushSubscription' | 'deletePushSubscription' | 'pushSubscriptions'>;
  /** 沒有就不送（第 5 段之前）：排著的照樣排，撤銷時照樣取消。 */
  transport?: PushTransport | undefined;
  systemNow: () => number;
  log?: Logger | undefined;
}

export type SubscribeResult = { ok: true } | { ok: false; code: 'badSubscription' | 'badEndpoint' | 'revoked' };

export interface PushService {
  subscribe(deviceId: string, body: unknown): Promise<SubscribeResult>;
  unsubscribe(deviceId: string, endpoint: unknown): Promise<boolean>;
  /** 排一則通知給這幾台（內容已經加密好）。 */
  enqueue(jobs: readonly PushJob[]): void;
  /** 這幾台還沒送出的通知全部取消。 */
  cancelDevices(ids: readonly string[]): void;
  readonly queued: number;
  /** 等佇列送完（測試用）。 */
  idle(): Promise<void>;
}

export function createPushService(options: PushServiceOptions): PushService {
  const { storage, log } = options;
  let queue: PushJob[] = [];
  let running: Promise<void> | undefined;
  const cancelled = new Set<string>();

  const drain = async () => {
    while (queue.length) {
      const job = queue.shift()!;
      if (!options.transport) continue;
      const subscriptions = await storage.pushSubscriptions(job.deviceId).catch(() => []);
      for (const subscription of subscriptions) {
        // 送之前那台被撤銷了：取消的時候已經從佇列拿掉；這裡再看一次佇列外的那一則。
        if (cancelled.has(job.deviceId)) break;
        const outcome = await options.transport(subscription, job.body, job.headers);
        if (outcome === 'gone' || outcome === 'redirect') {
          await storage.deletePushSubscription(subscription.endpoint).catch(() => false);
          log?.warn('push.subscription-dropped', { outcome });
        } else if (outcome === 'failed') {
          log?.warn('push.send-failed');
        }
      }
    }
  };

  const kick = () => {
    running ??= drain().catch((error: unknown) => log?.error('push.drain-failed', error)).finally(() => {
      running = undefined;
      cancelled.clear();
      if (queue.length) kick();
    });
  };

  return {
    async subscribe(deviceId, body) {
      if (typeof body !== 'object' || body === null) return { ok: false, code: 'badSubscription' };
      const { endpoint, keys } = body as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
      if (!isPushEndpoint(endpoint)) {
        log?.warn('push.endpoint-rejected');
        return { ok: false, code: 'badEndpoint' };
      }
      if (typeof keys !== 'object' || keys === null || !isKey(keys.p256dh, 80, 100) || !isKey(keys.auth, 16, 32)) return { ok: false, code: 'badSubscription' };
      const saved = await storage.savePushSubscription({ deviceId, endpoint, p256dh: keys.p256dh, auth: keys.auth, createdAt: options.systemNow() });
      return saved ? { ok: true } : { ok: false, code: 'revoked' };
    },
    async unsubscribe(deviceId, endpoint) {
      if (typeof endpoint !== 'string') return false;
      const mine = (await storage.pushSubscriptions(deviceId)).some((s) => s.endpoint === endpoint);
      return mine ? storage.deletePushSubscription(endpoint) : false;
    },
    enqueue(jobs) {
      queue.push(...jobs);
      kick();
    },
    cancelDevices(ids) {
      const set = new Set(ids);
      for (const id of ids) cancelled.add(id);
      queue = queue.filter((job) => !set.has(job.deviceId));
    },
    get queued() { return queue.length; },
    async idle() { while (running) await running; },
  };
}
