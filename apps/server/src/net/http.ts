// 對裝置的 HTTP 與 WebSocket（docs/tasks/skeleton.md 4a 第 1、3 點；D-004 第 7 點）。只聽 127.0.0.1；Linux 部署時
// 改開在 Unix socket 上、不聽任何 TCP 埠（docs/tasks/linux-host.md 3.1）。
//
// | 路徑                                                         | 要裝置的鑰匙 |
// | `/`、`/pair`、`/manifest.webmanifest`、`/sw.js`、`/assets/*`、`/icons/*` | 不用（外殼，沒有資料）|
// | `POST /api/pair`                                             | 不用 |
// | `GET /api/bars`、`GET /api/actions`、`GET /api/instruments`、`GET /api/search`、`GET /api/snapshot[/<代碼>]`、`GET /api/watchlist`、`GET /api/alerts`、`GET /api/settings`、`GET /api/drawings[/deleted]`、`/ws`、`GET /api/push/key`、`POST /api/push/*`、`POST /api/perf` | 要 |
// | 其他所有路徑                                                 | 要：沒有鑰匙一律 401，不透露哪些路徑存在 |
//
// 每個請求先過同一道檢查，順序固定：
//   1. Funnel：帶著 Tailscale-Funnel-Request 標頭（任何值）就 403；Funnel 的檢查（funnel.ts）說不能服務就 503。
//   2. Host 不在允許清單（127.0.0.1:<埠>、localhost:<埠>、管理通道設定的私人網路網址）：421。
//      Linux 部署時 Host 要剛好是 localhost，X-Forwarded-Host 要是管理通道設定的私人網路網址，本機的寫法都不收。
//   3. WebSocket 的 Origin 沒帶、是 null、不在允許清單：403。其他請求：不是 GET／HEAD 的，帶了 Origin 就要在允許清單；
//      Sec-Fetch-Site 是 cross-site、same-site 時，要鑰匙的路徑與不是 GET／HEAD 的一律 403。
//   4. 要鑰匙的路徑沒有有效的裝置鑰匙：401。
// 每個回應都帶 CSP（只能連回自己的伺服器）、Referrer-Policy: no-referrer、X-Content-Type-Options: nosniff；資料的回應加 no-store。
// 上限：不用鑰匙的 POST 內容 💡 1 KB（413），推播訂閱 💡 4 KB；裝置送來的 WebSocket 訊息 💡 64 KB。
// 網址、標頭、cookie 都不寫進 log（log 模組也會擋）；請求的路徑只記路由的名稱。
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { promisify } from 'node:util';
import { gzip as gzipCallback } from 'node:zlib';
import { encodeSnapshots, SEARCH_CODES_MAX, SEARCH_TEXT_MAX } from '@istock/model';
import type { ActionsResponse, AlertsResponse, ContinuousRoll, DailyHistory, InstrumentId, Micros, SearchResponse } from '@istock/model';
import { instrumentInfo } from '../core/catalog.ts';
import type { Core } from '../core/core.ts';
import type { Logger } from '../core/log.ts';
import type { Timers } from '../core/scheduler.ts';
import type { DeviceSocket } from '../platform/index.ts';
import type { Storage } from '../storage/storage.ts';
import { isValidInstrument } from '../storage/userdata-db.ts';
import { isWholeChart } from './bar-times.ts';
import type { BarTimes } from './bar-times.ts';
import type { DeviceInfo, DeviceRegistry } from './devices.ts';
import { cookieFor, deviceLabel } from './devices.ts';
import type { FunnelGuard } from './funnel.ts';
import type { HoldingsService } from '../accounting/holdings.ts';
import type { AnalysisService } from '../analysis/service.ts';
import type { PushService } from './push.ts';
import { createSession, DEFAULT_SESSION_LIMITS } from './session.ts';
import type { DeviceSession, SessionLimits } from './session.ts';
import { CLOSE, handshakeResponse, isWebSocketRequest, WebSocketConnection } from './websocket.ts';

/** 資料回應的主體一次交出去多少（💡）。 */
export const BODY_CHUNK_BYTES = 64 * 1024;
/**
 * 💡 比這個大、裝置說收得了 gzip 的回應才壓縮（商品清單、全市場快照：一次幾百 KB，經私人網路連回來的手機開 App 時最花時間的就是下載它們；
 * docs/tasks/fast-open.md）。內容沒有金鑰、也不夾帶請求裡的字，壓縮不會洩漏什麼（BREACH 要兩者都有）。
 */
export const COMPRESS_MIN_BYTES = 8 * 1024;
const gzip = promisify(gzipCallback);

/** q 值（RFC 9110 §12.4.2）：0～1、最多三位小數；寫錯的整項不算。 */
const QVALUE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

/**
 * Accept-Encoding 收不收得了 gzip（RFC 9110 §12.5.3）：有寫 gzip 就照它的 q（q=0 是不要），沒寫 gzip 再看 `*`；
 * q 寫錯的那一項當成沒寫（PR #234 獨立查核 8）。
 */
export function acceptsGzip(header: string | string[] | undefined): boolean {
  const value = Array.isArray(header) ? header.join(',') : header ?? '';
  let gzip: number | undefined;
  let any: number | undefined;
  for (const part of value.split(',')) {
    const [name, ...params] = part.split(';').map((x) => x.trim().toLowerCase());
    if (name !== 'gzip' && name !== '*') continue;
    // 只認名稱後面最多一個、剛好寫成 q=數字 的參數；其他寫法（q =0、寫兩次 q）整項當成沒寫（PR #234 第 2 輪 8）
    if (params.length > 1) continue;
    const q = params[0];
    if (q !== undefined && !(q.startsWith('q=') && QVALUE.test(q.slice(2)))) continue;
    const weight = q === undefined ? 1 : Number(q.slice(2));
    if (name === 'gzip') gzip = Math.max(gzip ?? 0, weight); else any = Math.max(any ?? 0, weight);
  }
  return (gzip ?? any ?? 0) > 0;
}

/** 每個回應都帶的安全標頭（4-12）。 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; manifest-src 'self'; worker-src 'self'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};
const NO_STORE = { 'Cache-Control': 'no-store' };

export const LIMITS = { pairBody: 1024, pushBody: 4096, wsMessage: 64 * 1024, perfBody: 1024 * 1024 } as const;

const INTERVALS = new Set<string>(['1m', '1d']);
const STATIC_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};
/** 網頁 App 還沒打包時（第 5 段之前）的外殼：沒有程式、沒有樣式、沒有資料。 */
const PLACEHOLDER_SHELL = '<!doctype html><meta charset="utf-8"><title>iStock</title><p>iStock 伺服器在跑。網頁 App 在骨架第 5 段。</p>\n';

export interface DeviceServerOptions {
  port: number;
  /** Linux 部署：開在這個 Unix socket 上，不聽 TCP 埠（port 不用）。 */
  socket?: DeviceSocket | undefined;
  core: Core;
  storage: Pick<Storage, 'readBarsEncoded' | 'loadCorporateActions'>;
  devices: DeviceRegistry;
  push: PushService;
  funnel: Pick<FunnelGuard, 'state'>;
  /** 管理通道設定的私人網路網址（主機名稱，或「主機:埠」）；沒設是 undefined。 */
  privateHost: () => string | undefined;
  marketNow: () => Micros;
  /** 主機的作業系統哪一天停止安全更新；快到或過了才有。 */
  hostSupportEnds?: (() => string | undefined) | undefined;
  /** 庫存的服務（../accounting/holdings.ts）；只從 WebSocket 送，沒有 HTTP 的路徑。 */
  holdings?: (() => HoldingsService | undefined) | undefined;
  /** 交易分析的服務（../analysis/service.ts）；和庫存一樣只走 WebSocket。 */
  analysis?: (() => AnalysisService | undefined) | undefined;
  /** 每個月換月的連續合約（期貨近月）的每次換月；其他商品是 undefined。 */
  rolls?: (instrument: InstrumentId) => Promise<ContinuousRoll[] | undefined>;
  /** 日 K 的歷史來源補到哪裡、為什麼還沒有（美股）；沒有這種來源的是 undefined。 */
  dailyHistory?: (instrument: InstrumentId) => Promise<DailyHistory | undefined>;
  /** 網頁 App 打包好的資料夾（第 5 段）；沒有就用簡單的外殼。 */
  webRoot?: string | undefined;
  /** 推播：VAPID 的公鑰（base64url；推播關閉時是 undefined）與「10 秒後送一則測試通知」（5c 第 4 點）。 */
  pushInfo?: {
    publicKey(): string | undefined;
    test(deviceId: string): boolean;
  };
  /** 裝置上傳的效能紀錄（5c 第 1 點）：存起來給 istock-admin perf 印。回 false 是內容不對。 */
  perf?: { save(deviceId: string, body: unknown): Promise<boolean> };
  /** 準備好一整包 1 分 K 花了幾毫秒。 */
  barTimes?: Pick<BarTimes, 'add'> | undefined;
  log?: Logger | undefined;
  sessionLimits?: Partial<SessionLimits>;
  timers?: Timers;
  /** 系統時鐘（毫秒）：WebSocket 多久沒收到訊息用（和 timers 同一個時鐘）。 */
  now?: () => number;
}

export interface DeviceServer {
  readonly server: Server;
  /** 實際聽的埠（port 給 0 時由系統挑）；開在 Unix socket 上時是 0。 */
  readonly port: number;
  listen(): Promise<void>;
  sessions(): DeviceSession[];
  /** 關掉這幾台裝置的 WebSocket、中止正在送給它們的資料（撤銷）。 */
  cut(deviceIds: readonly string[], code?: number): void;
  /** 關掉所有 WebSocket、中止所有正在送的資料（Funnel 的檢查不能服務了）。 */
  cutAll(code?: number): void;
  close(): Promise<void>;
}

type Access = 'public' | 'device';
interface Route { name: string; access: Access }

/** 路徑屬於哪一條路由（只看方法與路徑）。 */
export function routeOf(method: string, path: string): Route {
  const read = method === 'GET' || method === 'HEAD';
  if (read && (path === '/' || path === '/pair' || path === '/manifest.webmanifest' || path === '/sw.js' || path === '/favicon.ico')) return { name: 'shell', access: 'public' };
  if (read && /^\/(?:assets|icons)\/[A-Za-z0-9._-]+$/.test(path) && !path.includes('..')) return { name: 'shell', access: 'public' };
  if (method === 'POST' && path === '/api/pair') return { name: 'pair', access: 'public' };
  if (read && path === '/api/bars') return { name: 'bars', access: 'device' };
  if (read && path === '/api/actions') return { name: 'actions', access: 'device' };
  if (read && path === '/api/instruments') return { name: 'instruments', access: 'device' };
  if (read && path === '/api/search') return { name: 'search', access: 'device' };
  if (read && path === '/api/snapshot') return { name: 'snapshot', access: 'device' };
  if (read && /^\/api\/snapshot\/[^/]+$/.test(path)) return { name: 'snapshot-one', access: 'device' };
  if (read && path === '/api/watchlist') return { name: 'watchlist', access: 'device' };
  if (read && path === '/api/alerts') return { name: 'alerts', access: 'device' };
  if (read && path === '/api/settings') return { name: 'settings', access: 'device' };
  if (read && path === '/api/drawings') return { name: 'drawings', access: 'device' };
  if (read && path === '/api/drawings/deleted') return { name: 'drawings-deleted', access: 'device' };
  if (method === 'GET' && path === '/ws') return { name: 'ws', access: 'device' };
  if (method === 'POST' && path === '/api/push/subscribe') return { name: 'push-subscribe', access: 'device' };
  if (method === 'POST' && path === '/api/push/unsubscribe') return { name: 'push-unsubscribe', access: 'device' };
  if (read && path === '/api/push/key') return { name: 'push-key', access: 'device' };
  if (method === 'POST' && path === '/api/push/test') return { name: 'push-test', access: 'device' };
  if (method === 'POST' && path === '/api/perf') return { name: 'perf', access: 'device' };
  return { name: 'unknown', access: 'device' };
}

export interface GuardInput {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  websocket: boolean;
}

export interface GuardContext {
  serving: boolean;
  hosts: ReadonlySet<string>;
  origins: ReadonlySet<string>;
  /**
   * 開在 Unix socket 上（Linux 部署）：`tailscale serve` 轉給 Unix socket 時 Host 一律是 localhost，原本的網址在 X-Forwarded-Host
   * （外面帶來的同名標頭會被它蓋掉；docs/tasks/linux-host.md 2.3），所以 hosts 比的是 X-Forwarded-Host。
   */
  forwarded?: boolean;
}

/** 第 1～3 道檢查（Funnel、Host、Origin 與 Sec-Fetch-Site）。通過回 undefined。 */
export function precheck(input: GuardInput, context: GuardContext): { status: number; reason: string } | undefined {
  const { headers } = input;
  if (headers['tailscale-funnel-request'] !== undefined) return { status: 403, reason: 'funnel-header' };
  if (!context.serving) return { status: 503, reason: 'funnel-state' };
  if (context.forwarded && headers.host !== 'localhost') return { status: 421, reason: 'host' };
  const named = context.forwarded ? headers['x-forwarded-host'] : headers.host;
  const host = typeof named === 'string' ? named.toLowerCase() : '';
  if (!context.hosts.has(host)) return { status: 421, reason: 'host' };
  const origin = headers.origin;
  const route = routeOf(input.method, input.path);
  const read = input.method === 'GET' || input.method === 'HEAD';
  if (input.websocket) {
    if (typeof origin !== 'string' || origin === 'null' || !context.origins.has(origin.toLowerCase())) return { status: 403, reason: 'origin' };
  } else if (!read && origin !== undefined && (typeof origin !== 'string' || !context.origins.has(origin.toLowerCase()))) {
    return { status: 403, reason: 'origin' };
  }
  const site = headers['sec-fetch-site'];
  if ((site === 'cross-site' || site === 'same-site') && (route.access === 'device' || !read)) return { status: 403, reason: 'fetch-site' };
  return undefined;
}

/** 允許的 Host 與 Origin（私人網路的網址沒設時只有本機；沒有埠的 Linux 部署是一個都沒有）。 */
export function allowLists(port: number | undefined, privateHost: string | undefined): { hosts: Set<string>; origins: Set<string> } {
  const local = port === undefined ? [] : [`127.0.0.1:${port}`, `localhost:${port}`];
  const hosts = new Set(local);
  const origins = new Set(local.map((host) => `http://${host}`));
  if (privateHost) {
    const host = privateHost.toLowerCase();
    hosts.add(host);
    origins.add(`https://${host}`);
    if (!host.includes(':')) { hosts.add(`${host}:443`); origins.add(`https://${host}:443`); }
  }
  return { hosts, origins };
}

const plain = (res: ServerResponse, status: number, extra: Record<string, string> = {}) => {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { ...SECURITY_HEADERS, ...NO_STORE, 'Content-Type': 'text/plain; charset=utf-8', ...extra });
  res.end(`${status}\n`);
};

const json = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) => {
  res.writeHead(status, { ...SECURITY_HEADERS, ...NO_STORE, 'Content-Type': 'application/json; charset=utf-8', ...extra });
  res.end(JSON.stringify(body));
};

/** 讀請求的內容，超過 max 位元組就停（回 undefined）。 */
function readBody(req: IncomingMessage, max: number): Promise<Buffer | undefined> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > max) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > max) { done = true; resolve(undefined); return; }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', () => { if (!done) { done = true; resolve(undefined); } });
  });
}

const parseJson = (buffer: Buffer): unknown => {
  try { return JSON.parse(buffer.toString('utf8')); } catch { return undefined; }
};

export function createDeviceServer(options: DeviceServerOptions): DeviceServer {
  const { core, devices, log } = options;
  let port = options.socket ? 0 : options.port;
  const sessions = new Map<string, DeviceSession>();
  /** 正在送的資料回應（撤銷、Funnel 擋下時中止）。 */
  const inflight = new Map<ServerResponse, string>();
  const sockets = new Set<Socket | Duplex>();
  let nextSession = 1;

  const context = (): GuardContext => ({ serving: options.funnel.state.serving, forwarded: options.socket !== undefined, ...allowLists(options.socket ? undefined : port, options.privateHost()) });

  const authenticate = (req: IncomingMessage): { device: DeviceInfo; setCookie?: string | undefined } | undefined => devices.authenticate(req.headers.cookie);

  const serveShell = (req: IncomingMessage, res: ServerResponse, path: string) => {
    const root = options.webRoot;
    const file = path === '/' || path === '/pair' ? 'index.html' : path.slice(1);
    const full = root ? join(root, ...file.split('/')) : undefined;
    if (full && existsSync(full) && statSync(full).isFile()) {
      const ext = /\.[A-Za-z0-9]+$/.exec(file)?.[0].toLowerCase() ?? '';
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': STATIC_TYPES[ext] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
      if (req.method === 'HEAD') { res.end(); return; }
      createReadStream(full).pipe(res);
      return;
    }
    if (file === 'index.html') {
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : PLACEHOLDER_SHELL);
      return;
    }
    plain(res, 404);
  };

  const pair = async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req, LIMITS.pairBody);
    if (!body) { plain(res, 413); req.resume(); return; }
    const parsed = parseJson(body) as { code?: unknown; standalone?: unknown } | undefined;
    const outcome = await devices.pair(parsed?.code, deviceLabel(req.headers['user-agent'], parsed?.standalone === true));
    if (!outcome.ok) { json(res, 400, { ok: false }); return; }
    json(res, 200, { ok: true, deviceId: outcome.device.id }, { 'Set-Cookie': cookieFor(outcome.key) });
  };

  const bars = async (req: IncomingMessage, res: ServerResponse, url: URL, deviceId: string, extra: Record<string, string>) => {
    const instrument = url.searchParams.get('instrument');
    const interval = url.searchParams.get('interval') ?? '1m';
    const from = Number(url.searchParams.get('from') ?? 0);
    const to = Number(url.searchParams.get('to') ?? Number.MAX_SAFE_INTEGER);
    if (!isValidInstrument(instrument) || !INTERVALS.has(interval) || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from > to) {
      plain(res, 400, extra);
      return;
    }
    const startedAt = performance.now();
    const controller = new AbortController();
    const onGone = () => { if (!res.writableFinished) controller.abort(); };
    res.on('close', onGone);
    // 整個回應送完（close）才算不在送：end() 只是交出去，主體可能還在送，撤銷與 Funnel 擋下時要中止得到（R1-M3）。
    inflight.set(res, deviceId);
    res.once('close', () => inflight.delete(res));
    try {
      const result = await options.storage.readBarsEncoded({ instrument: instrument as InstrumentId, interval: interval as '1m' | '1d', from, to }, { signal: controller.signal });
      if (result.cancelled || !result.bytes) {
        log?.info('http.bars-cancelled', { rows: result.rows });
        if (!res.headersSent) res.destroy();
        return;
      }
      if (res.destroyed) return;
      if (isWholeChart(interval, from, options.marketNow())) options.barTimes?.add(performance.now() - startedAt);
      res.writeHead(200, { ...SECURITY_HEADERS, ...NO_STORE, ...extra, 'Content-Type': 'application/octet-stream', 'Content-Length': String(result.bytes.byteLength), 'X-Istock-Truncated': result.truncated ? '1' : '0' });
      await sendBody(res, req.method === 'HEAD' ? undefined : result.bytes);
    } catch (error) {
      log?.error('http.bars-failed', error);
      plain(res, 500, extra);
    } finally {
      res.off('close', onGone);
    }
  };

  /** 送一整份（全市場快照、商品清單）：大的、裝置收得了 gzip 就壓縮（COMPRESS_MIN_BYTES）。 */
  const binary = async (req: IncomingMessage, res: ServerResponse, bytes: Uint8Array, deviceId: string, extra: Record<string, string>, type = 'application/octet-stream') => {
    inflight.set(res, deviceId);
    res.on('close', () => inflight.delete(res));
    let body = bytes;
    const headers: Record<string, string> = { ...SECURITY_HEADERS, ...NO_STORE, ...extra, 'Content-Type': type, Vary: 'Accept-Encoding' };
    try {
      if (bytes.byteLength >= COMPRESS_MIN_BYTES && acceptsGzip(req.headers['accept-encoding'])) {
        body = await gzip(bytes);
        headers['Content-Encoding'] = 'gzip';
      }
    } catch (error) {
      log?.error('http.compress-failed', error);
      body = bytes;
    }
    // 壓縮的這段時間裡被撤銷（切斷了）：不送
    if (res.destroyed) return;
    res.writeHead(200, { ...headers, 'Content-Length': String(body.byteLength) });
    sendBody(res, req.method === 'HEAD' ? undefined : body).catch((error: unknown) => { log?.error('http.send-failed', error); res.destroy(); });
  };

  /**
   * 主體分段送，送出去的還沒消化完就等（drain）：沒送的留在伺服器自己手上，撤銷與 Funnel 擋下時切得斷。
   * 一次整份交給作業系統的話，Windows 會整份收下、Node 當成送完了，切斷時已經不在「正在送的」裡（R1-M3 在 Windows 的 CI 抓到）。
   */
  const sendBody = async (res: ServerResponse, bytes: Uint8Array | undefined) => {
    if (!bytes) { res.end(); return; }
    for (let at = 0; at < bytes.byteLength; at += BODY_CHUNK_BYTES) {
      if (res.destroyed) return;
      const more = res.write(bytes.subarray(at, Math.min(at + BODY_CHUNK_BYTES, bytes.byteLength)));
      if (!more) await new Promise<void>((resolve) => { const done = () => { res.off('drain', done); res.off('close', done); resolve(); }; res.once('drain', done); res.once('close', done); });
    }
    if (!res.destroyed) res.end();
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? 'GET';
    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://127.0.0.1'); } catch { plain(res, 400); return; }
    const path = url.pathname;
    const blocked = precheck({ method, path, headers: req.headers, websocket: false }, context());
    if (blocked) {
      if (blocked.status === 421 && !options.privateHost()) log?.info('http.unknown-host', { configured: false });
      plain(res, blocked.status);
      req.resume();
      return;
    }
    const route = routeOf(method, path);
    if (route.access === 'public') {
      if (route.name === 'pair') { await pair(req, res); return; }
      serveShell(req, res, path);
      return;
    }
    const auth = authenticate(req);
    if (!auth) { plain(res, 401); req.resume(); return; }
    const extra: Record<string, string> = auth.setCookie ? { 'Set-Cookie': auth.setCookie } : {};
    const deviceId = auth.device.id;
    switch (route.name) {
      case 'bars': await bars(req, res, url, deviceId, extra); return;
      case 'snapshot': {
        // 最近一次刷新成功的時段：裝置判斷只有快照的那幾檔是不是太舊（5a 第 2 點）。
        const at = core.snapshots.refreshedAt;
        await binary(req, res, encodeSnapshots(core.snapshots.all()), deviceId, at === undefined ? extra : { ...extra, 'X-Istock-Refreshed-At': String(at) });
        return;
      }
      case 'snapshot-one': {
        let id: string | undefined;
        // 壞掉的百分比編碼是 400，不是 500（R1-N1）。
        try { id = decodeURIComponent(path.slice('/api/snapshot/'.length)); } catch { plain(res, 400, extra); return; }
        const one = isValidInstrument(id) ? core.snapshots.get(id) : undefined;
        if (!one) { plain(res, 404, extra); return; }
        await binary(req, res, encodeSnapshots([one]), deviceId, extra);
        return;
      }
      case 'watchlist': json(res, 200, await core.watchlist.get(), extra); return;
      case 'settings': json(res, 200, await core.userSettings.get(), extra); return;
      // 畫的線（docs/tasks/drawing.md 第 2 段）：全部沒刪的、最近 30 天刪掉的（網址不帶代號：畫了哪幾檔不出現在網址）
      case 'drawings': json(res, 200, await core.drawings.get(), extra); return;
      case 'drawings-deleted': json(res, 200, await core.drawings.deleted(), extra); return;
      case 'alerts': {
        const body: AlertsResponse = { tradingDay: core.tradingDay ?? null, alerts: core.alerts.list(), events: await core.alerts.events(), snapshotMode: core.alerts.snapshotMode() };
        json(res, 200, body, extra);
        return;
      }
      case 'instruments': {
        // 商品清單（名稱、小數位數）：網頁 App 開的時候拿一次，換日時再拿（5a）。
        const instruments = core.instrumentList().map(instrumentInfo);
        await binary(req, res, Buffer.from(JSON.stringify({ tradingDay: core.announcedDay ?? null, instruments })), deviceId, extra, 'application/json; charset=utf-8');
        return;
      }
      case 'search': {
        // 清單留在伺服器的市場（美股）：打的字太長、沒有都是 400；codes 是一次問好幾個代號，太多、有一個太長也是 400。
        const text = url.searchParams.get('q');
        const codes = url.searchParams.get('codes')?.split(',');
        const tooLong = (s: string) => s.length > SEARCH_TEXT_MAX;
        if (codes ? codes.length > SEARCH_CODES_MAX || codes.some(tooLong) : !text || tooLong(text)) { plain(res, 400, extra); return; }
        const body: SearchResponse = { instruments: (codes ? core.findCodes(codes) : core.search(text!)).map(instrumentInfo) };
        json(res, 200, body, extra);
        return;
      }
      case 'actions': {
        // 一檔的除權息（草案 2.10）：裝置和日 K 一起拿，存在 IndexedDB（docs/tasks/skeleton.md 5b）。一檔一年幾筆，用 JSON。
        const instrument = url.searchParams.get('instrument');
        if (!isValidInstrument(instrument)) { plain(res, 400, extra); return; }
        const [actions, rolls, history] = await Promise.all([options.storage.loadCorporateActions(instrument), options.rolls?.(instrument), options.dailyHistory?.(instrument)]);
        const body: ActionsResponse = { actions, ...(rolls ? { rolls } : {}), ...history };
        json(res, 200, body, extra);
        return;
      }
      case 'push-subscribe': {
        const body = await readBody(req, LIMITS.pushBody);
        if (!body) { plain(res, 413, extra); req.resume(); return; }
        const result = await options.push.subscribe(deviceId, parseJson(body));
        json(res, result.ok ? 200 : 400, result, extra);
        return;
      }
      case 'push-unsubscribe': {
        const body = await readBody(req, LIMITS.pushBody);
        if (!body) { plain(res, 413, extra); req.resume(); return; }
        const parsed = parseJson(body) as { endpoint?: unknown } | undefined;
        json(res, 200, { ok: await options.push.unsubscribe(deviceId, parsed?.endpoint) }, extra);
        return;
      }
      case 'push-key': {
        const key = options.pushInfo?.publicKey();
        json(res, 200, key ? { enabled: true, publicKey: key } : { enabled: false }, extra);
        return;
      }
      case 'push-test': {
        req.resume();
        json(res, 200, { ok: options.pushInfo?.test(deviceId) ?? false }, extra);
        return;
      }
      case 'perf': {
        const body = await readBody(req, LIMITS.perfBody);
        if (!body) { plain(res, 413, extra); req.resume(); return; }
        const ok = (await options.perf?.save(deviceId, parseJson(body))) ?? false;
        json(res, ok ? 200 : 400, { ok }, extra);
        return;
      }
      default:
        plain(res, 404, extra);
    }
  };

  const reject = (socket: Duplex, status: number) => {
    const headers = Object.entries({ ...SECURITY_HEADERS, ...NO_STORE, 'Content-Length': '0', Connection: 'close' }).map(([k, v]) => `${k}: ${v}`).join('\r\n');
    socket.end(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 421 ? 'Misdirected Request' : status === 503 ? 'Service Unavailable' : 'Bad Request'}\r\n${headers}\r\n\r\n`);
  };

  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    let path = '/';
    try { path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname; } catch { reject(socket, 400); return; }
    const blocked = precheck({ method: req.method ?? 'GET', path, headers: req.headers, websocket: true }, context());
    if (blocked) { reject(socket, blocked.status); return; }
    const auth = authenticate(req);
    if (!auth) { reject(socket, 401); return; }
    if (path !== '/ws' || !isWebSocketRequest(req)) { reject(socket, path === '/ws' ? 400 : 404); return; }
    socket.write(handshakeResponse(req, { ...SECURITY_HEADERS, ...NO_STORE, ...(auth.setCookie ? { 'Set-Cookie': auth.setCookie } : {}) }));
    const ws = new WebSocketConnection(socket, head, { maxMessageBytes: LIMITS.wsMessage, maxBufferedBytes: options.sessionLimits?.maxBytes ?? DEFAULT_SESSION_LIMITS.maxBytes });
    const id = `ws-${nextSession++}`;
    const session = createSession({
      id, deviceId: auth.device.id, ws, core, marketNow: options.marketNow, log,
      ...(options.sessionLimits ? { limits: options.sessionLimits } : {}),
      ...(options.timers ? { timers: options.timers } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.hostSupportEnds ? { hostSupportEnds: options.hostSupportEnds } : {}),
      holdings: options.holdings?.(),
      analysis: options.analysis?.(),
      onClose: () => sessions.delete(id),
    });
    sessions.set(id, session);
    log?.info('http.ws-open', { session: id, device: auth.device.id });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      log?.error('http.failed', error);
      plain(res, 500);
    });
  });
  server.on('upgrade', upgrade);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  // 標頭太大、格式不對的請求：Node 自己回 400／431；這裡只確保連線關掉。
  server.on('clientError', (_error, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); else socket.destroy(); });

  const cutWhere = (match: (deviceId: string) => boolean, code: number) => {
    for (const session of [...sessions.values()]) if (match(session.deviceId)) session.close(code);
    for (const [res, deviceId] of [...inflight]) if (match(deviceId)) { reset(res); inflight.delete(res); }
  };
  /**
   * 切斷正在送的回應：送 RST，不是一般的關閉。一般的關閉會把已經交給作業系統的那一段照樣送完
   * （Windows 上整份回應一次就交出去了，第一輪審查 R1-M3 的測試在 Windows 的 CI 抓到）。
   */
  const reset = (res: ServerResponse) => {
    const socket = res.socket;
    // 只有 TCP 送得出 RST；別種連線（之後改聽別種端點時）照一般的關閉，不丟錯（R2-N6）。
    if (socket && !socket.destroyed) {
      try { socket.resetAndDestroy(); } catch { socket.destroy(); }
    }
    res.destroy();
  };

  return {
    server,
    get port() { return port; },
    async listen() {
      const { socket } = options;
      if (socket) {
        await socket.prepare();
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(socket.path, () => { server.off('error', reject); resolve(); });
        });
        socket.secure();
        return;
      }
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        // 只聽 127.0.0.1（D-004 第 7 點）：私人網路經 `tailscale serve` 轉進來。
        server.listen(options.port, '127.0.0.1', () => {
          server.off('error', reject);
          const address = server.address();
          if (address && typeof address === 'object') port = address.port;
          resolve();
        });
      });
    },
    sessions: () => [...sessions.values()],
    cut(deviceIds, code = CLOSE.policy) {
      const set = new Set(deviceIds);
      cutWhere((id) => set.has(id), code);
    },
    cutAll(code = CLOSE.tryAgain) { cutWhere(() => true, code); },
    async close() {
      for (const session of [...sessions.values()]) session.close(CLOSE.goingAway);
      for (const res of inflight.keys()) res.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      });
    },
  };
}
