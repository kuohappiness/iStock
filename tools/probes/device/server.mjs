// 骨架第 2 段的裝置探針（docs/tasks/skeleton.md 第 2 段）：在使用者的電腦上跑，經 `tailscale serve` 的 8443 埠給 iPhone、iPad 開，
// 驗推播、主畫面 App 的 cookie、dockview 的觸控、畫面與輸入的時間、WebSocket、取消大下載。用法見同一個資料夾的 README.md。
// 用法：node tools/probes/device/server.mjs [--port 8787]
//
// 安全（高風險範圍 5「對外開放」）：
// - 只聽 127.0.0.1，對外只靠 `tailscale serve`；帶 Tailscale-Funnel-Request 標頭（經 Funnel 從網際網路進來）的請求一律 403。
// - 不碰行情、帳密與使用者的資料。推播的金鑰（VAPID）啟動時產生、只放記憶體；推播只送到允許清單裡的推播服務。
// - 印出來的東西 AI 會讀到：標頭只印名稱，Host 只印分類（本機、Tailscale 的網址、其他）與埠；推播服務的網址、裝置送來的結果
//   只印列舉值與數字。出錯只印錯誤代碼，不印路徑與堆疊。
// 只用 Node 內建的模組，Node 22 以上直接跑；dockview-core 從 apps/web 裝好的套件讀（和產品同一個版本），所以先 pnpm install。
import { createECDH } from 'node:crypto';
import http from 'node:http';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { generateVapidKeys, sendPush } from './webpush.mjs';
import { acceptValue, echo } from './websocket.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
export const DEFAULT_PORT = 8787;
/** VAPID 的 sub：不含個資的 https 網址（Apple 要求是網址或 mailto:），用這個專案公開的 repo。 */
export const CONTACT = 'https://github.com/kuohappiness/iStock';
/** 推播只送到這些推播服務（裝置送來的網址不在清單裡就拒絕，探針不替別人往任意網址送請求）。 */
export const PUSH_SERVICES = [
  { name: 'apple', pattern: /^https:\/\/(?:[a-z0-9-]+\.)*push\.apple\.com$/ },
  { name: 'google', pattern: /^https:\/\/fcm\.googleapis\.com$/ },
  { name: 'mozilla', pattern: /^https:\/\/(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com$/ },
  { name: 'microsoft', pattern: /^https:\/\/(?:[a-z0-9-]+\.)*notify\.windows\.com$/ },
];
const MAX_BODY = 16 * 1024;
const COOKIES = { app: '__Host-probe-app', browser: '__Host-probe-browser' };
const SIDE_NAME = { app: '主畫面 App', browser: 'Safari（瀏覽器）' };
const FETCH_SITES = new Set(['same-origin', 'same-site', 'cross-site', 'none']);

// ── 靜態檔 ─────────────────────────────────────────────────────────────

/** dockview-core：照 apps/web 的 package.json 找到裝好的那一份。npm 上的 8.9.1 沒有附 CSS 檔，CSS 只在 UMD 版裡用程式插進頁面，
 * 所以從 UMD 版抽出那段文字另外提供（頁面的 CSP 不准程式插 <style>）。 */
export function loadDockview(repo = REPO) {
  const webPackage = join(repo, 'apps/web/package.json');
  const wanted = JSON.parse(readFileSync(webPackage, 'utf8')).dependencies?.['dockview-core'];
  const require = createRequire(webPackage);
  let packageFile;
  try {
    packageFile = require.resolve('dockview-core/package.json');
  } catch {
    const error = new Error('找不到 dockview-core：先在 repo 的根目錄跑 pnpm install --frozen-lockfile');
    error.code = 'NO_DOCKVIEW';
    throw error;
  }
  const dir = dirname(packageFile);
  const version = JSON.parse(readFileSync(packageFile, 'utf8')).version;
  if (version !== wanted) {
    const error = new Error(`裝好的 dockview-core 是 ${version}，apps/web 要的是 ${wanted}：重新跑 pnpm install --frozen-lockfile`);
    error.code = 'DOCKVIEW_VERSION';
    throw error;
  }
  const umd = readFileSync(join(dir, 'dist/dockview-core.js'), 'utf8');
  const match = /s\.textContent = ("(?:[^"\\]|\\.)*");/.exec(umd);
  if (!match) {
    const error = new Error(`dockview-core ${version} 的 UMD 版裡找不到 CSS：探針要照新版的檔案配置改`);
    error.code = 'DOCKVIEW_CSS';
    throw error;
  }
  return { version, esm: readFileSync(join(dir, 'dist/package/main.esm.mjs')), css: JSON.parse(match[1]) };
}

// PNG 用的 CRC-32（和 zlib 一樣的多項式）。自己算：zlib.crc32 要 Node 22.2 以後，系統的 Node 比較舊時，
// 匯入在載入時就失敗，Node 會印出帶本機路徑的錯誤（第 2 段獨立查核第 2 輪 S2）。
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 單色的 PNG 圖示（主畫面用），不放二進位檔進 repo。 */
export function solidPng(size, [r, g, b]) {
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.alloc(1 + size * 3);
  for (let x = 0; x < size; x += 1) row.set([r, g, b], 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const MANIFEST = JSON.stringify({
  name: 'iStock 探針',
  short_name: 'iStock 探針',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#0f172a',
  theme_color: '#0f172a',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
  ],
});

// ── 給 log 的分類（只印分類與數字） ─────────────────────────────────────

/** Host 標頭的分類：不印主機名稱（私人網路的網址），只說是哪一類、帶什麼埠。 */
export function hostKind(host) {
  if (host === undefined || host === '') return '沒有 Host';
  const port = /:(\d{1,5})$/.exec(host)?.[1];
  const name = port ? host.slice(0, -port.length - 1) : host;
  const portText = port ? `埠 ${port}` : '沒寫埠';
  if (/^(?:127\.0\.0\.1|localhost|\[::1\])$/i.test(name)) return `本機、${portText}`;
  if (/^(?:[a-z0-9-]+\.)+ts\.net$/i.test(name)) return `Tailscale 的網址（*.ts.net）、${portText}`;
  return `其他、${portText}`;
}

/** 照印的標頭名稱：瀏覽器常送的，加上 tailscale-、x-forwarded- 開頭的（2-1 要看的）。名稱也是對方決定的字，其他的只算個數。 */
const KNOWN_HEADERS = new Set([
  'accept', 'accept-encoding', 'accept-language', 'cache-control', 'connection', 'content-length', 'content-type', 'cookie', 'dnt',
  'forwarded', 'host', 'if-modified-since', 'if-none-match', 'keep-alive', 'origin', 'pragma', 'priority', 'purpose', 'range', 'referer',
  'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-user',
  'sec-purpose', 'sec-websocket-extensions', 'sec-websocket-key', 'sec-websocket-protocol', 'sec-websocket-version', 'service-worker',
  'te', 'upgrade', 'upgrade-insecure-requests', 'user-agent', 'via', 'x-requested-with',
]);
const KNOWN_PREFIX = /^(?:tailscale|x-forwarded)-[a-z0-9-]{1,30}$/;

export function headerNames(headers) {
  const names = [];
  let odd = 0;
  for (const name of Object.keys(headers)) {
    if (KNOWN_HEADERS.has(name) || KNOWN_PREFIX.test(name)) names.push(name);
    else odd += 1;
  }
  names.sort();
  return { names, odd };
}

/** 探針只接受從本機或 Tailscale 的網址來的請求（擋 DNS rebinding 這種借別的網域連進來的網頁）。 */
/** 印進 log 的錯誤代碼：只印 Node 那種固定的大寫代碼或錯誤的類別名稱，別的寫成「不明」（自訂的代碼可能帶任意文字）。 */
export const errorCode = (error) => {
  if (typeof error?.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(error.code)) return error.code;
  if (typeof error?.name === 'string' && /^[A-Za-z]{1,40}$/.test(error.name)) return error.name;
  return '不明';
};

const allowedHost = (host) => /^(?:本機|Tailscale)/.test(hostKind(host));

function census(seen, log, kind, req) {
  const { names, odd } = headerNames(req.headers);
  const site = req.headers['sec-fetch-site'];
  const siteText = site === undefined ? '沒有' : FETCH_SITES.has(site) ? site : '其他值';
  const summary = [
    `Host：${hostKind(req.headers.host)}`,
    `Tailscale-Funnel-Request：${'tailscale-funnel-request' in req.headers ? '有' : '沒有'}`,
    `Tailscale-User-Login：${'tailscale-user-login' in req.headers ? '有' : '沒有'}`,
    `Sec-Fetch-Site：${siteText}`,
    `名稱：${names.join(', ')}${odd ? `（另有 ${odd} 個不在清單裡的名稱）` : ''}`,
  ].join('；');
  const key = `${kind}|${summary}`;
  if (seen.has(key) || seen.size >= 200) return;
  seen.add(key);
  log(`第一次看到這組標頭（${kind}）：${summary}`);
}

const pad = (n) => String(n).padStart(2, '0');
const clock = (date = new Date()) => `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at > 0) out[part.slice(0, at).trim()] = part.slice(at + 1).trim();
  }
  return out;
}

/** cookie 的值是「時分秒-第幾個」，由伺服器產生；看到別的寫法就當成沒有。 */
function cookieText(value) {
  const match = /^(\d{2})(\d{2})(\d{2})-(\d{1,6})$/.exec(value ?? '');
  return match ? `${match[1]}:${match[2]}:${match[3]} 設的第 ${match[4]} 個` : null;
}

// ── 裝置送回來的結果：只收列舉值與數字 ──────────────────────────────────

const INT = 'int';
const NUM = 'num';
const SNUM = 'snum'; // 有正負號的數字（時間的偏移）
const BOOL = 'bool';
// 點按的一組（一般、卡住）。定義見 page/app.mjs 第 4 段：偏移是「處理開始 − event.timeStamp」，基準不對的不進「放開到畫面」。
const TAP_GROUP = {
  taps: INT, medianMs: { nullable: NUM }, p95Ms: { nullable: NUM }, maxMs: { nullable: NUM },
  handlerToFrameMedianMs: { nullable: NUM },
  offsetMedianMs: { nullable: SNUM }, offsetMinMs: { nullable: SNUM }, offsetMaxMs: { nullable: SNUM },
  badStamps: INT, rafParamBeforeInput: INT,
};
/** 結果的開頭：哪台裝置、哪種模式。這幾欄不對就整份不收。 */
const REPORT_HEADER = {
  device: ['iphone', 'ipad', 'other'],
  osMajor: { nullable: INT },
  osSource: ['ua', 'user', 'unknown'],
  standalone: BOOL,
  lowPower: BOOL,
  pageErrors: INT,
};
/** 各段的結果：一段不對只丟那一段，其他段照收（第 2 段獨立查核 S1）。 */
const REPORT_SECTIONS = {
  idle: { nullable: { samples: INT, medianMs: NUM, p95Ms: NUM, hz: NUM } },
  input: { nullable: { normal: TAP_GROUP, busy: TAP_GROUP, busyNotQueued: INT, repeats: INT } },
  ws: { nullable: { sent: INT, received: INT, medianMs: { nullable: NUM }, maxMs: { nullable: NUM } } },
  big: { nullable: { receivedBytes: INT, aborted: BOOL } },
  dock: { nullable: { moves: INT } },
  push: { nullable: { permission: ['granted', 'denied', 'default', 'unsupported'] } },
};

/**
 * 照結構檢查一個值；不認得的欄位、型別不對、數字超出範圍（INT、NUM 是 0～1e9，SNUM 是 ±1e9）都算錯，回傳錯的欄位路徑。
 * 路徑只由結構裡寫死的名稱組成：不認得的欄位寫成 <不認得的欄位>，送來的鍵名不會進 log 與回應。
 */
function checkValue(value, schema, path) {
  if (schema === INT) return Number.isInteger(value) && value >= 0 && value <= 1e9 ? undefined : path;
  if (schema === NUM) return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e9 ? undefined : path;
  if (schema === SNUM) return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e9 ? undefined : path;
  if (schema === BOOL) return typeof value === 'boolean' ? undefined : path;
  if (Array.isArray(schema)) return schema.includes(value) ? undefined : path;
  if (Object.hasOwn(schema, 'nullable')) return value === null ? undefined : checkValue(value, schema.nullable, path);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return path;
  for (const key of Object.keys(value)) if (!Object.hasOwn(schema, key)) return `${path}.<不認得的欄位>`;
  for (const [key, child] of Object.entries(schema)) {
    if (!Object.hasOwn(value, key)) return `${path}.${key}`;
    const bad = checkValue(value[key], child, `${path}.${key}`);
    if (bad) return bad;
  }
  return undefined;
}

/**
 * 檢查裝置送回的結果。開頭不對或有不認得的欄位：回傳 { error: 路徑 }，整份不收。
 * 否則回傳 { report, rejected }：格式不對（或沒送）的段在 report 裡是 null，路徑列在 rejected。
 */
export function checkReport(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'report' };
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(REPORT_HEADER, key) && !Object.hasOwn(REPORT_SECTIONS, key)) return { error: 'report.<不認得的欄位>' };
  }
  const report = {};
  for (const [key, schema] of Object.entries(REPORT_HEADER)) {
    const bad = Object.hasOwn(value, key) ? checkValue(value[key], schema, `report.${key}`) : `report.${key}`;
    if (bad) return { error: bad };
    report[key] = value[key];
  }
  const rejected = [];
  for (const [key, schema] of Object.entries(REPORT_SECTIONS)) {
    const bad = Object.hasOwn(value, key) ? checkValue(value[key], schema, `report.${key}`) : `report.${key}`;
    if (bad) rejected.push(bad);
    report[key] = bad ? null : value[key];
  }
  return { report, rejected };
}

const ms = (n) => (n === null ? '—' : `${n.toFixed(1)} 毫秒`);
const OS_SOURCE = { ua: '（瀏覽器自稱）', user: '（使用者選的）', unknown: '' };

function tapLines(name, g) {
  return [
    `放開到下一個畫面（${name}）：${g.taps} 次，中位數 ${ms(g.medianMs)}、p95 ${ms(g.p95Ms)}、最大 ${ms(g.maxMs)}；處理到畫面的中位數 ${ms(g.handlerToFrameMedianMs)}`,
    `  偏移（處理開始 − event.timeStamp）中位數 ${ms(g.offsetMedianMs)}、最小 ${ms(g.offsetMinMs)}、最大 ${ms(g.offsetMaxMs)}；基準不對（負的或超過 1 秒，不算進上面）${g.badStamps} 次；回呼的時間參數比輸入早 ${g.rafParamBeforeInput} 次`,
  ];
}

/** 結果寫成給人看的幾行（只有列舉值與數字）。r 是 checkReport 回傳的 report。 */
export function formatReport(r) {
  const device = { iphone: 'iPhone', ipad: 'iPad', other: '其他裝置' }[r.device];
  const os = r.osMajor === null ? '不明' : `${r.osMajor}${OS_SOURCE[r.osSource]}`;
  const lines = [`${device}、iOS ${os}、${r.standalone ? '主畫面 App' : '瀏覽器'}、低耗電模式：${r.lowPower ? '開' : '關'}、頁面出錯 ${r.pageErrors} 次`];
  // Safari 的時鐘只到 1 毫秒，中位數 16 或 17 都是 60 Hz：判讀看「5 秒內幾個間隔」。
  if (r.idle) lines.push(`閒著的畫面：5 秒內 ${r.idle.samples} 個間隔（300 上下是 60 Hz、150 上下是 30 Hz），中位數 ${ms(r.idle.medianMs)}、p95 ${ms(r.idle.p95Ms)}`);
  if (r.input) {
    lines.push(...tapLines('一般', r.input.normal));
    lines.push(...tapLines('按下時主執行緒忙 300 毫秒、在卡住時放開', r.input.busy));
    lines.push(`  卡住時按下、卡完才放開（不算進上面）${r.input.busyNotQueued} 次；按住鍵盤自動重複（不算）${r.input.repeats} 次`);
  }
  if (r.ws) lines.push(`WebSocket 回音：送 ${r.ws.sent} 則、收回 ${r.ws.received} 則，來回中位數 ${ms(r.ws.medianMs)}、最大 ${ms(r.ws.maxMs)}`);
  if (r.big) lines.push(`大下載：收到 ${(r.big.receivedBytes / 1048576).toFixed(1)} MB 後${r.big.aborted ? '取消' : '沒有取消'}`);
  if (r.dock) lines.push(`dockview：頁面記到 ${r.dock.moves} 次拖拉`);
  if (r.push) lines.push(`通知權限：${r.push.permission}`);
  return lines;
}

// ── 伺服器 ─────────────────────────────────────────────────────────────

function readBody(req, limit = MAX_BODY) {
  return new Promise((done, fail) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        // 先回 413、送完再關連線；不先關，用戶端才收得到回應。
        req.pause();
        fail(Object.assign(new Error('太大'), { status: 413 }));
      } else chunks.push(chunk);
    });
    req.on('end', () => done(Buffer.concat(chunks)));
    req.on('error', fail);
  });
}

async function readJson(req) {
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw Object.assign(new Error('要 JSON'), { status: 415 });
  try {
    return JSON.parse((await readBody(req)).toString('utf8'));
  } catch (error) {
    if (error.status) throw error;
    throw Object.assign(new Error('讀不懂 JSON'), { status: 400 });
  }
}

/** 裝置送來的推播訂閱：網址要在允許清單裡，金鑰的長度要對、公鑰是曲線上的點。回傳推播服務的名稱，不對就回傳 undefined。 */
export function checkSubscription(subscription, services = PUSH_SERVICES) {
  if (!subscription || typeof subscription.endpoint !== 'string' || subscription.endpoint.length > 2000) return undefined;
  let url;
  try {
    url = new URL(subscription.endpoint);
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  const service = services.find((s) => s.pattern.test(url.origin));
  if (!service) return undefined;
  const { p256dh, auth } = subscription.keys ?? {};
  if (typeof p256dh !== 'string' || typeof auth !== 'string' || !/^[A-Za-z0-9_-]+=*$/.test(p256dh + auth)) return undefined;
  const point = Buffer.from(p256dh, 'base64url');
  // 只收未壓縮的點（0x04 開頭，RFC 8291）；0x06、0x07 的混合寫法 OpenSSL 也認得，留到加密時才失敗。
  if (point.length !== 65 || point[0] !== 4 || Buffer.from(auth, 'base64url').length !== 16) return undefined;
  try {
    const probe = createECDH('prime256v1');
    probe.generateKeys();
    probe.computeSecret(Buffer.from(p256dh, 'base64url'));
  } catch {
    return undefined;
  }
  return service.name;
}

/**
 * 啟動探針伺服器，只聽 127.0.0.1。回傳 { host, port, close() }（host 是實際聽的位址）。
 * 選項（測試用）：port（0 是隨便一個空的埠）、log、pushServices、pushDelayMs、fetchImpl、bigBytes、bigStallMs、dockview、now。
 */
export async function startProbeServer({
  port = DEFAULT_PORT,
  log = (line) => console.log(`[探針] ${line}`),
  pushServices = PUSH_SERVICES,
  pushDelayMs = 10_000,
  fetchImpl = fetch,
  bigBytes = 64 * 1024 * 1024,
  bigStallMs = 60_000,
  dockview = loadDockview(),
} = {}) {
  const page = (name) => readFileSync(join(HERE, 'page', name));
  const files = new Map([
    ['/', ['text/html; charset=utf-8', page('index.html')]],
    ['/app.mjs', ['text/javascript; charset=utf-8', page('app.mjs')]],
    ['/sw.js', ['text/javascript; charset=utf-8', page('sw.js')]],
    ['/style.css', ['text/css; charset=utf-8', page('style.css')]],
    ['/manifest.webmanifest', ['application/manifest+json; charset=utf-8', Buffer.from(MANIFEST)]],
    ['/icon-180.png', ['image/png', solidPng(180, [15, 23, 42])]],
    ['/icon-192.png', ['image/png', solidPng(192, [15, 23, 42])]],
    ['/icon-512.png', ['image/png', solidPng(512, [15, 23, 42])]],
    ['/vendor/dockview-core.mjs', ['text/javascript; charset=utf-8', dockview.esm]],
    ['/vendor/dockview.css', ['text/css; charset=utf-8', Buffer.from(dockview.css)]],
  ]);
  const vapid = generateVapidKeys();
  const seen = new Set();
  const push = { phase: 'idle', timer: undefined, status: undefined, reason: undefined, service: undefined };
  const sockets = new Set();
  let cookieCount = 0;
  let closing = false;

  const send = (res, status, type, body, extra = {}) => {
    res.writeHead(status, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ...extra,
    });
    res.end(body);
  };
  const json = (res, status, value, extra) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(value), extra);

  const csp = (host) => {
    const wsHost = /^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(host ?? '') ? ` wss://${host} ws://${host}` : '';
    return [
      "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self'", `connect-src 'self'${wsHost}`,
      "worker-src 'self'", "manifest-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'", "object-src 'none'",
    ].join('; ');
  };

  function bigDownload(req, res) {
    const started = Date.now();
    const chunk = Buffer.alloc(64 * 1024);
    let sent = 0;
    let finished = false;
    let stallTimer;
    const mb = () => (sent / 1048576).toFixed(1);
    const stop = (line) => {
      if (finished) return;
      finished = true;
      clearTimeout(stallTimer);
      log(line);
    };
    const armStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stop(`大下載：下游 ${bigStallMs / 1000} 秒沒收資料、也沒關連線，伺服器自己停（已送 ${mb()} MB）`);
        res.destroy();
      }, bigStallMs);
    };
    res.on('close', () => {
      if (sent < bigBytes) stop(`大下載：連線在送完前被關掉（已送 ${mb()} MB，開始後 ${((Date.now() - started) / 1000).toFixed(1)} 秒），之後不再送`);
    });
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(bigBytes),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    log('大下載：開始送');
    const pump = () => {
      armStall();
      while (!finished && sent < bigBytes && !res.destroyed) {
        const piece = sent + chunk.length <= bigBytes ? chunk : chunk.subarray(0, bigBytes - sent);
        sent += piece.length;
        if (!res.write(piece)) return res.once('drain', pump);
      }
      if (!finished && sent >= bigBytes) {
        res.end();
        stop(`大下載：整個送完（${mb()} MB），沒有被取消`);
      }
    };
    pump();
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://probe.invalid');
    const kind = url.pathname.startsWith('/api/') ? 'API' : '頁面與檔案';
    if ('tailscale-funnel-request' in req.headers) {
      log('擋下：經 Funnel 從網際網路進來的請求');
      return json(res, 403, { error: 'funnel' });
    }
    if (!allowedHost(req.headers.host)) {
      log('擋下：Host 不是本機也不是 Tailscale 的網址');
      return json(res, 403, { error: 'host' });
    }
    // 過了 Funnel 與 Host 兩道才統計標頭：標頭的名稱也是對方決定的字。
    census(seen, log, kind, req);
    // 探針頁自己的請求都是同源；別的網站的網頁送來的 API 請求一律擋。
    if (kind === 'API' && ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
      log('擋下：別的網站送來的 API 請求');
      return json(res, 403, { error: 'site' });
    }
    const file = req.method === 'GET' && files.get(url.pathname);
    if (file) {
      const extra = url.pathname === '/' ? { 'Content-Security-Policy': csp(req.headers.host) } : {};
      return send(res, 200, file[0], file[1], extra);
    }
    const route = `${req.method} ${url.pathname}`;
    const side = url.searchParams.get('side');
    if (route.endsWith('/api/cookie/set') || route.endsWith('/api/cookie/see') || route.endsWith('/api/cookie/clear')) {
      if (!Object.hasOwn(COOKIES, side ?? '')) return json(res, 400, { error: 'side' });
    }
    switch (route) {
      case 'GET /api/push/key':
        return json(res, 200, { publicKey: vapid.publicKey.toString('base64url') });
      case 'POST /api/push/test': {
        const body = await readJson(req);
        const service = checkSubscription(body?.subscription, pushServices);
        if (!service) {
          log('推播：裝置送來的訂閱不合規定（網址不在允許清單或金鑰長度不對），不送');
          return json(res, 400, { error: 'subscription' });
        }
        if (push.phase === 'waiting') return json(res, 409, { error: 'waiting' });
        Object.assign(push, { phase: 'waiting', status: undefined, reason: undefined, service });
        const subscription = { endpoint: body.subscription.endpoint, keys: { p256dh: body.subscription.keys.p256dh, auth: body.subscription.keys.auth } };
        log(`推播：${pushDelayMs / 1000} 秒後送一則測試通知（推播服務：${service}）`);
        push.timer = setTimeout(async () => {
          // sendPush 自己不丟錯（加密失敗也回 status 0）；這裡再接一層，計時器裡的錯不會讓整支停掉。
          const result = await sendPush({
            // TTL 5 分鐘（產品是 60 秒，4b）：裝置剛好離線一下時，2-4 才分得出「晚到」與「沒到」。
            subscription, keys: vapid, sub: CONTACT, fetchImpl, ttlSeconds: 300,
            payload: { title: 'iStock 探針', body: `測試通知（${clock()} 送出）` },
          }).catch(() => ({ status: 0, reason: 'internal' }));
          if (closing) return;
          Object.assign(push, { phase: result.status >= 200 && result.status < 300 ? 'sent' : 'failed', status: result.status, reason: result.reason });
          log(`推播：推播服務回 ${result.status}${result.reason ? `（${result.reason}）` : ''}`);
        }, pushDelayMs);
        return json(res, 202, { delayMs: pushDelayMs });
      }
      case 'GET /api/push/status':
        return json(res, 200, { phase: push.phase, status: push.status ?? null, reason: push.reason ?? null, service: push.service ?? null });
      case 'POST /api/cookie/set': {
        const now = new Date();
        cookieCount += 1;
        const value = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${cookieCount}`;
        log(`cookie：在 ${SIDE_NAME[side]} 設了 ${COOKIES[side]}（${cookieText(value)}）`);
        return json(res, 200, { set: cookieText(value) }, {
          'Set-Cookie': `${COOKIES[side]}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=3600`,
        });
      }
      case 'GET /api/cookie/see': {
        const jar = parseCookies(req.headers.cookie);
        const seenNow = { app: cookieText(jar[COOKIES.app]), browser: cookieText(jar[COOKIES.browser]) };
        log(`cookie：從 ${SIDE_NAME[side]} 看，App 的：${seenNow.app ?? '沒有'}；Safari 的：${seenNow.browser ?? '沒有'}`);
        return json(res, 200, seenNow);
      }
      case 'POST /api/cookie/clear':
        log(`cookie：在 ${SIDE_NAME[side]} 清掉兩個 cookie`);
        res.setHeader('Set-Cookie', Object.values(COOKIES).map((name) => `${name}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`));
        return json(res, 200, { cleared: true });
      case 'GET /api/big':
        return bigDownload(req, res);
      case 'POST /api/report': {
        const checked = checkReport(await readJson(req));
        if (checked.error) {
          log(`結果：格式不對（${checked.error}），不收`);
          return json(res, 400, { error: checked.error });
        }
        log('結果：');
        for (const path of checked.rejected) log(`  ${path} 格式不對或沒送，這段沒收`);
        for (const line of formatReport(checked.report)) log(`  ${line}`);
        return json(res, 200, { ok: true, rejected: checked.rejected });
      }
      default:
        return json(res, 404, { error: 'not found' });
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      const status = error?.status ?? 500;
      if (status === 500) log(`處理請求時出錯（${errorCode(error)}）`);
      if (res.headersSent) return res.destroy();
      if (status === 413) res.once('finish', () => req.destroy());
      json(res, status, { error: status }, status === 413 ? { Connection: 'close' } : {});
    });
  });

  server.on('upgrade', (req, socket) => {
    // 先接 socket 的錯誤：被拒絕的升級、對方重設連線，都不能讓整支停掉。
    socket.on('error', () => socket.destroy());
    let pathname;
    try {
      pathname = new URL(req.url, 'http://probe.invalid').pathname;
    } catch {
      pathname = undefined;
    }
    const key = req.headers['sec-websocket-key'];
    const refuse = (line) => {
      log(line);
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    };
    if ('tailscale-funnel-request' in req.headers) return refuse('WebSocket：擋下經 Funnel 從網際網路進來的升級');
    if (!allowedHost(req.headers.host)) return refuse('WebSocket：擋下，Host 不是本機也不是 Tailscale 的網址');
    census(seen, log, 'WebSocket', req);
    if (pathname !== '/ws' || req.headers.upgrade?.toLowerCase() !== 'websocket'
      || req.headers['sec-websocket-version'] !== '13' || typeof key !== 'string' || Buffer.from(key, 'base64').length !== 16) {
      return refuse('WebSocket：升級的請求不合規定，關掉');
    }
    // 探針頁的 WebSocket 一定帶 Origin，而且和 Host 同一個主機；別的網頁開的一律擋。
    let sameOrigin = false;
    try {
      sameOrigin = typeof req.headers.origin === 'string' && new URL(req.headers.origin).host === req.headers.host;
    } catch {
      sameOrigin = false;
    }
    if (!sameOrigin) return refuse('WebSocket：擋下，沒有 Origin 或 Origin 的主機和 Host 不一樣');
    const originMatches = 'Origin 的主機和 Host 一樣';
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${acceptValue(key)}`, '', ''].join('\r\n'));
    socket.setNoDelay(true);
    sockets.add(socket);
    log(`WebSocket：升級成功（${originMatches}）`);
    echo(socket, {
      onClose: (count) => {
        sockets.delete(socket);
        if (!closing) log(`WebSocket：連線結束，回音了 ${count} 則`);
      },
    });
  });

  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', fail);
      done();
    });
  });

  return {
    host: server.address().address,
    port: server.address().port,
    vapidPublicKey: vapid.publicKey,
    close: () => new Promise((done) => {
      closing = true;
      clearTimeout(push.timer);
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      server.close(() => done());
    }),
  };
}

function parsePort(argv) {
  const at = argv.indexOf('--port');
  if (at === -1) return DEFAULT_PORT;
  const port = Number(argv[at + 1]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Object.assign(new Error('--port 要接 1024～65535 的數字'), { code: 'BAD_PORT' });
  return port;
}

async function main(argv) {
  const unknown = argv.filter((arg, i) => arg !== '--port' && argv[i - 1] !== '--port');
  if (unknown.length) {
    console.error('用法：node tools/probes/device/server.mjs [--port 8787]');
    return 2;
  }
  // 最後一道：任何沒接住的錯只印錯誤代碼就結束，不讓 Node 印堆疊（帶本機路徑與送來的字）。
  const crash = (error) => {
    console.error(`[探針] 出錯停下：錯誤代碼 ${errorCode(error)}`);
    process.exit(1);
  };
  process.on('uncaughtException', crash);
  process.on('unhandledRejection', crash);
  let probe;
  try {
    const port = parsePort(argv);
    const dockview = loadDockview();
    probe = await startProbeServer({ port, dockview });
    console.log(`[探針] 在 127.0.0.1:${probe.port} 等著（dockview-core ${dockview.version}）。`);
    // 不直接給 tailscale 的指令：它成功時會印出這台電腦的完整私人網址，serve.mjs 代跑、不轉印（獨立查核 M1）。
    const portArg = probe.port === DEFAULT_PORT ? '' : ` --port ${probe.port}`;
    console.log(`[探針] 接上 Tailscale：另開一個視窗跑 node tools/probes/device/serve.mjs on${portArg}`);
    console.log('[探針] 做完：Ctrl+C 停掉這支，再跑 node tools/probes/device/serve.mjs off');
  } catch (error) {
    // 只印我們自己寫的訊息與錯誤代碼：Node 的訊息可能帶著本機路徑。
    const own = ['NO_DOCKVIEW', 'DOCKVIEW_VERSION', 'DOCKVIEW_CSS', 'BAD_PORT'].includes(error?.code);
    console.error(`[探針] 啟動失敗：${own ? error.message : `錯誤代碼 ${errorCode(error)}`}`);
    return 1;
  }
  const stop = () => probe.close().then(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  return undefined;
}

/** 是不是直接執行這個檔：兩邊都換成真正的路徑再比（經符號連結或 junction 執行時也認得，和 repo 其他工具同一個寫法）。 */
function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) {
  main(process.argv.slice(2)).then((code) => {
    if (code !== undefined) process.exitCode = code;
  });
}
