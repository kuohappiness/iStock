// Funnel（把服務公開到網際網路）的第二道檢查（docs/tasks/skeleton.md 4a 第 2 點；D-004 第 7 點）。
// 第一道是 Tailscale 的存取規則（安裝說明）；這裡在伺服器裡再看一次 `tailscale serve status --json`：
// - 💡 啟動時與每 30 秒查一次。看根層與每一個前景的 serve（Foreground）：
//   - 任何 AllowFunnel 是 true：Funnel。
//   - TCP 的埠不是單純的 HTTPS（有 TCPForward、TerminateTLS 或 HTTP）：TCP 轉送（不帶任何標頭，第一道檢查看不到）。
//   - Web 的每個處理（Handlers）都要轉到伺服器的埠（http://127.0.0.1:<埠> 或 localhost）；轉到別的地方、或是 Text、Path：
//     這台電腦經 `tailscale serve` 開了別的服務。cookie 不分埠，同一個主機名稱的其他 HTTPS 服務收得到、也能設裝置鑰匙的 cookie
//     （〈平台事實〉），所以伺服器那台電腦除了 iStock 不准用 `tailscale serve` 開別的服務（4b 第 1 點的決定）。
//   - Services（Tailscale Services）用的是另一個主機名稱，cookie 不共用，不看。
//   - 認不得的欄位：看不懂。整份是空的（{}）：沒有轉送，裝置連不進來，也沒有對外開放，照常。
// - 查到 Funnel、TCP 轉送、別的服務、看不懂、逾時：馬上擋（配對與所有資料 503，關掉 WebSocket、中止正在送的回應）。
//   指令失敗（結束代碼不是 0）：連續超過 💡 2 次才擋。還沒查完第一次：擋。
// - 找不到 tailscale 指令：只開模擬行情時照常（狀態寫「沒有 Tailscale」）；有真的來源開著時擋。
// - Windows 服務：系統匣的 Tailscale 開著時服務帳號查不到，改讀 SYSTEM 的排程每分鐘寫的結果（platform/windows、installer/dev-service.ps1）。
// - Linux 部署（docs/tasks/linux-host.md 3.1）：讀另一個容器寫的狀態檔，檔不見算查詢失敗；只准轉到 iStock 自己的兩個 Unix socket。
// - 指令的輸出有私人網路的網址（鍵就是「主機:埠」），一律不寫進 log、不交給任何人；只回報分類的結果。
import { realTimers } from '../core/scheduler.ts';
import type { Timers } from '../core/scheduler.ts';

/** 多久查一次（💡）。 */
export const FUNNEL_INTERVAL_MS = 30_000;

export type ServeQuery =
  | { kind: 'ok'; stdout: string }
  | { kind: 'missing' }
  | { kind: 'timeout' }
  | { kind: 'failed'; detail?: string | undefined };

export type FunnelReason = 'funnel' | 'tcp' | 'other-service' | 'unreadable' | 'timeout' | 'failed' | 'checking' | 'no-tailscale';

export interface FunnelState {
  /** 能不能服務（配對與資料）。 */
  serving: boolean;
  /** 照常時：有 HTTPS 轉送（serve）、沒有轉送（none）、沒裝 Tailscale（no-tailscale）。 */
  mode?: 'serve' | 'none' | 'no-tailscale';
  /** 擋下時的原因。 */
  reason?: FunnelReason;
  /** 最後一次查詢的時間（系統時鐘，epoch 微秒）。 */
  checkedAt?: number;
  /** 查詢失敗時 tailscale 錯誤輸出的最後一行（遮過，見 platform/shared.ts 的 maskServeError）。 */
  detail?: string;
}

export type ServeVerdict = { ok: true; mode: 'serve' | 'none' } | { ok: false; reason: 'funnel' | 'tcp' | 'other-service' | 'unreadable' };

const TOP_KEYS = new Set(['TCP', 'Web', 'Services', 'AllowFunnel', 'Foreground']);
const TCP_KEYS = new Set(['HTTPS', 'HTTP', 'TCPForward', 'TerminateTLS', 'ProxyProtocol']);
const WEB_KEYS = new Set(['Handlers']);
const HANDLER_KEYS = new Set(['Path', 'Proxy', 'Text', 'Redirect']);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 判斷一份 `tailscale serve status --json`。allowed 是伺服器聽的埠；Linux 部署時是准轉的那幾個 Unix socket（unix:<路徑>，一字不差），
 * 而且連 Services 也不准：那台 Tailscale 是 iStock 專用的，多出來的都是別人加的。
 */
export function judgeServeStatus(stdout: string, allowed: number | readonly string[]): ServeVerdict {
  let root: unknown;
  try { root = JSON.parse(stdout); } catch { return { ok: false, reason: 'unreadable' }; }
  if (!isObject(root)) return { ok: false, reason: 'unreadable' };
  const byPort = typeof allowed === 'number';
  const targets = new Set(byPort ? [`http://127.0.0.1:${allowed}`, `http://localhost:${allowed}`, `127.0.0.1:${allowed}`, `localhost:${allowed}`] : allowed);
  let forwards = 0;
  const configs: Record<string, unknown>[] = [root];
  if (root.Foreground !== undefined) {
    if (!isObject(root.Foreground)) return { ok: false, reason: 'unreadable' };
    for (const config of Object.values(root.Foreground)) {
      if (!isObject(config)) return { ok: false, reason: 'unreadable' };
      configs.push(config);
    }
  }
  // 先找最嚴重的：Funnel、TCP 轉送，再看別的服務與看不懂的欄位。
  let other = false;
  let unreadable = false;
  for (const config of configs) {
    for (const key of Object.keys(config)) if (!TOP_KEYS.has(key)) unreadable = true;
    if (config !== root && config.Foreground !== undefined) unreadable = true;
    if (!byPort && config.Services !== undefined && !(isObject(config.Services) && Object.keys(config.Services).length === 0)) other = true;
    if (config.AllowFunnel !== undefined) {
      if (!isObject(config.AllowFunnel)) return { ok: false, reason: 'funnel' };
      if (Object.values(config.AllowFunnel).some((v) => v !== false)) return { ok: false, reason: 'funnel' };
    }
    if (config.TCP !== undefined) {
      if (!isObject(config.TCP)) return { ok: false, reason: 'unreadable' };
      for (const handler of Object.values(config.TCP)) {
        if (!isObject(handler)) return { ok: false, reason: 'unreadable' };
        for (const key of Object.keys(handler)) if (!TCP_KEYS.has(key)) unreadable = true;
        if ((typeof handler.TCPForward === 'string' && handler.TCPForward !== '') || handler.TerminateTLS) return { ok: false, reason: 'tcp' };
        if (handler.HTTPS !== true || handler.HTTP === true) other = true;
      }
    }
    if (config.Web !== undefined) {
      if (!isObject(config.Web)) return { ok: false, reason: 'unreadable' };
      for (const web of Object.values(config.Web)) {
        if (!isObject(web) || !isObject(web.Handlers)) return { ok: false, reason: 'unreadable' };
        for (const key of Object.keys(web)) if (!WEB_KEYS.has(key)) unreadable = true;
        for (const handler of Object.values(web.Handlers)) {
          if (!isObject(handler)) return { ok: false, reason: 'unreadable' };
          for (const key of Object.keys(handler)) if (!HANDLER_KEYS.has(key)) unreadable = true;
          if (typeof handler.Proxy === 'string' && targets.has(byPort ? handler.Proxy.replace(/\/$/, '') : handler.Proxy) && handler.Text === undefined && handler.Path === undefined && handler.Redirect === undefined) forwards++;
          else other = true;
        }
      }
    }
  }
  if (unreadable) return { ok: false, reason: 'unreadable' };
  if (other) return { ok: false, reason: 'other-service' };
  return { ok: true, mode: forwards > 0 ? 'serve' : 'none' };
}

export interface FunnelGuardOptions {
  /** 跑一次 `tailscale serve status --json`（平台的實作；測試用假的）。 */
  query(): Promise<ServeQuery>;
  /** 伺服器聽的埠（系統挑的埠要等聽好才知道，所以每次查的時候讀）；Linux 部署時是准轉的 Unix socket。 */
  port: () => number | readonly string[];
  /** 有真的來源開著（不是只開模擬行情）。 */
  realSource: () => boolean;
  systemNow: () => number;
  timers?: Timers;
  /** 💡 多久查一次（毫秒），預設 30,000。 */
  intervalMs?: number;
  /** 💡 指令失敗連續超過幾次才擋，預設 2。 */
  maxFailures?: number;
  /** 能不能服務變了（變成不能時，呼叫的人關掉 WebSocket、中止回應）。 */
  onChange?: (state: FunnelState) => void;
}

export interface FunnelGuard {
  readonly state: FunnelState;
  /** 查一次（啟動時與每個間隔；測試直接呼叫）。 */
  check(): Promise<FunnelState>;
  start(): Promise<void>;
  stop(): void;
}

export function createFunnelGuard(options: FunnelGuardOptions): FunnelGuard {
  const maxFailures = options.maxFailures ?? 2;
  const intervalMs = options.intervalMs ?? FUNNEL_INTERVAL_MS;
  const timers = options.timers ?? realTimers;
  let state: FunnelState = { serving: false, reason: 'checking' };
  let failures = 0;
  let timer: unknown;
  let stopped = false;
  let running: Promise<FunnelState> | undefined;

  const set = (next: FunnelState) => {
    const changed = next.serving !== state.serving || next.reason !== state.reason || next.mode !== state.mode;
    state = next;
    if (changed) options.onChange?.(state);
  };

  const once = async (): Promise<FunnelState> => {
    let result: ServeQuery;
    try { result = await options.query(); } catch { result = { kind: 'failed' }; }
    const checkedAt = options.systemNow();
    if (result.kind === 'failed') {
      failures++;
      // 沒超過次數：維持原本的判斷（第一次就失敗時仍是「還沒查完」，照樣擋）。
      if (failures > maxFailures) set({ serving: false, reason: 'failed', checkedAt, ...(result.detail ? { detail: result.detail } : {}) });
      else set({ ...state, checkedAt });
      return state;
    }
    failures = 0;
    if (result.kind === 'missing') {
      set(options.realSource() ? { serving: false, reason: 'no-tailscale', checkedAt } : { serving: true, mode: 'no-tailscale', checkedAt });
    } else if (result.kind === 'timeout') {
      set({ serving: false, reason: 'timeout', checkedAt });
    } else {
      const verdict = judgeServeStatus(result.stdout, options.port());
      set(verdict.ok ? { serving: true, mode: verdict.mode, checkedAt } : { serving: false, reason: verdict.reason, checkedAt });
    }
    return state;
  };

  const check = () => {
    running ??= once().finally(() => { running = undefined; });
    return running;
  };

  const schedule = () => {
    if (stopped) return;
    timer = timers.setTimeout(() => { void check().finally(schedule); }, intervalMs);
  };

  return {
    get state() { return state; },
    check,
    async start() {
      await check();
      schedule();
    },
    stop() {
      stopped = true;
      if (timer !== undefined) timers.clearTimeout(timer);
    },
  };
}
