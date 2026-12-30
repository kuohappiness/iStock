// 對兩個網站的請求（docs/tasks/twse-tpex-adapter.md 3.4）：
// - 一個網站同一時間只有一個請求，兩個請求之間至少 💡 2 秒；每個網站各算各的。
//   OpenAPI 的「被擋」和網頁報表分開算：報表被擋的那幾天 OpenAPI 照抓，OpenAPI 成功也不會讓報表提早再試。櫃買的兩種在同一台主機，排隊與間隔一起。
// - 被擋（HTTP 403、429，或回的不是 JSON，像封鎖頁）：這個網站停 💡 10 分鐘，再一次 1 小時，之後加倍、最多 6 小時；停的時候直接回 blocked，
//   不等（呼叫的人換做別的事）。成功一次就歸零。
// - 只送日期與表單；User-Agent 用一般的名稱，不帶使用者或電腦的資訊（E-9）。
import type { Venue } from './parse.ts';

export type Site = Venue | `${Venue}-OPENAPI`;
/** 在同一台主機上的排同一隊。 */
const laneOf = (site: Site): Site => (site === 'TPEX-OPENAPI' ? 'TPEX' : site);

export const USER_AGENT = 'Mozilla/5.0 (compatible; istock-history/0.1)';
export const MIN_GAP_MS = 2_000;
const BACKOFF_MS = [10 * 60_000, 60 * 60_000];
const BACKOFF_MAX_MS = 6 * 60 * 60_000;

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

export class BlockedError extends Error {
  override name = 'BlockedError';
  readonly venue: Site;
  readonly until: number;
  constructor(venue: Site, until: number) {
    super(`${venue} 的網站暫時擋住了`);
    this.venue = venue;
    this.until = until;
  }
}

export class NetworkError extends Error {
  override name = 'NetworkError';
}

export interface SiteClientOptions {
  fetch?: FetchLike;
  /** 毫秒。 */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  minGapMs?: number;
  signal?: AbortSignal;
}

export interface SiteState {
  requests: number;
  blocks: number;
  blockedUntil: number;
}

export interface SiteRequest { url: string; form?: Record<string, string>; signal?: AbortSignal }

export interface SiteClient {
  /** signal 停了：還沒送的不送，送出去的不等，丟出 signal 的原因。 */
  request(venue: Site, req: SiteRequest): Promise<unknown>;
  state(venue: Site): SiteState;
}

const defaultSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason); return; }
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(t); reject(signal?.reason); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

export function createSiteClient(options: SiteClientOptions = {}): SiteClient {
  const doFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const gap = options.minGapMs ?? MIN_GAP_MS;
  const sites = new Map<Site, { streak: number; state: SiteState }>();
  const lanes = new Map<Site, { queue: Promise<unknown>; last: number }>();
  const site = (venue: Site) => {
    let s = sites.get(venue);
    if (!s) { s = { streak: 0, state: { requests: 0, blocks: 0, blockedUntil: 0 } }; sites.set(venue, s); }
    return s;
  };

  const lane = (venue: Site) => {
    const key = laneOf(venue);
    let l = lanes.get(key);
    if (!l) { l = { queue: Promise.resolve(), last: -Infinity }; lanes.set(key, l); }
    return l;
  };

  const once = async (venue: Site, req: SiteRequest): Promise<unknown> => {
    const s = site(venue);
    const l = lane(venue);
    const signals = [options.signal, req.signal].filter((x) => x !== undefined);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    signal?.throwIfAborted();
    if (now() < s.state.blockedUntil) throw new BlockedError(venue, s.state.blockedUntil);
    const wait = l.last + gap - now();
    if (wait > 0) await sleep(wait, signal);
    l.last = now();
    s.state.requests++;
    const headers: Record<string, string> = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
    const init: Parameters<FetchLike>[1] = { method: req.form ? 'POST' : 'GET', headers };
    if (req.form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; init.body = new URLSearchParams(req.form).toString(); }
    if (signal) init.signal = signal;
    let status: number;
    let text: string;
    try {
      const res = await doFetch(req.url, init);
      status = res.status;
      text = await res.text();
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new NetworkError(`${venue} 的網站連不上`);
    } finally {
      l.last = now();
    }
    let body: unknown;
    let parsed = false;
    if (status === 200) {
      try { body = JSON.parse(text); parsed = true; } catch { /* 不是 JSON：多半是封鎖頁 */ }
    }
    if (status === 403 || status === 429 || (status === 200 && !parsed)) {
      const ms = Math.min(BACKOFF_MS[s.streak] ?? (BACKOFF_MS[BACKOFF_MS.length - 1]! * 2 ** (s.streak - BACKOFF_MS.length + 1)), BACKOFF_MAX_MS);
      s.streak++;
      s.state.blocks++;
      s.state.blockedUntil = now() + ms;
      throw new BlockedError(venue, s.state.blockedUntil);
    }
    if (status !== 200) throw new NetworkError(`${venue} 的網站回 HTTP ${status}`);
    s.streak = 0;
    return body;
  };

  return {
    request(venue, req) {
      const l = lane(venue);
      const run = l.queue.then(() => once(venue, req), () => once(venue, req));
      l.queue = run.catch(() => undefined);
      return run;
    },
    state: (venue) => ({ ...site(venue).state }),
  };
}
