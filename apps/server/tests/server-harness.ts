// 第 4 段的測試共用：把整個伺服器（server.ts 的 runServer）用模擬行情、手動的時鐘與計時器跑起來，
// 再用真的 127.0.0.1 連線送 HTTP 與 WebSocket（自己寫的最小用戶端：標頭與每一個位元組都由測試決定）。
// 資料夾是每個測試自己的暫存資料夾。
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import type { Micros } from '@istock/sdk';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import { connectAdmin } from '../src/admin/client.ts';
import type { AdminClient } from '../src/admin/client.ts';
import type { ManualClock, SimAdapter, SimAdapterConfig } from '@istock/adapter-sim';
import { createCalendar, holidayTables } from '../src/core/calendar.ts';
import type { ServeQuery } from '../src/net/funnel.ts';
import type { SessionLimits } from '../src/net/session.ts';
import { currentPlatform } from '../src/platform/index.ts';
import type { Platform } from '../src/platform/index.ts';
import { runServer } from '../src/server.ts';
import type { RunningServer, ServerOptions } from '../src/server.ts';
import { createMemoryVault } from '../src/vault/vault.ts';
import { at, closeBeforeRemoving, manualTimers, tempDir, within } from './harness.ts';

export { at, within };

/** 只有 HTTPS 轉送、目標是 port 的 `tailscale serve status --json`（第 2 段記下的欄位結構，主機是假的）。 */
export const serveJson = (port: number, extra: Record<string, unknown> = {}) => JSON.stringify({
  TCP: { '443': { HTTPS: true } },
  Web: { 'example-host.example.ts.net:443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } }, // leak-ok: 自編的測試主機名稱
  ...extra,
});

export interface TestServer extends RunningServer {
  dir: string;
  clock: ManualClock;
  sim: SimAdapter;
  signals: EventEmitter;
  /** 時鐘往前走 ms 毫秒（每一秒推資料、跑計時器與 tick）。 */
  advance(ms: number, stepMs?: number): Promise<void>;
  /** 等背景的訂閱與快照的查詢做完。 */
  settle(): Promise<void>;
  /** 讓計時器照現在的時鐘跑一次（不走時鐘）。 */
  fire(): void;
  /** 配對一台裝置，回 Cookie 標頭要帶的字串。 */
  pair(userAgent?: string): Promise<{ cookie: string; deviceId: string; setCookie: string }>;
  host: string;
  origin: string;
}

export interface TestServerOptions {
  start?: Micros;
  /** 換掉 `tailscale serve status --json`：預設是「沒裝」。 */
  query?: (port: number) => Promise<ServeQuery> | ServeQuery;
  /** 有一個假的真來源開著（轉接器沒宣告 simulated）。 */
  realSource?: boolean;
  /** 假的真來源被啟動時叫一次。 */
  onSourceStart?: () => void;
  sessionLimits?: Partial<SessionLimits>;
  sim?: Partial<SimAdapterConfig>;
  platform?: Partial<Platform>;
  server?: Partial<ServerOptions>;
  core?: ServerOptions['core'];
  /** 資料夾（預設新開一個暫存資料夾）。 */
  dir?: string;
}

export async function startServer(t: { after(fn: () => Promise<void>): void }, options: TestServerOptions = {}): Promise<TestServer> {
  let running: RunningServer | undefined;
  // 先登記關機，再開資料夾：after 照登記的順序跑，關好了才刪資料夾。
  // 關機也有時限：卡住時寫出在等伺服器關機，不是等到整個測試的時限、只看到 after hook 失敗。
  t.after(async () => { if (running) await within(running.stop('test-end'), '測試結束時伺服器關機', 20_000); });
  const dir = options.dir ?? tempDir(t);
  const clock = createClock({ kind: 'manual', day: '2026-12-01' }) as ManualClock;
  clock.set(options.start ?? at('09:00:00'));
  const systemNow = () => clock.now();
  const timers = manualTimers(systemNow);
  const signals = new EventEmitter();
  let sim!: SimAdapter;
  let port = 0;
  const base = currentPlatform();
  const platform: Platform = {
    ...base,
    queryServe: async () => (options.query ? options.query(port) : { kind: 'missing' }),
    ...(options.realSource ? { createVault: () => createMemoryVault() } : {}),
    ...options.platform,
  };
  const outcome = await runServer({
    dataDir: dir,
    platform,
    clock,
    createAdapter(emit) {
      sim = createSimAdapter({ config: { ...DEFAULT_CONFIG, instruments: 40, subscriptionLimit: 200, ...options.sim }, clock, emit, systemNow: () => clock.now() / 1000 });
      if (!options.realSource) return sim;
      // 假的真來源：同一個模擬行情（連時鐘都在），只是沒宣告 simulated。伺服器只看這個宣告（R1-S7）。
      const real = Object.create(sim) as SimAdapter;
      Object.defineProperty(real, 'simulated', { value: undefined });
      Object.defineProperty(real, 'start', { value: () => { options.onSourceStart?.(); sim.start(); } });
      return real;
    },
    venue: 'SIM',
    calendar: createCalendar(holidayTables({ simHolidays: [] })),
    quota: 200,
    port: 0,
    identities: [],
    vault: options.realSource ? 'platform' : 'memory',
    signals,
    systemNow,
    timers,
    autoTick: false,
    storage: { flushEveryMs: 5 },
    // 手動的時鐘一步就走好幾秒、不等查詢回來：查詢的逾時照測試的時鐘算會在查詢回來前就到（harness.ts 同樣的做法）。
    core: { schedulerLimits: { queryTimeoutMs: 24 * 3600_000 }, sleepGapMicros: 24 * 3600_000_000, alertBackfillTimeoutMs: 24 * 3600_000, ...options.core },
    ...(options.sessionLimits ? { sessionLimits: options.sessionLimits } : {}),
    ...options.server,
  });
  if (!outcome.ok) throw new Error(`伺服器沒有啟動（代碼 ${outcome.code}）`);
  running = outcome.server;
  closeBeforeRemoving(dir, () => outcome.server.stop('test-end'));
  port = running.port;
  /** 連得到伺服器的地方：Linux 部署時是 Unix socket。 */
  const entrance = options.server?.deviceSocket?.path ?? port;
  // 照實際的埠再查一次（runServer 也查了，這裡確定是照最新的假回應）。
  await running.funnel.check();
  const host = `127.0.0.1:${port}`;
  const fire = () => timers.fire();
  const advance = async (ms: number, stepMs = 1000) => {
    const end = clock.now() + ms * 1000;
    while (clock.now() < end) {
      clock.set(Math.min(end, clock.now() + stepMs * 1000));
      sim.pump();
      timers.fire();
      await running!.core.tick();
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const server: TestServer = Object.assign(Object.create(running) as RunningServer, {
    dir, clock, sim, signals, advance, fire, host, origin: `http://${host}`,
    stop: (...args: Parameters<RunningServer['stop']>) => within(running!.stop(...args), '伺服器關機', 20_000),
    async settle() {
      for (let i = 0; i < 5; i++) {
        await running!.core.subscriptions.settled();
        await running!.core.snapshots.idle();
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
    async pair(userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0 Safari/537.36') {
      const { code } = running!.devices.createPairingCode();
      const res = await request(entrance, { method: 'POST', path: '/api/pair', headers: { 'Content-Type': 'application/json', 'User-Agent': userAgent, Origin: target(entrance).origin }, body: JSON.stringify({ code }) });
      if (res.status !== 200) throw new Error(`配對失敗：${res.status}`);
      const setCookie = String(res.headers['set-cookie']?.[0] ?? '');
      const cookie = setCookie.split(';')[0]!;
      return { cookie, setCookie, deviceId: (JSON.parse(res.body.toString('utf8')) as { deviceId: string }).deviceId };
    },
  }) as TestServer;
  return server;
}

/**
 * 連測試伺服器的管理通道（用它自己的通行碼）。每個指令最多等 ms 毫秒（預設 10 秒）的結果：伺服器不回時寫出是哪個指令，
 * 不是等到整個測試逾時（第 4 段補測的第一輪審查）。
 */
export async function connectTestAdmin(s: { admin: { endpoint: string; keyFile: string } }, ms = 10_000): Promise<AdminClient> {
  const client = await within(connectAdmin(s.admin.endpoint, Buffer.from(readFileSync(s.admin.keyFile, 'utf8'), 'hex')), '管理通道的互相確認', ms);
  return {
    call: (cmd, args) => within(client.call(cmd, args), `管理通道指令 ${cmd} 的結果`, ms),
    close: () => client.close(),
  };
}

/** 測試的私人網路網址（Linux 部署時在 X-Forwarded-Host）。 */
export const PRIVATE_HOST = 'example-host.example.ts.net'; // leak-ok: 自編的測試主機名稱

/** 連到哪裡：127.0.0.1 的埠，或 Unix socket 的路徑（Linux 部署）。標頭照 `tailscale serve` 轉給 Unix socket 時的樣子。 */
const target = (at: number | string): { connect: { host: string; port: number } | { socketPath: string }; headers: Record<string, string>; origin: string } => (typeof at === 'number'
  ? { connect: { host: '127.0.0.1', port: at }, headers: { Host: `127.0.0.1:${at}` }, origin: `http://127.0.0.1:${at}` }
  : { connect: { socketPath: at }, headers: { Host: 'localhost', 'X-Forwarded-Host': PRIVATE_HOST }, origin: `https://${PRIVATE_HOST}` });

export interface Response {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

/**
 * 送一個 HTTP 請求到 127.0.0.1 的埠或 Unix socket（Host 預設見 target，可以換；給 undefined 是不帶）。最多等 timeoutMs（預設 15 秒）：伺服器不回應時
 * 失敗、寫出是哪一個請求，不是等到整個測試逾時（R1-S10）。
 */
export function request(port: number | string, options: { method?: string; path: string; headers?: Record<string, string | undefined>; body?: string | Buffer; timeoutMs?: number }): Promise<Response> {
  const method = options.method ?? 'GET';
  const ms = options.timeoutMs ?? 15_000;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`${method} ${options.path.split('?')[0]}：${ms / 1000} 秒內沒有收完回應`));
    }, ms);
    const done = <T>(fn: (value: T) => void) => (value: T) => { clearTimeout(timer); fn(value); };
    const headers = Object.fromEntries(Object.entries({ ...target(port).headers, ...options.headers }).filter(([, v]) => v !== undefined));
    const req = httpRequest({ ...target(port).connect, method, path: options.path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', done(() => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })));
      res.on('error', done(reject));
    });
    req.on('error', done(reject));
    req.end(options.body);
  });
}

export interface WsClient {
  /** 握手的狀態碼（101 是成功）。 */
  status: number;
  /** 握手回應的標頭（小寫）。 */
  headers: Record<string, string>;
  /** 收到的訊息（已經解成 JSON）。 */
  messages: Record<string, unknown>[];
  socket: Socket;
  send(message: unknown): void;
  /** 送一個自己組的框（測試違反協定的情況）。 */
  sendFrame(opcode: number, payload: Buffer, options?: { fin?: boolean; mask?: boolean; declaredLength?: number }): void;
  /** 等到有一則符合的訊息（從頭找起，含已經收到的）。 */
  waitFor(match: (message: Record<string, unknown>) => boolean, ms?: number): Promise<Record<string, unknown>>;
  /** 連線關掉時 resolve（伺服器送的關閉代碼；沒有關閉框就是 undefined）。測試裡用 waitClosed（有時限）。 */
  closed: Promise<number | undefined>;
  /** 等連線關掉，最多 ms 毫秒（預設 5 秒）：沒關掉就丟出寫著 what 與收到哪些訊息的錯誤。 */
  waitClosed(what: string, ms?: number): Promise<number | undefined>;
  /** 收到的 WebSocket pong 框（回應 sendFrame(9, …) 的 ping）有幾個。 */
  readonly pongs: number;
  /** 收到伺服器的關閉框了（關閉代碼；還沒收到是 undefined）。 */
  closeCode(): number | undefined;
  isClosed(): boolean;
  /** 停止讀（作業系統的緩衝區會滿：背壓）。 */
  pause(): void;
  resume(): void;
  close(): void;
}

/**
 * 連 WebSocket：自己組握手，標頭由測試決定（預設帶 127.0.0.1 的 Host 與 Origin）。預設自動回 ping。
 * answerClose: false 時收到關閉框不回、也不關自己這一邊（測試「對方不回關閉框」）。握手最多等 10 秒。
 */
export function wsConnect(port: number | string, options: { path?: string; headers?: Record<string, string | undefined>; autoPong?: boolean; answerClose?: boolean } = {}): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const answerClose = options.answerClose !== false;
    const { connect: to, headers: base, origin } = target(port);
    const socket = 'port' in to ? connect({ ...to, allowHalfOpen: !answerClose }) : connect({ path: to.socketPath, allowHalfOpen: !answerClose });
    const handshakeTimer = setTimeout(() => { socket.destroy(); reject(new Error('WebSocket 的握手 10 秒內沒有回應')); }, 10_000);
    const key = randomBytes(16).toString('base64');
    const defaults: Record<string, string | undefined> = {
      ...base, Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13', Origin: origin,
    };
    const merged = { ...defaults, ...options.headers };
    const lines = [`GET ${options.path ?? '/ws'} HTTP/1.1`, ...Object.entries(merged).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}`)];
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    let buffer = Buffer.alloc(0);
    let handshake = true;
    let closeCode: number | undefined;
    let closedFlag = false;
    let resolveClosed!: (code: number | undefined) => void;
    const closed = new Promise<number | undefined>((r) => { resolveClosed = r; });
    const waiters = new Set<() => void>();
    let pongs = 0;
    const client: WsClient = {
      status: 0,
      headers: {},
      messages: [],
      socket,
      send(message) { client.sendFrame(1, Buffer.from(JSON.stringify(message))); },
      sendFrame(opcode, payload, frameOptions = {}) {
        const fin = frameOptions.fin ?? true;
        const mask = frameOptions.mask ?? true;
        const length = frameOptions.declaredLength ?? payload.length;
        const head: number[] = [(fin ? 0x80 : 0) | opcode];
        const m = mask ? 0x80 : 0;
        if (length < 126) head.push(m | length);
        else if (length < 65536) head.push(m | 126, length >> 8, length & 255);
        else { head.push(m | 127); const big = Buffer.alloc(8); big.writeBigUInt64BE(BigInt(length)); head.push(...big); }
        const maskKey = randomBytes(4);
        const body = Buffer.from(payload);
        if (mask) for (let i = 0; i < body.length; i++) body[i] = body[i]! ^ maskKey[i % 4]!;
        socket.write(Buffer.concat([Buffer.from(head), mask ? maskKey : Buffer.alloc(0), body]));
      },
      waitFor(match, ms = 5000) {
        return new Promise((res, rej) => {
          const check = () => {
            const found = client.messages.find(match);
            if (found) { waiters.delete(check); clearTimeout(timer); res(found); return true; }
            return false;
          };
          const timer = setTimeout(() => { waiters.delete(check); rej(new Error(`等不到訊息；收到的：${JSON.stringify(client.messages.map((m) => m.type))}`)); }, ms);
          if (!check()) waiters.add(check);
        });
      },
      closed,
      waitClosed: (what, ms = 5000) => within(closed, () => `${what}（收到的：${JSON.stringify(client.messages.map((m) => m.type))}）`, ms),
      get pongs() { return pongs; },
      closeCode: () => closeCode,
      isClosed: () => closedFlag,
      pause: () => socket.pause(),
      resume: () => socket.resume(),
      close() { client.sendFrame(8, Buffer.from([0x03, 0xe8])); socket.end(); },
    };
    const parseFrames = () => {
      for (;;) {
        if (buffer.length < 2) return;
        const opcode = buffer[0]! & 0x0f;
        let length = buffer[1]! & 0x7f;
        let offset = 2;
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
        else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
        if (buffer.length < offset + length) return;
        const payload = buffer.subarray(offset, offset + length);
        buffer = buffer.subarray(offset + length);
        if (opcode === 1) {
          const message = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
          client.messages.push(message);
          // 像真的裝置一樣回 ping（不然 30 秒沒收到訊息就被斷線）。
          if (message.type === 'ping' && options.autoPong !== false && !socket.writableEnded) client.send({ type: 'pong', t: message.t });
          for (const w of [...waiters]) w();
        } else if (opcode === 8) {
          closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : undefined;
          if (answerClose) socket.end();
        } else if (opcode === 0xa) {
          pongs++;
        }
      }
    };
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (handshake) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buffer.subarray(0, end).toString('latin1').split('\r\n');
        client.status = Number(head[0]!.split(' ')[1]);
        for (const line of head.slice(1)) {
          const i = line.indexOf(':');
          client.headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
        }
        buffer = buffer.subarray(end + 4);
        handshake = false;
        clearTimeout(handshakeTimer);
        resolve(client);
        if (client.status !== 101) return;
      }
      parseFrames();
    });
    socket.on('error', (error) => { if (handshake) { clearTimeout(handshakeTimer); reject(error); } });
    socket.on('close', () => {
      closedFlag = true;
      if (handshake) { handshake = false; clearTimeout(handshakeTimer); client.status = 0; resolve(client); }
      resolveClosed(closeCode);
    });
  });
}

/** 等到條件成立（最多 ms 毫秒的真實時間）；等不到就丟出寫著 what 的錯誤。 */
export async function waitUntil(cond: () => boolean | Promise<boolean>, what: string, ms = 5000): Promise<void> {
  if (!(await until(cond, ms))) throw new Error(`${what}：${ms / 1000} 秒內沒有等到`);
}

/** 等到條件成立（最多 ms 毫秒的真實時間）；回傳成立了沒有，呼叫的人自己斷言（或用 waitUntil）。 */
export async function until(cond: () => boolean | Promise<boolean>, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return cond();
}
