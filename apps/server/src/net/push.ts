// 推播的訂閱與送出的佇列（docs/tasks/skeleton.md 4b 第 1 點；送出的加密與 VAPID 在 webpush.ts，第 5 段 5c 第 4 點）。
// - 端點只收已知推播服務的 HTTPS 網址（💡 Apple、Google、Mozilla、Microsoft 的推播網域），不准帳密、不准別的埠、不准 IP。
//   不然網站能把任意網址交給伺服器，讓伺服器替它送請求。被拒絕的端點不存、伺服器不對它送任何請求。
// - 送的時候不跟著轉址走（redirect: manual）：回 3xx 就當失敗、刪掉那個訂閱；404、410 表示訂閱沒了，也刪掉。
// - 通知 💡 只留 60 秒（TTL）：撤銷之前已經交給推播服務的可能晚到（4b 寫明做不到的事）。
// - 撤銷裝置：資料庫的訂閱在撤銷的同一個交易刪掉（userdata-db.ts）；這裡把那台還沒開始送的、等著重送的拿掉，
//   之後不再對它開新的請求（包括重送）。已經交給推播服務的那一則擋不住（骨架 4b 寫明做不到的事）。
// - 不排隊（第一批 4b 第 3 點）：每台裝置各自一條佇列、同一台一次只送一則，不同裝置同時送（💡 最多 4 個）；
//   一則逾時（webpush.ts 每則 15 秒）只卡住那一台。同一台的提醒排在其他通知前面。
// - 重送：帶 retryUntil 的，送不出去（逾時、連不上、5xx、429）從上一次失敗算起 💡 5、10、20、40 秒後再送，
//   之後每 40 秒，下一次會超過 retryUntil 就停（到價提醒是觸發後 5 分鐘）。推播服務明白拒絕（其他 4xx）的不重送。
// - 取消（第一批 4c 第 1 點）：帶 key 的，cancel(key) 拿掉還沒開始送的、等著重送的（例如「行情中斷」還沒送到就接回了，
//   改送合成的一則）；正在送的那一次擋不住，送到了照樣回報，沒送到就結束、不再重送。
// - 端點與加密的內容不寫進 log。
import type { Logger } from '../core/log.ts';
import { realTimers, type Timers } from '../core/scheduler.ts';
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

export type SendOutcome = 'sent' | 'gone' | 'redirect' | 'rejected' | 'failed';

/** 送一則通知給一個訂閱：加密（RFC 8291）、簽 VAPID、送出（webpush.ts 的 webPushTransport）。payload 是還沒加密的內容。
 * failed 是可以再試的（逾時、連不上、5xx、429）；rejected 是推播服務或這邊明白不收的（其他 4xx、端點或金鑰壞了），不重送。 */
export type PushTransport = (subscription: PushSubscriptionRecord, payload: Uint8Array) => Promise<SendOutcome>;

/** 同時送的上限（不同裝置）。 */
export const PUSH_CONCURRENCY = 4;
/** 重送的間隔（毫秒）：第 n 次失敗後等 RETRY_DELAYS_MS[n-1]，之後都等最後一個。 */
export const PUSH_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 40_000] as const;

export interface PushResult {
  /** 這台任何一個訂閱送到就是 true。 */
  sent: boolean;
  /** 送到的那一次：交給推播服務、推播服務回應的時間（systemNow，微秒；B1-4-10）。 */
  handedAt?: number;
  respondedAt?: number;
  /** 送了幾次（沒送出任何請求是 0）。 */
  attempts: number;
  /** 伺服器關閉時放棄的（不是送不出去）。 */
  aborted?: boolean;
  /** 被 cancel(key) 取消的。 */
  cancelled?: boolean;
}

export interface PushJob {
  deviceId: string;
  /** 還沒加密的內容（每個訂閱各自加密）。 */
  payload: Uint8Array;
  /** alert 排在同一台的其他通知前面（第一批 4b 第 3 點）。 */
  priority?: 'alert' | 'normal';
  /** 送不出去就重送，直到這個時間（systemNow，微秒）；沒有就只送一次。 */
  retryUntil?: number;
  /** 取消用（cancel）：同一個 key 的一起取消。 */
  key?: string;
  /** 送完（或放棄、取消、沒得送）之後告訴呼叫的人，只呼叫一次。 */
  done?: (result: PushResult) => void;
}

export interface PushServiceOptions {
  storage: Pick<Storage, 'savePushSubscription' | 'deletePushSubscription' | 'pushSubscriptions'>;
  /** 沒有就不送（保管處存不了 VAPID 的金鑰時，例如 Linux）：排進來的直接丟掉。 */
  transport?: PushTransport | undefined;
  systemNow: () => number;
  timers?: Timers | undefined;
  /** 同時送的上限（測試用）。 */
  concurrency?: number | undefined;
  log?: Logger | undefined;
}

export type SubscribeResult = { ok: true } | { ok: false; code: 'badSubscription' | 'badEndpoint' | 'revoked' };

export interface PushService {
  subscribe(deviceId: string, body: unknown): Promise<SubscribeResult>;
  unsubscribe(deviceId: string, endpoint: unknown): Promise<boolean>;
  /** 排通知（內容還沒加密，送的時候每個訂閱各自加密）。 */
  enqueue(jobs: readonly PushJob[]): void;
  /** 這幾台還沒開始送的、等著重送的全部取消，之後也不再送（撤銷配對）。 */
  cancelDevices(ids: readonly string[]): void;
  /** 帶這個 key 的、還沒開始送的與等著重送的取消（正在送的那一次擋不住）。 */
  cancel(key: string): void;
  /** 還沒送完的則數：排著的加上等著重送的（不含正在送的）。 */
  readonly queued: number;
  /** 正在送的則數。 */
  readonly inFlight: number;
  /** 等到沒有排著、沒有正在送的（等著重送的不算；測試用）。 */
  idle(): Promise<void>;
  /** 停掉：等著重送的、排著的都放棄（伺服器關閉）。 */
  close(): void;
}

interface Entry {
  job: PushJob;
  attempts: number;
  failures: number;
  /** 推播服務明白拒絕的端點：重送時跳過（重送時照當時的訂閱送，中間換了端點也送得到）。 */
  skip: Set<string>;
  timer?: unknown;
  /** 正在送的時候被 cancel(key) 取消：這一次沒送到就結束，不排重送。 */
  cancelled?: boolean;
}

export function createPushService(options: PushServiceOptions): PushService {
  const { storage, log } = options;
  const timers = options.timers ?? realTimers;
  const limit = Math.max(1, options.concurrency ?? PUSH_CONCURRENCY);
  /** 每台裝置排著的（照順序；提醒在前）。 */
  const queues = new Map<string, Entry[]>();
  /** 正在送的那一台。 */
  const busy = new Set<string>();
  /** 等著重送的。 */
  const retrying = new Set<Entry>();
  /** 正在送的（cancel 要標記它們）。 */
  const sending = new Set<Entry>();
  /** 撤銷過的裝置：之後不再對它開新的請求。撤銷的裝置不會再配回來（重新配對是新的裝置），所以一直留著。 */
  const revoked = new Set<string>();
  let closed = false;
  let idleWaiters: (() => void)[] = [];

  const finish = (entry: Entry, result: Omit<PushResult, 'attempts'>) => {
    try { entry.job.done?.({ ...result, attempts: entry.attempts }); } catch (error) { log?.error('push.done-failed', error); }
  };

  const queuedCount = () => {
    let n = retrying.size;
    for (const queue of queues.values()) n += queue.length;
    return n;
  };

  const checkIdle = () => {
    if (busy.size) return;
    for (const queue of queues.values()) if (queue.length) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  };

  const place = (entry: Entry) => {
    const id = entry.job.deviceId;
    let queue = queues.get(id);
    if (!queue) { queue = []; queues.set(id, queue); }
    if (entry.job.priority === 'alert') {
      // 排在其他提醒後面、一般通知前面。
      const at = queue.findIndex((e) => e.job.priority !== 'alert');
      if (at < 0) queue.push(entry); else queue.splice(at, 0, entry);
    } else {
      queue.push(entry);
    }
  };

  /** 挑下一台：佇列頭是提醒的先；同一種裡照排進來的順序（送完一則的那台排到最後，不會一直插隊）。 */
  const next = (): string | undefined => {
    let normal: string | undefined;
    for (const [id, queue] of queues) {
      if (busy.has(id) || !queue.length) continue;
      if (queue[0]!.job.priority === 'alert') return id;
      normal ??= id;
    }
    return normal;
  };

  const pump = () => {
    if (closed) return;
    while (busy.size < limit) {
      const id = next();
      if (id === undefined) break;
      const queue = queues.get(id)!;
      const entry = queue.shift()!;
      // 拿掉再放回去：這台排到最後。
      queues.delete(id);
      if (queue.length) queues.set(id, queue);
      busy.add(id);
      sending.add(entry);
      void attempt(entry).finally(() => {
        sending.delete(entry);
        busy.delete(id);
        pump();
        checkIdle();
      });
    }
  };

  /** 送一次：每個要送的訂閱各送一次；任何一個送到就完成，全部都是可以再試的失敗才排重送。 */
  const attempt = async (entry: Entry) => {
    const { job } = entry;
    let sent = false;
    let retryable = false;
    let handedAt: number | undefined;
    let respondedAt: number | undefined;
    try {
      if (!options.transport || revoked.has(job.deviceId)) { finish(entry, { sent: false }); return; }
      let subscriptions: PushSubscriptionRecord[];
      try {
        subscriptions = (await storage.pushSubscriptions(job.deviceId)).filter((s) => !entry.skip.has(s.endpoint));
      } catch (error) {
        // 資料庫一時讀不到：可以再試（推播服務本身可能好好的）。
        log?.warn('push.subscriptions-failed');
        subscriptions = [];
        retryable = true;
      }
      for (const subscription of subscriptions) {
        // 查訂閱的時候那台被撤銷了：不送（R1-S10）；被取消了（例如行情接回，改送合成的一則）也不送下一個訂閱。
        if (revoked.has(job.deviceId) || closed || entry.cancelled) break;
        entry.attempts++;
        const handed = options.systemNow();
        const outcome = await options.transport(subscription, job.payload);
        const responded = options.systemNow();
        if (outcome === 'sent') {
          if (!sent) { handedAt = handed; respondedAt = responded; }
          sent = true;
        } else if (outcome === 'gone' || outcome === 'redirect') {
          await storage.deletePushSubscription(subscription.endpoint).catch(() => false);
          log?.warn('push.subscription-dropped', { outcome });
        } else if (outcome === 'rejected') {
          entry.skip.add(subscription.endpoint);
          log?.warn('push.send-rejected');
        } else {
          retryable = true;
          log?.warn('push.send-failed');
        }
      }
    } catch (error) {
      log?.error('push.send-error', error);
    }
    if (!sent && closed) { finish(entry, { sent: false, aborted: true }); return; }
    // 送的途中被取消（例如行情接回了，改送合成的一則）：沒送到就結束，不再重送。
    if (!sent && entry.cancelled) { finish(entry, { sent: false, cancelled: true }); return; }
    if (sent || !retryable || !scheduleRetry(entry)) {
      finish(entry, sent ? { sent, ...(handedAt === undefined ? {} : { handedAt }), ...(respondedAt === undefined ? {} : { respondedAt }) } : { sent: false });
    }
  };

  /** 排下一次重送；超過期限、撤銷了、停掉了就回 false（呼叫的人記成沒送到）。 */
  const scheduleRetry = (entry: Entry) => {
    const { job } = entry;
    if (job.retryUntil === undefined || closed || revoked.has(job.deviceId)) return false;
    entry.failures++;
    const delay = PUSH_RETRY_DELAYS_MS[Math.min(entry.failures, PUSH_RETRY_DELAYS_MS.length) - 1]!;
    if (options.systemNow() + delay * 1000 > job.retryUntil) return false;
    retrying.add(entry);
    entry.timer = timers.setTimeout(() => {
      retrying.delete(entry);
      entry.timer = undefined;
      // 撤銷與關機時已經清掉計時器、結束了那一則，照理走不到；走到了也不再結束一次（done 只叫一次）。
      if (closed || revoked.has(job.deviceId)) { log?.warn('push.retry-after-stop'); return; }
      place(entry);
      pump();
    }, delay);
    return true;
  };

  const drop = (entry: Entry) => {
    if (entry.timer !== undefined) timers.clearTimeout(entry.timer);
    entry.timer = undefined;
    retrying.delete(entry);
    finish(entry, { sent: false });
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
      for (const job of jobs) {
        const entry: Entry = { job, attempts: 0, failures: 0, skip: new Set() };
        // 關機途中排進來的：標成關機放棄（到價提醒的紀錄留在待送，重開時補送）。
        if (closed) { finish(entry, { sent: false, aborted: true }); continue; }
        if (revoked.has(job.deviceId) || !options.transport) { finish(entry, { sent: false }); continue; }
        place(entry);
      }
      pump();
    },
    cancelDevices(ids) {
      for (const id of ids) {
        revoked.add(id);
        const queue = queues.get(id);
        queues.delete(id);
        for (const entry of queue ?? []) finish(entry, { sent: false });
      }
      for (const entry of [...retrying]) if (revoked.has(entry.job.deviceId)) drop(entry);
      checkIdle();
    },
    cancel(key) {
      for (const entry of sending) if (entry.job.key === key) entry.cancelled = true;
      for (const [id, queue] of [...queues]) {
        const keep = queue.filter((entry) => entry.job.key !== key);
        if (keep.length === queue.length) continue;
        for (const entry of queue) if (entry.job.key === key) finish(entry, { sent: false, cancelled: true });
        if (keep.length) queues.set(id, keep); else queues.delete(id);
      }
      for (const entry of [...retrying]) {
        if (entry.job.key !== key) continue;
        if (entry.timer !== undefined) timers.clearTimeout(entry.timer);
        entry.timer = undefined;
        retrying.delete(entry);
        finish(entry, { sent: false, cancelled: true });
      }
      checkIdle();
    },
    get queued() { return queuedCount(); },
    get inFlight() { return busy.size; },
    idle() {
      return new Promise<void>((resolve) => { idleWaiters.push(resolve); checkIdle(); });
    },
    close() {
      closed = true;
      for (const entry of [...retrying]) {
        if (entry.timer !== undefined) timers.clearTimeout(entry.timer);
        retrying.delete(entry);
        finish(entry, { sent: false, aborted: true });
      }
      for (const queue of queues.values()) for (const entry of queue) finish(entry, { sent: false, aborted: true });
      queues.clear();
      checkIdle();
    },
  };
}
