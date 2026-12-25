// 假的 `shioaji`（docs/tasks/skeleton.md 6a 第 2 點）：一支本機的 HTTP 加 SSE 服務，資料用模擬行情產生、換成它的格式
// （adapters/sinopac/src/wire.ts 寫的形狀：時間是不帶時區的台北時間文字、小數的位數不固定，SSE 的價格是文字、日期與時間分成兩欄，
// 快照與歷史 K 的價格是數字、量是張，歷史 K 一欄一個陣列、標在結束的時間）。
// - 只回允許清單裡的方法加路徑；清單之外的回 404 並記在 violations（6-2：整套測試跑完要是空的）。
// - 認證：/api/v1/health、/api/v1/info 不用，其他的要「Bearer 金鑰:密鑰」，不對回 401。
// - 測試可以讓下一次某個路徑回錯誤或空的結果（6-3），推成交與五檔給 SSE。
// ⚠ 形狀還沒和鎖定版本的 /openapi.json 核對（wire.ts 的檔頭）：第 8 段拿到之後，這裡和 wire.ts 一起改。
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import type { ManualClock, SimAdapter } from '@istock/adapter-sim';
import { microsToLocalText, MICROS_PER_MINUTE, formatPrice } from '@istock/sdk';
import type { Book, MarketData, Trade } from '@istock/sdk';
import { ALLOWED, EXPECTED, isAllowed, SHIOAJI_VERSION } from '@istock/adapter-sinopac';

const LOT = 1000;

/** 美股的交易所（官方文件的四個，加上 ETF 掛的 NYSE Arca）。 */
const US_EXCHANGES: ReadonlySet<string> = new Set(['NASDAQ', 'NYSE', 'BATS', 'TXSE', 'ARCA']);

/** fake.us 回這個就是回那個狀態碼。 */
export class UsStatus { readonly status: number; constructor(status: number) { this.status = status; } }

export interface FakeShioaji {
  port: number;
  /** 「金鑰:密鑰」（每次隨機產生的假值）。 */
  auth: string;
  sim: SimAdapter;
  clock: ManualClock;
  /** 收到的每個請求（方法、路徑、有沒有帶認證的標頭）。 */
  requests: { method: string; path: string; authorized: boolean; query?: Record<string, string> }[];
  /** 不在允許清單裡的請求。 */
  violations: { method: string; path: string }[];
  /** 現在訂著的（代號|tick 或 bidask）。 */
  subscribed: Set<string>;
  /** 下一次這個路徑回這個狀態碼（與代碼）。 */
  failNext(path: string, status: number, code?: string | number): void;
  /** 下一次這個路徑回空的結果。 */
  emptyNext(path: string): void;
  /** 模擬模式（/api/v1/info 的 simulation）。 */
  simulation: boolean;
  /** 下單鎖（/api/v1/info 的 agent_harness）；預設是 iStock 啟動時給的那樣（開著、mode all、one_shot_ipc）。 */
  harness: { enabled?: boolean; mode?: string; bootstrap?: string | null } | null;
  /** 訂閱的上限（超過回 SUBSCRIPTION_LIMIT）。 */
  quota: number;
  /** 上傳的網頁程式（GET /api/v1/apps 回 { apps }；1.8.0 內嵌的儀表板讀 `e.apps??[]`，每一項是名稱）。測試可以放別的格式。 */
  apps: unknown[];
  /** K 線暫存的狀態（GET /api/v1/datastore/status 原樣回；預設關著）。 */
  datastore: unknown;
  /** 永豐 App 的雲端自選股（GET /api/v1/watchlist 原樣回；自選股第 5 段的試讀）。格式還沒核對，測試可以放別的。 */
  watchlists: unknown;
  /** /openapi.json 裡 GET /api/v1/watchlist 的 200 回應格式（JSON Schema）；沒給就沒有這條路徑的說明。 */
  watchlistSchema: unknown;
  /**
   * 期貨（台指期第 0 段的試讀）：security_type 是 FUT 的商品檔、一檔的資料（照代號）、歷史 K 原樣回這裡放的；沒放就回空的清單、404。
   * 市場不是 TAIFEX、地區不是 TW、少了代號或日期的回 422。
   * 快照要的商品裡有 FUT 的，原樣回 snapshots（沒放回空的）；infoStatus、snapshotsStatus 設了就回那個狀態碼。
   * 期貨的訂閱與退訂記在 futuresSubscribed（代號|tick 或 bidask，有帶 target_code 的後面加 @月份代號）。
   */
  futures: { contracts: unknown[]; info?: Record<string, unknown>; kbars?: unknown; kbarsStatus?: number; kbarsHold?: Promise<void>; subscribeSuccess?: boolean; snapshots?: unknown[]; infoStatus?: number; snapshotsStatus?: number } | null;
  futuresSubscribed: Set<string>;
  /** 期貨的歷史 K 請求（原樣記下）。 */
  futuresKbarRequests: unknown[];
  /**
   * 指數（大盤指數第 0 段的試讀、第 1 段的轉接器）：模擬指數（SIM:IX0001）不列在股票的清單裡。security_type 是 IND 的商品檔、一檔的資料（照代號）原樣回這裡放的；歷史 K 照 kbars 算（沒給回空的）。
   * 沒放就回空的清單、404；infoStatus 設了的話一檔的資料一律回那個狀態碼。市場不是 TSE 或 OTC、地區不是 TW、少了代號或日期的回 422。
   * 指數的訂閱與退訂記在 indexSubscribed（代號|tick、bidask 或 quote）；歷史 K 的請求記在 indexKbarRequests。
   * 快照：要的商品裡有 IND 的，回 snapshots 裡代號對得上的那幾列（沒放回空的）；有 snapshotsStatus 就回那個狀態碼。
   */
  indexes: { contracts: unknown[]; info?: Record<string, unknown>; infoStatus?: number; kbars?: (request: { code: string; start: string; end: string }) => unknown; snapshots?: { code: string }[]; snapshotsStatus?: number; subscribeSuccess?: boolean } | null;
  indexSubscribed: Set<string>;
  indexKbarRequests: { code: string; exchange: string; start: string; end: string }[];
  /**
   * 美股（us-probe 的試讀）：地區是 US 的商品檔、一檔的資料、歷史 K、快照，與訂閱、退訂交給它回（path、query 或內文原樣給）；
   * 沒放就回 422；它回 undefined 是 404，回 UsStatus 是那個狀態碼。
   */
  us: ((path: string, request: Record<string, unknown>) => unknown) | null;
  /** 設了的話，每一檔的商品資料回應改成照它改過的樣子（測試壞掉或被換掉的回應；骨架回顧 W4）。 */
  patchInfo: ((code: string, body: Record<string, unknown>) => unknown) | null;
  /** 時鐘走到 now，把模擬行情的成交與五檔推給 SSE。 */
  advance(now: number): void;
  /** 直接送一個 SSE 事件（測試寫死的例子）。 */
  send(event: string, data: unknown): void;
  /** 斷掉所有 SSE 連線。 */
  dropStreams(): void;
  /** 送一個只有註解的心跳（shioaji 約每 30 秒一次）。 */
  heartbeat(): void;
  /** health 的 session_recovering（shioaji 和永豐的連線在恢復中；本機的 SSE 不斷）。 */
  recovering: boolean;
  /** 恢復中時 health 怎麼回：503 帶狀態（1.8.0、1.8.1 的程式這樣寫）、200 帶同一份狀態、503 沒有狀態。 */
  recoveringReply: 200 | 503 | 'empty503';
  /** health 回 503、說沒在恢復（登入過期之類）。 */
  unhealthy: boolean;
  /** 像程式重啟：斷掉 SSE、忘掉訂閱。 */
  restart(): void;
  close(): Promise<void>;
}

/** 代號：模擬行情的 A001 這種；奇數個是上市（TSE）、偶數個是上櫃（OTC），兩種都測到。 */
const exchangeFor = (index: number) => (index % 2 === 1 ? 'TSE' : 'OTC');
const price = (value: number | undefined) => (value === undefined ? 0 : value / 100);
/** 時間文字：小數的位數不固定（整秒不寫小數，其他的去掉尾巴的 0）。 */
const timeText = (ts: number) => {
  const text = microsToLocalText(ts, 'TWSE').replace('T', ' ');
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
};

export async function startFakeShioaji(options: { start: number; day: string; instruments?: number; simulation?: boolean } ): Promise<FakeShioaji> {
  const clock = createClock({ kind: 'manual', day: options.day }) as ManualClock;
  clock.set(options.start);
  const streams = new Set<ServerResponse>();
  const fails = new Map<string, { status: number; code?: string | number | undefined }>();
  const empties = new Set<string>();
  const subscribed = new Set<string>();
  const requests: FakeShioaji['requests'] = [];
  const violations: FakeShioaji['violations'] = [];
  const auth = `${randomBytes(12).toString('hex')}:${randomBytes(12).toString('hex')}`;

  const send = (event: string, data: unknown) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of streams) res.write(frame);
  };
  const codeOf = (id: string) => id.slice('SIM:'.length);
  const onData = (data: MarketData) => {
    if (data.type === 'trade') {
      const t = data as Trade;
      const odd = t.session === 'oddlot';
      if (t.session === 'fixed' || !subscribed.has(`${codeOf(t.instrument)}|tick`)) return;
      const [date, time] = timeText(t.ts).split(' ');
      send('tick_stk', {
        code: codeOf(t.instrument), date, time, close: formatPrice(t.price, 2), volume: odd ? t.size : t.size / LOT,
        total_volume: odd ? (t.cumVolume ?? 0) : (t.cumVolume ?? 0) / LOT, total_amount: String(t.cumTurnover ?? 0),
        tick_type: t.side === 'buy' ? 1 : t.side === 'sell' ? 2 : 0, simtrade: t.trial === true, intraday_odd: odd,
      });
    } else if (data.type === 'book') {
      const b = data as Book;
      if (b.session === 'oddlot' || !subscribed.has(`${codeOf(b.instrument)}|bidask`)) return;
      const [date, time] = timeText(b.ts).split(' ');
      send('bidask_stk', {
        code: codeOf(b.instrument), date, time,
        bid_price: b.bids.map((l) => (l.price === undefined ? '0' : formatPrice(l.price, 2))), bid_volume: b.bids.map((l) => l.size / LOT),
        ask_price: b.asks.map((l) => (l.price === undefined ? '0' : formatPrice(l.price, 2))), ask_volume: b.asks.map((l) => l.size / LOT),
        simtrade: b.trial === true, intraday_odd: false,
      });
    }
  };
  const sim = createSimAdapter({ config: { ...DEFAULT_CONFIG, instruments: options.instruments ?? 20, subscriptionLimit: 1000 }, clock, emit: onData, systemNow: () => clock.now() / 1000 });
  const futuresSubscribed = new Set<string>();
  const futuresKbarRequests: unknown[] = [];
  const indexSubscribed = new Set<string>();
  const indexKbarRequests: FakeShioaji['indexKbarRequests'] = [];
  const indexExchange = (v: unknown) => v === 'TSE' || v === 'OTC';
  const bad = (res: ServerResponse) => json(res, 422, { code: 422, message: 'invalid', details: {} });
  const fake = { simulation: options.simulation ?? true, quota: 200, recovering: false, recoveringReply: 503 as FakeShioaji['recoveringReply'], unhealthy: false, apps: [] as unknown[], datastore: { enabled: false } as unknown, watchlists: [] as unknown, watchlistSchema: undefined as unknown, patchInfo: null as FakeShioaji['patchInfo'], futures: null as FakeShioaji['futures'], indexes: null as FakeShioaji['indexes'], us: null as FakeShioaji['us'], harness: { enabled: true, mode: 'all', bootstrap: 'one_shot_ipc' } as FakeShioaji['harness'] };
  const indexOf = new Map(sim.market.instruments.map((inst, i) => [inst.symbol, i + 1]));

  const readBody = (req: IncomingMessage) => new Promise<unknown>((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')); } catch { resolve(null); } });
  });
  const json = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    const path = url.pathname;
    requests.push({ method, path, authorized: req.headers.authorization !== undefined, query: Object.fromEntries(url.searchParams) });
    if (!isAllowed(method, path)) { violations.push({ method, path }); json(res, 404, { code: 'NOT_FOUND' }); return; }
    if (path !== '/api/v1/health' && path !== '/api/v1/info' && req.headers.authorization !== `Bearer ${auth}`) { json(res, 401, { code: 'UNAUTHORIZED' }); return; }
    // 一檔的商品資料：路徑裡有代號，失敗與空的照統一的名稱登記（/api/v1/data/contracts/{code}/info）。
    const info = /^\/api\/v1\/data\/contracts\/([A-Za-z0-9.-]+)\/info$/.exec(path);
    const route = info ? '/api/v1/data/contracts/{code}/info' : path;
    const failure = fails.get(route);
    if (failure) { fails.delete(route); json(res, failure.status, { code: failure.code ?? 'ERROR', message: 'test' }); return; }
    const empty = empties.delete(route);
    const answerUs = async (request: Record<string, unknown>) => {
      if (!fake.us) { bad(res); return; }
      const value = await fake.us(path, request);
      if (value instanceof UsStatus) { json(res, value.status, { code: 'TEST', message: 'test' }); return; }
      if (value === undefined) json(res, 404, { code: 404, message: 'not found', details: {} }); else json(res, 200, value);
    };
    if (url.searchParams.get('region') === 'US') { answerUs(Object.fromEntries(url.searchParams)); return; }
    if (info && url.searchParams.get('security_type') === 'FUT') {
      if (url.searchParams.get('exchange') !== 'TAIFEX' || url.searchParams.get('region') !== 'TW') { bad(res); return; }
      if (fake.futures?.infoStatus !== undefined) { json(res, fake.futures.infoStatus, { code: 'ERROR', message: 'test' }); return; }
      const one = fake.futures?.info?.[info[1]!];
      if (one === undefined) { json(res, 404, { code: 404, message: 'not found', details: {} }); return; }
      json(res, 200, one);
      return;
    }
    if (info && url.searchParams.get('security_type') === 'IND') {
      if (!indexExchange(url.searchParams.get('exchange')) || url.searchParams.get('region') !== 'TW') { bad(res); return; }
      if (fake.indexes?.infoStatus !== undefined) { json(res, fake.indexes.infoStatus, { code: 'ERROR', message: 'test' }); return; }
      const one = fake.indexes?.info?.[info[1]!];
      if (one === undefined) { json(res, 404, { code: 404, message: 'not found', details: {} }); return; }
      json(res, 200, one);
      return;
    }
    if (info) {
      const code = info[1]!;
      const list = await sim.instruments();
      if (!list.ok) { json(res, 500, {}); return; }
      // 模擬指數不是股票：STK 查不到（指數照 indexes 的設定回）。
      const inst = list.value.instruments.find((i) => i.symbol === code && i.kind !== 'index');
      if (!inst) { json(res, 404, { code: 404, message: 'not found', details: {} }); return; }
      const d = list.value.days.find((x) => x.instrument === inst.instrument);
      const body: Record<string, unknown> = {
        code, exchange: exchangeFor(indexOf.get(code) ?? 1), region: 'TW', security_type: 'STK', dataset: 'TW/STK', name: inst.name, category: '24', unit: LOT,
        reference: price(d?.referencePrice) ?? null, limit_up: price(d?.limitUp) ?? null, limit_down: price(d?.limitDown) ?? null,
        update_date: (d?.tradingDay ?? options.day).replaceAll('-', '/'), day_trade: 'Yes', margin_shortable: false, sbl_shortable: false, below_ref_shortable: false,
      };
      json(res, 200, fake.patchInfo ? fake.patchInfo(code, body) : body);
      return;
    }
    const body = method === 'POST' ? await readBody(req) as Record<string, unknown> : {};
    // 訂閱與退訂沒有地區的欄位，照交易所認（官方文件：市場別由交易所自動判定）
    const refs = [body.contract, ...(Array.isArray(body.contracts) ? body.contracts : [])] as ({ region?: unknown } | undefined)[];
    if (refs.some((c) => c?.region === 'US') || US_EXCHANGES.has(String(body.exchange))) { answerUs(body); return; }
    switch (path) {
      case '/api/v1/health': {
        if (fake.recovering && fake.recoveringReply === 'empty503') { json(res, 503, { code: 503, message: 'test' }); return; }
        json(res, fake.unhealthy || (fake.recovering && fake.recoveringReply === 503) ? 503 : 200, { status: fake.recovering || fake.unhealthy ? 'unhealthy' : 'ok', session_recovering: fake.recovering, session_recovery_attempts: 0 });
        return;
      }
      case '/api/v1/info': json(res, 200, { version: SHIOAJI_VERSION, simulation: fake.simulation, ...(fake.harness === null ? {} : { agent_harness: fake.harness }) }); return;
      case '/api/v1/apps': json(res, 200, { apps: fake.apps }); return;
      case '/api/v1/datastore/status': json(res, 200, fake.datastore); return;
      case '/api/v1/watchlist': json(res, 200, fake.watchlists); return;
      case '/api/v1/auth/usage': {
        const usage = await sim.usage();
        if (!usage.ok) { json(res, 500, {}); return; }
        json(res, 200, { connections: 1, bytes: usage.value.bytes, limit_bytes: usage.value.limitBytes, remaining_bytes: usage.value.remainingBytes });
        return;
      }
      case '/api/v1/data/contracts': {
        if (url.searchParams.get('security_type') === 'FUT') {
          if (url.searchParams.get('region') !== 'TW') { bad(res); return; }
          const page = Number(url.searchParams.get('page') ?? '1');
          const size = Number(url.searchParams.get('page_size') ?? '500');
          const all = fake.futures?.contracts ?? [];
          json(res, 200, { contracts: all.slice((page - 1) * size, page * size), region: 'TW', security_type: 'FUT', total: all.length, page, page_size: size, max_page: Math.max(1, Math.ceil(all.length / size)) });
          return;
        }
        if (url.searchParams.get('security_type') === 'IND') {
          if (url.searchParams.get('region') !== 'TW') { bad(res); return; }
          const page = Number(url.searchParams.get('page') ?? '1');
          const size = Number(url.searchParams.get('page_size') ?? '500');
          const all = fake.indexes?.contracts ?? [];
          json(res, 200, { contracts: all.slice((page - 1) * size, page * size), region: 'TW', security_type: 'IND', total: all.length, page, page_size: size, max_page: Math.max(1, Math.ceil(all.length / size)) });
          return;
        }
        const page = Number(url.searchParams.get('page') ?? '1');
        const size = Number(url.searchParams.get('page_size') ?? '500');
        const list = await sim.instruments();
        if (!list.ok) { json(res, 500, {}); return; }
        // 真的清單只有代號與市場（名稱、參考價在 /contracts/{code}/info）；另外放一檔興櫃的，轉接器要跳過。
        const all = empty ? [] : [
          ...list.value.instruments.filter((inst) => inst.kind !== 'index').map((inst) => ({ code: inst.symbol, exchange: exchangeFor(indexOf.get(inst.symbol) ?? 1), region: 'TW', security_type: 'STK', target_code: null })),
          { code: '7777', exchange: 'OES', region: 'TW', security_type: 'STK', target_code: null },
        ];
        json(res, 200, { contracts: all.slice((page - 1) * size, page * size), region: 'TW', security_type: 'STK', total: all.length, page, page_size: size, max_page: Math.max(1, Math.ceil(all.length / size)) });
        return;
      }
      case '/api/v1/data/snapshots': {
        const refs = (body.contracts as { code: string; security_type?: string; exchange?: string; target_code?: string }[] | undefined) ?? [];
        if (refs.some((r) => r.security_type === 'FUT')) {
          if (fake.futures?.snapshotsStatus !== undefined) { json(res, fake.futures.snapshotsStatus, { code: 'test' }); return; }
          if (refs.some((r) => r.security_type !== 'FUT' || r.exchange !== 'TAIFEX' || typeof r.target_code !== 'string')) { bad(res); return; }
          json(res, 200, fake.futures?.snapshots ?? []);
          return;
        }
        if (refs.some((r) => r.security_type === 'IND')) {
          if (fake.indexes?.snapshotsStatus !== undefined) { json(res, fake.indexes.snapshotsStatus, { code: 'test' }); return; }
          const codes = new Set(refs.map((r) => r.code));
          json(res, 200, (fake.indexes?.snapshots ?? []).filter((r) => codes.has(r.code)));
          return;
        }
        const result = await sim.snapshots(refs.map((r) => `SIM:${r.code}`));
        if (!result.ok) { json(res, result.error.code === 'rateLimited' ? 429 : 500, { code: result.error.code }); return; }
        json(res, 200, (empty ? [] : result.value).map((s) => ({
            region: 'TW', datetime: timeText(s.ts), code: codeOf(s.instrument), exchange: exchangeFor(indexOf.get(codeOf(s.instrument)) ?? 1),
            open: price(s.open), high: price(s.high), low: price(s.low), close: price(s.last), tick_type: 'None',
            change_price: s.last === undefined ? 0 : (s.last - s.referencePrice) / 100, change_rate: 0, change_type: 'Unchanged', average_price: 0,
            volume: 0, total_volume: s.volume / LOT, amount: 0, total_amount: s.turnover ?? 0, yesterday_volume: 0,
            buy_price: price(s.bidPrice), buy_volume: (s.bidSize ?? 0) / LOT, sell_price: price(s.askPrice), sell_volume: (s.askSize ?? 0) / LOT, volume_ratio: 0,
          })));
        return;
      }
      case '/api/v1/data/kbars': {
        if ((body.contract as { security_type?: string } | undefined)?.security_type === 'FUT') {
          const c = body.contract as { code?: unknown; exchange?: unknown; region?: unknown };
          futuresKbarRequests.push(body);
          if (typeof c.code !== 'string' || c.exchange !== 'TAIFEX' || c.region !== 'TW' || typeof body.start !== 'string' || typeof body.end !== 'string') { bad(res); return; }
          await fake.futures?.kbarsHold;
          if (fake.futures?.kbarsStatus) { json(res, fake.futures.kbarsStatus, { code: fake.futures.kbarsStatus }); return; }
          json(res, 200, fake.futures?.kbars !== undefined ? fake.futures.kbars : { datetime: [], Open: [], High: [], Low: [], Close: [], Volume: [], Amount: [] });
          return;
        }
        if ((body.contract as { security_type?: string } | undefined)?.security_type === 'IND') {
          const c = body.contract as { code?: unknown; exchange?: unknown; region?: unknown };
          if (typeof c.code !== 'string' || !indexExchange(c.exchange) || c.region !== 'TW' || typeof body.start !== 'string' || typeof body.end !== 'string') { bad(res); return; }
          indexKbarRequests.push({ code: c.code, exchange: String(c.exchange), start: body.start, end: body.end });
          json(res, 200, fake.indexes?.kbars?.({ code: c.code, start: body.start, end: body.end }) ?? { datetime: [], Open: [], High: [], Low: [], Close: [], Volume: [], Amount: [] });
          return;
        }
        const code = String((body.contract as { code?: string } | undefined)?.code);
        const result = await sim.historyBars({ instrument: `SIM:${code}`, interval: '1m', start: String(body.start), end: String(body.end) });
        if (!result.ok) { json(res, result.error.code === 'rangeTooLong' ? 400 : 500, { code: result.error.code }); return; }
        const bars = empty ? [] : result.value;
        json(res, 200, {
          datetime: bars.map((b) => timeText(b.start + MICROS_PER_MINUTE)), Open: bars.map((b) => b.open / 100), High: bars.map((b) => b.high / 100),
          Low: bars.map((b) => b.low / 100), Close: bars.map((b) => b.close / 100), Volume: bars.map((b) => b.volume / LOT), Amount: bars.map((b) => b.turnover ?? 0),
        });
        return;
      }
      case '/api/v1/stream/subscribe':
      case '/api/v1/stream/unsubscribe': {
        const code = String(body.code);
        // Quote 只有指數收（官方套件的指數推播是 QUO/v1/IND）；其他種類只收 Tick、BidAsk
        if (body.quote_type !== 'Tick' && body.quote_type !== 'BidAsk' && !(body.quote_type === 'Quote' && body.security_type === 'IND')) { json(res, 422, { code: 422, message: 'quote_type', details: {} }); return; }
        if (body.security_type === 'FUT') {
          if (body.exchange !== 'TAIFEX' || body.intraday_odd !== false) { bad(res); return; }
          const entry = `${code}|${body.quote_type === 'BidAsk' ? 'bidask' : 'tick'}${typeof body.target_code === 'string' ? `@${body.target_code}` : ''}`;
          const success = !path.endsWith('/subscribe') || fake.futures?.subscribeSuccess !== false;
          if (path.endsWith('/subscribe')) { if (success) futuresSubscribed.add(entry); } else futuresSubscribed.delete(entry);
          json(res, 200, { success, message: 'ok', subscription: body });
          return;
        }
        if (body.security_type === 'IND') {
          if (!indexExchange(body.exchange) || body.intraday_odd !== false) { bad(res); return; }
          const entry = `${code}|${body.quote_type === 'BidAsk' ? 'bidask' : body.quote_type === 'Quote' ? 'quote' : 'tick'}`;
          const success = !path.endsWith('/subscribe') || fake.indexes?.subscribeSuccess !== false;
          if (path.endsWith('/subscribe')) { if (success) indexSubscribed.add(entry); } else indexSubscribed.delete(entry);
          json(res, 200, { success, message: 'ok', subscription: body });
          return;
        }
        const key = `${code}|${body.quote_type === 'BidAsk' ? 'bidask' : 'tick'}`;
        if (!indexOf.has(code)) { json(res, 404, { code: 'CONTRACT_NOT_FOUND' }); return; }
        if (path.endsWith('/subscribe')) {
          if (!subscribed.has(key) && subscribed.size >= fake.quota) { json(res, 400, { code: 'SUBSCRIPTION_LIMIT' }); return; }
          subscribed.add(key);
          await sim.subscribe(`SIM:${code}`, key.endsWith('tick') ? 'trade' : 'book');
        } else {
          subscribed.delete(key);
          if (![...subscribed].some((k) => k.startsWith(`${code}|`))) await sim.unsubscribe(`SIM:${code}`, key.endsWith('tick') ? 'trade' : 'book');
        }
        json(res, 200, { success: true, message: 'ok', subscription: body });
        return;
      }
      case '/openapi.json': {
        const doc = openApiFromExpected() as { paths: Record<string, Record<string, unknown>> };
        if (fake.watchlistSchema !== undefined) doc.paths['/api/v1/watchlist'] = { get: { responses: { '200': { content: { 'application/json': { schema: fake.watchlistSchema } } } } } };
        json(res, 200, doc);
        return;
      }
      case '/api/v1/stream/data': {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write(': connected\n\n');
        streams.add(res);
        req.on('close', () => streams.delete(res));
        return;
      }
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port, auth, sim, clock, requests, violations, subscribed, futuresSubscribed, futuresKbarRequests, indexSubscribed, indexKbarRequests,
    get futures() { return fake.futures; },
    set futures(value) { fake.futures = value; },
    get indexes() { return fake.indexes; },
    set indexes(value) { fake.indexes = value; },
    get us() { return fake.us; },
    set us(value) { fake.us = value; },
    get simulation() { return fake.simulation; },
    set simulation(value: boolean) { fake.simulation = value; },
    get harness() { return fake.harness; },
    set harness(value) { fake.harness = value; },
    get quota() { return fake.quota; },
    set quota(value: number) { fake.quota = value; },
    get recovering() { return fake.recovering; },
    set recovering(value: boolean) { fake.recovering = value; },
    get unhealthy() { return fake.unhealthy; },
    set unhealthy(value: boolean) { fake.unhealthy = value; },
    get recoveringReply() { return fake.recoveringReply; },
    set recoveringReply(value) { fake.recoveringReply = value; },
    get patchInfo() { return fake.patchInfo; },
    set patchInfo(value) { fake.patchInfo = value; },
    get apps() { return fake.apps; },
    set apps(value: unknown[]) { fake.apps = value; },
    get datastore() { return fake.datastore; },
    set datastore(value: unknown) { fake.datastore = value; },
    get watchlists() { return fake.watchlists; },
    set watchlists(value: unknown) { fake.watchlists = value; },
    get watchlistSchema() { return fake.watchlistSchema; },
    set watchlistSchema(value: unknown) { fake.watchlistSchema = value; },
    failNext(path, status, code) { fails.set(path, { status, code }); },
    emptyNext(path) { empties.add(path); },
    advance(now) { clock.set(now); sim.pump(); },
    send,
    dropStreams() { for (const res of streams) res.destroy(); streams.clear(); },
    heartbeat() { for (const res of streams) res.write(': ping\n\n'); },
    restart() { for (const res of streams) res.destroy(); streams.clear(); subscribed.clear(); indexSubscribed.clear(); futuresSubscribed.clear(); },
    async close() {
      for (const res of streams) res.destroy();
      streams.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** 照轉接器以為的格式（adapters/sinopac 的 EXPECTED）寫一份 OpenAPI 文件：真的程式的文件拿到之前，握手的比對用它驗「一樣時沒有差異」。 */
export function openApiFromExpected(): unknown {
  type Shape = string | readonly unknown[] | Record<string, unknown>;
  const toSchema = (shape: Shape): unknown => {
    if (typeof shape === 'string') return { type: shape };
    if (Array.isArray(shape)) return { type: 'array', items: toSchema(shape[0] as Shape) };
    return { type: 'object', properties: Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, toSchema(v as Shape)])) };
  };
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [method, path] of ALLOWED) {
    const e = EXPECTED[`${method} ${path}`];
    const op: Record<string, unknown> = {};
    if (e?.request) op.requestBody = { content: { 'application/json': { schema: toSchema(e.request as Shape) } } };
    if (e?.response) op.responses = { '200': { content: { 'application/json': { schema: toSchema(e.response as Shape) } } } };
    (paths[path] ??= {})[method.toLowerCase()] = op;
  }
  return { openapi: '3.1.0', paths };
}
