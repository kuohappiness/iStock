// 對伺服器的 HTTP（docs/tasks/skeleton.md 4a 的表）。裝置的鑰匙在 HttpOnly 的 cookie 裡，程式碰不到，也不需要碰。
// 任何一個要鑰匙的請求回 401：這台裝置的配對已經撤銷（或鑰匙失效），交給 onUnauthorized（清掉快取、回配對頁，5-10）。
import { decodeBars, decodeSnapshots } from '@istock/sdk';
import type { ActionsResponse, AlertsResponse, DeletedDrawingsResponse, DrawingsResponse, Bar, InstrumentId, InstrumentInfo, InstrumentsResponse, Micros, SearchResponse, Snapshot, UserSettings, Watchlist } from '@istock/sdk';

export class Unauthorized extends Error {
  constructor() { super('這台裝置的配對已經失效'); }
}

/** 連不上伺服器（網路斷了、伺服器關了）。 */
export class Offline extends Error {
  constructor() { super('連不上伺服器'); }
}

let onUnauthorized: () => void = () => undefined;
export const setUnauthorizedHandler = (fn: () => void) => { onUnauthorized = fn; };

/** 這次的請求數（效能紀錄的「同一檔在日與還原日之間切換不發出新的網路請求」用）。 */
export const requestCount = { value: 0 };

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  requestCount.value++;
  let res: Response;
  try {
    res = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...init });
  } catch {
    throw new Offline();
  }
  if (res.status === 401) {
    onUnauthorized();
    throw new Unauthorized();
  }
  return res;
}

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await call(path, init);
  if (!res.ok) throw new Error(`伺服器回 ${res.status}`);
  return (await res.json()) as T;
}

export async function pair(code: string, standalone: boolean): Promise<{ ok: boolean; deviceId?: string }> {
  let res: Response;
  try {
    res = await fetch('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, standalone }), credentials: 'same-origin' });
  } catch {
    throw new Offline();
  }
  if (res.status === 400) return { ok: false };
  if (!res.ok) throw new Error(`伺服器回 ${res.status}`);
  return (await res.json()) as { ok: boolean; deviceId?: string };
}

export const instruments = () => json<InstrumentsResponse>('/api/instruments');
/** 清單留在伺服器的市場（美股）：照打的字找，或一次問幾個代號（只回完全一樣的）。💡 5 秒沒回就當成沒問到。 */
export const searchInstruments = async (ask: { q: string } | { codes: readonly string[] }): Promise<InstrumentInfo[]> =>
  (await json<SearchResponse>(`/api/search?${new URLSearchParams('q' in ask ? { q: ask.q } : { codes: ask.codes.join() })}`, { signal: AbortSignal.timeout(5_000) })).instruments;
/** 💡 10 秒拿不到就當成連不上（被擋之後重拿清單時，網路卡住也不會一直等；審查 m10）。 */
export const watchlist = () => json<Watchlist>('/api/watchlist', { signal: AbortSignal.timeout(10_000) });
export const alerts = () => json<AlertsResponse>('/api/alerts', { signal: AbortSignal.timeout(10_000) });
/** 跟著人走的設定（docs/tasks/ma-lines.md 3.8）。 */
export const settings = () => json<UserSettings>('/api/settings', { signal: AbortSignal.timeout(10_000) });
/** 畫的線（畫線第 2 段的 GET /api/drawings）：💡 10 秒拿不到就當成連不上。 */
export const drawings = () => json<DrawingsResponse>('/api/drawings', { signal: AbortSignal.timeout(10_000) });
export const deletedDrawings = () => json<DeletedDrawingsResponse>('/api/drawings/deleted', { signal: AbortSignal.timeout(10_000) });
/** 💡 30 秒拿不到就當成連不上（一檔一年幾筆，卡住時不讓一起拿的日 K 一直等）。 */
export const actions = (instrument: InstrumentId, signal: AbortSignal = AbortSignal.timeout(30_000)) => json<ActionsResponse>(`/api/actions?instrument=${encodeURIComponent(instrument)}`, { signal });

/** 💡 全市場快照 30 秒拿不完就當成連不上（卡住時不擋後面排著的重拿；PR #234 第 2 輪 5）。 */
export async function snapshots(): Promise<{ snapshots: Snapshot[]; refreshedAt: Micros | undefined }> {
  const res = await call('/api/snapshot', { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`伺服器回 ${res.status}`);
  const header = res.headers.get('X-Istock-Refreshed-At');
  return { snapshots: decodeSnapshots(new Uint8Array(await res.arrayBuffer())), refreshedAt: header ? Number(header) : undefined };
}

/** K 線歷史：start 從 from（含）到 to（不含）的；不給 to 就到最新（伺服器 reader-worker.ts 的 start >= ? AND start < ?）。 */
export async function bars(instrument: InstrumentId, interval: '1m' | '1d', from: Micros, to?: Micros, signal?: AbortSignal): Promise<{ bars: Bar[]; bytes: Uint8Array; truncated: boolean }> {
  const range = to === undefined ? `from=${from}` : `from=${from}&to=${to}`;
  const res = await call(`/api/bars?instrument=${encodeURIComponent(instrument)}&interval=${interval}&${range}`, signal ? { signal } : {});
  if (!res.ok) throw new Error(`伺服器回 ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { bars: decodeBars(bytes), bytes, truncated: res.headers.get('X-Istock-Truncated') === '1' };
}

export const pushKey = () => json<{ enabled: boolean; publicKey?: string }>('/api/push/key');
export const pushTest = () => json<{ ok: boolean }>('/api/push/test', { method: 'POST' });
export async function pushSubscribe(subscription: PushSubscriptionJSON): Promise<boolean> {
  const res = await call('/api/push/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(subscription) });
  return res.ok;
}
export async function pushUnsubscribe(endpoint: string): Promise<boolean> {
  const res = await call('/api/push/unsubscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint }) });
  return res.ok;
}
export async function uploadPerf(report: unknown): Promise<boolean> {
  const res = await call('/api/perf', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(report) });
  return res.ok;
}
