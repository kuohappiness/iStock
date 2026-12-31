// 伺服器（docs/tasks/skeleton.md 第 3、4 段）：把儲存、核心、對裝置的 HTTP 與 WebSocket、Funnel 的檢查、管理通道、保管處接在一起。
// 進入點（main.ts）只讀參數、交給這裡；訊號、時鐘、關機的等待都能注入（backlog 技術債：測試不靠真的時間）。
//
// 啟動的順序：log → 接好結束的訊號 → 開儲存 → 保管處 → 休市日、配對過的裝置、私人網路的網址 → 管理通道（名稱被佔住就不啟動）
// → 第一次 Funnel 的檢查 → 核心 → 對裝置的 HTTP（只聽 127.0.0.1；Linux 部署時是 Unix socket）。
// 啟動到一半收到結束的訊號：做完正在做的那一步就照正常關機（不是啟動失敗）。儲存的背景執行緒當掉：結束（代碼 1），讓服務管理員重開。
// 關機：先關對裝置的連線與管理通道，再停核心（排著的 K 棒寫完）、關 log。
import module from 'node:module';
import { createCore } from './core/core.ts';
import type { Core, CoreOptions } from './core/core.ts';
import { continuousRolls, parseRolls, ROLLS_META } from './core/rolls.ts';
import { createLogger } from './core/log.ts';
import type { Logger } from './core/log.ts';
import { realTimers } from './core/scheduler.ts';
import type { Timers } from './core/scheduler.ts';
import { holidayTableCheck, type TradingCalendar } from './core/calendar.ts';
import { AdminChannelBusyError, AdminError, createAdminChannel } from './admin/channel.ts';
import type { AdminChannel, AdminCommand } from './admin/channel.ts';
import { portEntrance, socketEntrance } from './admin/doctor-report.ts';
import type { DoctorCheck } from './admin/doctor-report.ts';
import { createKeepAwake } from './core/keep-awake.ts';
import type { MarketDayStatus } from './core/market-day.ts';
import type { KeepAwake } from './core/keep-awake.ts';
import { createBarTimes } from './net/bar-times.ts';
import { createDeviceRegistry } from './net/devices.ts';
import type { DeviceRegistry } from './net/devices.ts';
import { createFunnelGuard } from './net/funnel.ts';
import type { FunnelGuard, FunnelReason } from './net/funnel.ts';
import type { HoldingsService } from './accounting/holdings.ts';
import type { AnalysisService } from './analysis/service.ts';
import { createDeviceServer } from './net/http.ts';
import type { DeviceServer } from './net/http.ts';
import { createPushService } from './net/push.ts';
import type { PushService, PushTransport } from './net/push.ts';
import type { DeliveryDevice } from './core/alerts.ts';
import type { SessionLimits } from './net/session.ts';
import type { DeviceSocket, KeyGateState, Platform } from './platform/index.ts';
import { SERVE_ERROR_FILE, SERVE_STATUS_FILE } from './platform/shared.ts';
import { openStorage } from './storage/storage.ts';
import type { Storage, StorageOptions } from './storage/storage.ts';
import { createMemoryVault, isVaultName, isVaultValue } from './vault/vault.ts';
import type { Vault } from './vault/vault.ts';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir, hostname, networkInterfaces, userInfo } from 'node:os';
import { connect } from 'node:net';
import { scanText } from '../../../tools/leak-scan.mjs';
import { join } from 'node:path';
import { isTradingDayText, kindRules, localParts, marketOf, microsToLocalText, parseInstrumentId, parsePerfReport, summarizePerf } from '@istock/model';
import { isSessionClock } from '@istock/adapter-sim';
import { newVapidPrivate, VAPID_VAULT_NAME, vapidKeysFromPrivate, webPushTransport } from './net/webpush.ts';
import { memorySettingsText } from './memory-settings.ts';
import type { VapidKeys } from './net/webpush.ts';
import type { Adapter, DailyHistory, InstrumentId, MarketClock, MarketData, Micros, Venue } from '@istock/sdk';

/** 私人網路的網址（主機名稱，或「主機:埠」）。 */
const HOST = /^(?=.{1,253}(?::\d{1,5})?$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::\d{1,5})?$/;
/** 查一次 `tailscale serve status --json` 最多等多久（💡）。 */
export const DEFAULT_FUNNEL_TIMEOUT_MS = 5000;
export const PRIVATE_HOST_SETTING = 'private_host';
/** 「10 秒後送一則測試通知」（5c 第 4 點）：💡 10 秒，內容是固定的一句話，不帶任何行情。 */
export const PUSH_TEST_DELAY_MS = 10_000;
export const TEST_NOTIFICATION = { title: 'iStock', body: '這是一則測試通知。' } as const;

/** Funnel 的檢查擋下的原因（istock-admin status 印的）。 */
const BLOCKED: Record<FunnelReason, string> = {
  funnel: '有 Funnel（服務公開到網際網路）：用 tailscale funnel 關掉',
  tcp: 'tailscale serve 用的是 TCP 轉送：改成 HTTPS 轉送',
  'other-service': '這台電腦用 tailscale serve 開了別的服務（cookie 不分埠）：拿掉別的轉送',
  unreadable: 'tailscale serve status 的結果看不懂（Tailscale 的版本變了？）',
  timeout: '查 tailscale serve status 逾時',
  failed: '查 tailscale serve status 連續失敗',
  checking: '還沒查完第一次',
  'no-tailscale': '有真的來源開著，但這台電腦找不到 Tailscale',
};

/** 另外加的管理指令裡，沒有保管處就做不了的。 */
const NEEDS_VAULT = new Set(['source-restart', 'check-secrets', 'check-secrets-tokens', 'accounting-probe', 'accounting-confirm', 'accounting-backfill', 'accounting-import', 'accounting-delete', 'finlab-login-start', 'kbars-publish', 'kbars-restore']);

/** 券商的金鑰現在能不能存進來（Linux 部署的 platform.keyGate；沒有這個的照存）。不能存時回原因。 */
export function keyRefusal(state: KeyGateState | undefined, name: string): string | undefined {
  if (!state || state.kind === 'open' || !/^sinopac/i.test(name)) return undefined;
  if (state.kind === 'closed' && state.unlocked) return '上次看到下單鎖沒開，已經關上：到券商網站作廢放在這台主機的金鑰，原因查清楚之前不要再存、不要再准許';
  if (state.kind === 'closed') return '這台主機還沒准許存券商的金鑰：先在主機的終端機跑 ./istock keys allow';
  return /^sinopac\./.test(name) ? undefined : '下單鎖還沒驗過，先只存看盤的金鑰（sinopac. 開頭的兩個）：check-source 全部通過之後再存這個';
}

/** 保管處的錯誤的代碼（固定的幾個字，不含值與路徑）。 */
function vaultCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && /^VAULT_[A-Z_]+$/.test(code) ? code : undefined;
}

/** 本機的名字：資料夾、家目錄、電腦名稱、使用者名稱（錯誤訊息裡的路徑長什麼樣子都照字面換掉）。 */
export function localIdentities(dataDir: string): string[] {
  const names = [dataDir, homedir(), hostname()];
  try { names.push(userInfo().username); } catch { /* 有的系統查不到使用者名稱：靠路徑的規則 */ }
  return names;
}

export interface SignalSource {
  once(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
}

/** 建轉接器時伺服器給的（第 8 段：真的來源的金鑰從保管處拿；保管處在核心啟動之前載入）。 */
export interface AdapterHost {
  secret(name: string): string | undefined;
  log: Logger;
}

export type DailyHistoryOf = (instrument: InstrumentId) => Promise<DailyHistory | undefined>;

/** 另外加的管理指令（第 8 段：永豐的來源的檢查與量測）拿得到的。 */
export interface CommandHost {
  core: Core;
  vault(): Vault;
  log: Logger;
  /** 連著的裝置有幾個。 */
  connections(): number;
  /** 儲存（歷史資料的來源寫日 K 與事件）。 */
  storage: Storage;
  dataDir: string;
  /** 庫存的服務（accounting/holdings.ts）：配對過的裝置連上時送、變了就推。 */
  holdings(service: HoldingsService): void;
  /** 交易分析的服務（analysis/service.ts）：和庫存一樣，另外回答裝置的查詢、存設定。 */
  analysis(service: AnalysisService): void;
  /** 一檔的日 K 的歷史來源補到哪裡、為什麼還沒有（sources/tiingo.ts）：和價格調整一起給裝置。 */
  dailyHistory(ask: DailyHistoryOf): void;
  /** 伺服器關機時、核心停下之前要做的（例如結束背景的子程序）。 */
  onStop(fn: () => Promise<void> | void): void;
  /** 伺服器關機時、核心停下（來源停了、資料庫關了）之後、log 關掉之前要做的（例如向來源登出）。 */
  onStopped(fn: () => Promise<void> | void): void;
}

export interface ServerOptions {
  dataDir: string;
  platform: Platform;
  clock: MarketClock;
  createAdapter(emit: (data: MarketData) => void, host: AdapterHost): Adapter;
  /** 另外加的管理指令（名稱不能和內建的重複）。 */
  commands?(host: CommandHost): Record<string, AdminCommand>;
  /** 主要市場，和另外還要一起跑的市場（core.ts 的 CoreOptions）。 */
  venue: Venue;
  otherVenues?: readonly Venue[];
  calendar: TradingCalendar;
  quota: number;
  /** 對裝置的埠；0 由系統挑（測試）。 */
  port: number;
  /**
   * Linux 部署（docs/tasks/linux-host.md 3.1、3.2）：對裝置開在這個 Unix socket 上、不聽 TCP 埠（port 不用）。主機前面沒有人，
   * 所以打不開保管處時伺服器照樣啟動、只不啟動來源，原因寫在 istock-admin status 與 App。
   */
  deviceSocket?: DeviceSocket | undefined;
  /** Linux 部署：主機的作業系統哪一天停止安全更新，快到或過了才有；連上時告訴裝置。 */
  hostSupportEnds?: (() => string | undefined) | undefined;
  /** 本機的名字，交給 log 照字面換掉。沒給就用 localIdentities(dataDir)（資料夾、家目錄、電腦名稱、使用者名稱）。 */
  identities?: readonly string[];
  /** 'memory' 只准在只開模擬行情時用（測試與開發）。 */
  vault: 'platform' | 'memory';
  signals: SignalSource;
  /** 假的 tailscale 指令（測試；可以是「程式＋前面的參數」）。 */
  tailscaleCommand?: string | readonly string[] | undefined;
  /** Windows：系統排程寫 Tailscale 轉送狀態的資料夾（--serve-status-dir）。沒給時照舊讀伺服器的資料夾（還沒跑 dev-service.ps1 -Update 的安裝）。 */
  serveStatusDir?: string | undefined;
  echo?: ((line: string) => void) | undefined;
  systemNow?: () => Micros;
  timers?: Timers;
  storage?: Partial<Omit<StorageOptions, 'dir' | 'log'>>;
  funnelIntervalMs?: number;
  /** 查一次 `tailscale serve status --json` 最多等多久（💡 5 秒；測試設短）。 */
  funnelTimeoutMs?: number;
  sessionLimits?: Partial<SessionLimits>;
  /** 推播送出的那一段（測試用的假推播服務；沒有就用 webpush.ts）。 */
  pushTransport?: PushTransport;
  webRoot?: string | undefined;
  /** 跑幾毫秒之後自己正常關機（CI 與量測）。 */
  runForMs?: number | undefined;
  /** 核心是不是自己跑 tick（測試不開，手動呼叫）。 */
  autoTick?: boolean;
  /**
   * 使用者自己的帳號（Windows 的 SID）：伺服器用服務帳號跑時，這些帳號讀得到管理通道的通行碼、連得上管理通道（6b）。
   * 沒給時只有伺服器自己的帳號（與 SYSTEM、Administrators）。
   */
  operators?: readonly string[];
  /** 盤中要求作業系統不睡眠（6b）。進入點開，測試不開。 */
  keepAwake?: boolean;
  /** 核心的其他設定（測試：保留時間、查詢的逾時）。 */
  core?: Partial<Omit<CoreOptions, 'createAdapter' | 'clock' | 'venue' | 'otherVenues' | 'calendar' | 'storage' | 'quota' | 'log' | 'systemNow' | 'timers' | 'autoTick'>>;
}

export interface RunningServer {
  readonly core: Core;
  readonly storage: Storage;
  readonly devices: DeviceRegistry;
  readonly push: PushService;
  readonly funnel: FunnelGuard;
  readonly http: DeviceServer;
  readonly admin: AdminChannel;
  readonly vault: Vault;
  readonly log: Logger;
  readonly port: number;
  readonly realSource: boolean;
  /** 關機（原因寫進 log）。重複呼叫回同一個。 */
  stop(reason: string): Promise<void>;
  /** 關機做完時 resolve，值是結束代碼。 */
  readonly done: Promise<number>;
}

export type StartOutcome = { ok: true; server: RunningServer } | { ok: false; code: number; stoppedEarly?: boolean };

export async function runServer(options: ServerOptions): Promise<StartOutcome> {
  const systemNow = options.systemNow ?? (() => Date.now() * 1000);
  const timers = options.timers ?? realTimers;
  let vault: Vault | undefined;
  /** 打不開保管處的原因（代碼）；只有 Linux 部署會帶著它繼續跑。 */
  let vaultFailure: string | undefined;
  let devices: DeviceRegistry | undefined;
  const log = createLogger({
    dir: join(options.dataDir, 'logs'), now: systemNow, identities: options.identities ?? localIdentities(options.dataDir),
    secrets: () => [...(vault?.values() ?? []), ...(devices?.secrets() ?? [])],
    ...(options.echo ? { echo: options.echo } : {}),
  });

  // 結束的訊號在開儲存之前就接好：建好之前收到的記下來，到下一個可以停的地方就照正常關機。
  let requested: string | undefined;
  let exitCode = 0;
  let shutdown = (reason: string): Promise<void> | undefined => { requested ??= reason; return undefined; };
  options.signals.once('SIGINT', () => { void shutdown('SIGINT'); });
  options.signals.once('SIGTERM', () => { void shutdown('SIGTERM'); });

  let storage: Storage;
  try {
    storage = await openStorage({ dir: options.dataDir, log, systemNow, ...options.storage });
  } catch (error) {
    log.error('server.storage-failed', error);
    await log.close();
    return { ok: false, code: 1 };
  }

  // 儲存的背景執行緒當掉：K 棒與自選股都寫不進去了，結束（代碼 1），讓服務管理員重開。啟動到一半當掉的也一樣。
  storage.onCrash((error) => {
    log.error('server.storage-crashed', error);
    exitCode = 1;
    void shutdown('storage-crashed');
  });

  const fail = async (event: string, error: unknown): Promise<StartOutcome> => {
    log.error(event, error);
    await storage.close().catch(() => undefined);
    await log.close();
    return { ok: false, code: 1 };
  };
  const earlyStop = async (): Promise<StartOutcome> => {
    log.info('server.stopping', { reason: requested });
    await storage.close().catch(() => undefined);
    log.info('server.stopped', { early: true });
    await log.close();
    return { ok: false, code: exitCode, stoppedEarly: true };
  };
  if (requested !== undefined) return earlyStop();

  /** 在跑的每個市場，第一個是主要市場。 */
  const venues: readonly Venue[] = [options.venue, ...(options.otherVenues ?? [])];
  const core = createCore({
    createAdapter: (emit) => options.createAdapter(emit, { secret: (name) => vault?.get(name), log }), clock: options.clock, venue: options.venue, otherVenues: options.otherVenues, calendar: options.calendar,
    storage, quota: options.quota, log, systemNow, timers, autoTick: options.autoTick ?? true,
    sourceBlocked: () => vaultFailure,
    ...options.core,
  });
  // 轉接器自己宣告是模擬的才算模擬行情；沒宣告的一律當成真的來源（sdk 的 Adapter.simulated；R1-S7）。
  const realSource = core.adapter.simulated !== true;

  try {
    if (options.vault === 'memory') {
      if (realSource) throw new Error('有真的來源開著時不能用只放在記憶體的保管處');
      vault = createMemoryVault();
    } else {
      vault = options.platform.createVault(options.platform.vaultFile(options.dataDir), log);
    }
    await vault.load();
  } catch (error) {
    if (!options.deviceSocket || !vault) return fail('server.vault-failed', error);
    log.error('server.vault-failed', error);
    vaultFailure = vaultCode(error) ?? 'VAULT_IO';
  }

  devices = createDeviceRegistry({ storage, systemNow, log });
  // 推播的 VAPID 金鑰（5c 第 4 點）：存在保管處，第一次啟動時產生。保管處存不了（Linux 一律拒絕）時推播關閉，其他照常。
  // 保管處打不開時也關閉、不另外產生一把：原本的那把還在檔裡，換了的話每台裝置都要重新訂閱。
  let vapid: VapidKeys | undefined;
  try {
    let raw = vault.get(VAPID_VAULT_NAME);
    if (raw === undefined && vault.kind !== 'refuse' && vaultFailure === undefined) {
      raw = newVapidPrivate();
      await vault.set(VAPID_VAULT_NAME, raw);
    }
    if (raw !== undefined) vapid = vapidKeysFromPrivate(Buffer.from(raw, 'base64url'));
  } catch (error) {
    log.error('server.vapid-failed', error);
  }
  log.info('server.push', { enabled: vapid !== undefined });
  const push = createPushService({ storage, systemNow, log, timers, transport: options.pushTransport ?? (vapid ? webPushTransport({ keys: vapid, nowSeconds: () => Math.floor(systemNow() / 1_000_000) }) : undefined) });
  /** 排著的測試通知（每台最多一則）。 */
  const pushTests = new Map<string, unknown>();
  /** 效能紀錄（5c 第 1 點）：每台裝置最新上傳的那一份，存成資料夾裡的 JSON 檔，給 istock-admin perf 印。 */
  const perfDir = join(options.dataDir, 'perf');
  const barTimes = createBarTimes();
  let privateHost: string | undefined;
  try {
    for (const day of await storage.closedDays()) options.calendar.markClosed(day.venue as Venue, day.tradingDay);
    await devices.load();
    privateHost = await storage.getSetting(PRIVATE_HOST_SETTING);
  } catch (error) {
    return fail('server.userdata-failed', error);
  }

  let http: DeviceServer | undefined;
  const funnel = createFunnelGuard({
    query: () => options.platform.queryServe({ command: options.tailscaleCommand, timeoutMs: options.funnelTimeoutMs ?? DEFAULT_FUNNEL_TIMEOUT_MS, dataDir: options.serveStatusDir ?? options.dataDir }),
    port: () => options.deviceSocket?.forwards ?? http?.port ?? options.port,
    realSource: () => realSource,
    systemNow,
    timers,
    ...(options.funnelIntervalMs === undefined ? {} : { intervalMs: options.funnelIntervalMs }),
    onChange(state) {
      log.info('server.funnel', { serving: state.serving, mode: state.mode, reason: state.reason });
      if (!state.serving) http?.cutAll();
    },
  });

  devices.onRevoke((ids) => {
    http?.cut(ids);
    push.cancelDevices(ids);
    // 排著還沒送的測試通知也取消（4b：撤銷之後不再送它新的通知）。
    for (const id of ids) {
      const handle = pushTests.get(id);
      if (handle !== undefined) { timers.clearTimeout(handle); pushTests.delete(id); }
    }
  });

  const simOnly = (fn: AdminCommand): AdminCommand => (args) => {
    if (realSource) throw new AdminError('有真的來源開著：模擬行情的控制一律拒絕');
    return fn(args);
  };

  const instrumentsText = (s: MarketDayStatus) => (s.instruments ? `${s.instruments} 檔${s.referencesMissing ? `（今天的參考價還沒拿到，再查了 ${s.referencesMissing.tries} 次${s.referencesMissing.gaveUp ? '，今天不再查' : '，會自己再查'}）` : ''}` : `還沒有${s.instrumentsFailure ? `（上次查不到：${s.instrumentsFailure.reason}${s.instrumentsFailure.code ? `／${s.instrumentsFailure.code}` : ''}${s.instrumentsFailure.message ? `／${s.instrumentsFailure.message}` : ''}，會自己再查）` : ''}`);
  const status = () => {
    const s = core.status();
    const f = funnel.state;
    return {
      mode: realSource ? '有真的來源' : '只開模擬行情',
      serving: f.serving,
      funnel: f.serving ? (f.mode === 'serve' ? '有 HTTPS 轉送、沒有 Funnel' : f.mode === 'none' ? (options.deviceSocket ? '沒有轉送（裝置連不進來）' : '沒有轉送（只有本機連得到）') : '沒有 Tailscale') : `擋下：${BLOCKED[f.reason ?? 'checking']}${f.detail ? `（${f.detail}）` : ''}`,
      privateHost: privateHost ? '已設定' : '還沒設定：用 istock-admin set-host 輸入私人網路的網址，裝置才連得進來',
      devices: devices!.list().filter((d) => d.revokedAt === undefined).length,
      connections: http?.sessions().length ?? 0,
      tradingDay: s.tradingDay ?? null,
      market: s.market,
      instruments: instrumentsText(s),
      ...(s.markets ? { otherMarkets: Object.fromEntries(Object.entries(s.markets).map(([id, m]) => [id, { tradingDay: m.tradingDay ?? null, market: m.market, instruments: instrumentsText(m) }])) } : {}),
      queries: s.scheduler?.halted ? `今天停掉了（${s.scheduler.halted.reason}），換日才恢復` : s.scheduler?.tookOver ? '今天剛從另一台換過來，不查歷史 K，換日才恢復' : '正常',
      vault: vaultFailure === undefined ? vault!.kind : `打不開（${vaultFailure}）：來源沒有啟動、推播關閉、不能存金鑰；弄好之後重新啟動`,
      ...(vaultFailure === undefined ? {} : { vaultFailure }),
      secrets: vault!.names().length,
      memory: memorySettingsText(process.execArgv, module.getCompileCacheDir()),
    };
  };

  /** 關機時、核心停下之前要做的（另外加的指令登記的）。 */
  const stopHooks: (() => Promise<void> | void)[] = [];
  let holdings: HoldingsService | undefined;
  let analysis: AnalysisService | undefined;
  let dailyHistory: DailyHistoryOf | undefined;
  /** 關機時、核心停下之後要做的。 */
  const stoppedHooks: (() => Promise<void> | void)[] = [];
  /** 這次啟動之後發過的配對碼（doctor 掃 log 用；只在記憶體）。 */
  const issuedCodes = new Set<string>();
  const commands: Record<string, AdminCommand> = {
    status,
    doctor: async () => {
      // 同一次 doctor 的各項看同一個時間點的連線狀態：一開始就記下來，查到一半剛好開好也不會一項說開了、一項說沒開。
      const listening = http?.server.address();
      // 管理通道在伺服器啟動時先開，對裝置的連線要等登入來源、載完商品清單才開（開不起來時伺服器就關機、管理通道跟著關）：
      // 還沒開就是還在啟動，連線的項目寫「還在啟動」，不算沒通過（骨架回顧改善 15）。照部署方式查（docs/tasks/linux-host.md 1b）。
      const [reach, bound] = options.deviceSocket ? socketEntrance(listening, options.deviceSocket)
        : await portEntrance(listening && typeof listening === 'object' ? listening : undefined, lanUnreachable);
      await log.flush();
      const logs = await scanLogs(join(options.dataDir, 'logs'), [...issuedCodes, ...vault!.names().map((n) => vault!.get(n)).filter((v): v is string => typeof v === 'string')]);
      const checks: DoctorCheck[] = [
        reach,
        { name: 'log 裡沒有信箱、金鑰的樣式、配對碼、保管處的值', ...logs },
        bound,
        { name: '管理通道的資料夾只有自己讀寫得到', ...options.platform.checkPrivate(join(options.dataDir, 'admin'), 'dir') },
        { name: '通行碼的檔只有自己讀寫得到', ...options.platform.checkPrivate(admin.keyFile, 'file', options.operators ?? []) },
        { name: '管理通道', ...options.platform.checkPrivate(admin.endpoint, 'socket', options.operators ?? []) },
        { name: 'Funnel 的檢查', ok: funnel.state.serving, detail: status().funnel },
        { name: 'Tailscale 排程的結果不寫在伺服器的資料夾', ...serveStatusPlace(options) },
        { name: '私人網路的網址', ok: privateHost !== undefined, detail: privateHost ? '已設定' : '還沒設定' },
        { name: '保管處', ok: vaultFailure === undefined && (vault!.kind !== 'memory' || !realSource), detail: vaultFailure === undefined ? `${vault!.kind}，${vault!.names().length} 個` : `打不開（${vaultFailure}）` },
        ...venues.map((venue, i) => ({
          name: `${i ? `${marketOf(venue).rules.title}：` : ''}休市日的表有今年（12 月起也要有明年）`,
          ...holidayTableCheck(options.calendar, venue, localParts(options.clock.now(), venue).day),
        })),
      ];
      return checks.map((c) => ({ name: c.name, ok: c.ok, detail: c.detail, ...(c.pending ? { pending: true } : {}) }));
    },
    pair: () => { const created = devices!.createPairingCode(); issuedCodes.add(created.code); return created; },
    devices: () => devices!.list().map((d) => ({ id: d.id, label: d.label, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt ?? null, revoked: d.revokedAt !== undefined })),
    revoke: async (args) => {
      if (typeof args.id !== 'string') throw new AdminError('要給裝置的 id');
      if (!(await devices!.revoke(args.id))) throw new AdminError('沒有這台裝置，或已經撤銷了');
      return { revoked: 1 };
    },
    'revoke-all': async () => ({ revoked: (await devices!.revokeAll()).length }),
    'set-host': async (args) => {
      const host = typeof args.host === 'string' ? args.host.trim().toLowerCase().replace(/\.$/, '') : '';
      if (!HOST.test(host)) throw new AdminError('網址的格式不對：只寫主機名稱（可以加 :埠），不要 https:// 與路徑');
      await storage.setSetting(PRIVATE_HOST_SETTING, host);
      privateHost = host;
      return { saved: true };
    },
    'clear-host': async () => {
      await storage.setSetting(PRIVATE_HOST_SETTING, undefined);
      privateHost = undefined;
      return { cleared: true };
    },
    'set-secret': async (args) => {
      if (!isVaultName(args.name)) throw new AdminError('名稱的格式不對（英數字、點、連字號）');
      if (!isVaultValue(args.value)) throw new AdminError('值的格式不對（1～4,096 個字、不能有換行）');
      if (vaultFailure !== undefined) throw new AdminError(`保管處打不開（${vaultFailure}），不能存`);
      const refused = keyRefusal(options.platform.keyGate?.state(), args.name);
      if (refused) throw new AdminError(refused);
      try { await vault!.set(args.name, args.value); } catch (error) {
        const code = vaultCode(error);
        throw new AdminError(code === 'VAULT_REFUSED' ? (error as Error).message : code ? `存不進保管處（${code}）` : '存不進保管處');
      }
      return { saved: true };
    },
    secrets: () => {
      // 沒打開的保管處問起來是空的，會讓人以為金鑰不見了。
      if (vaultFailure !== undefined) throw new AdminError(`保管處打不開（${vaultFailure}），看不到存了什麼`);
      return { names: vault!.names() };
    },
    // 準備好一包 K 線要多久，各段幾筆：Linux 主機的管家每 10 分鐘來問，算進每天的摘要。
    'bar-times': () => barTimes.counts(),
    // 裝置上傳的效能紀錄：每台最新的那一份的摘要（和裝置的效能紀錄頁用同一份程式算，5-13）。不帶股票代號（上傳時檢查過）。
    perf: async () => {
      const list = await readdir(perfDir).catch(() => [] as string[]);
      const out = [];
      for (const name of list.filter((n) => /^[0-9a-f]{1,64}\.json$/.test(n)).sort()) {
        let report;
        try { report = parsePerfReport(JSON.parse(await readFile(join(perfDir, name), 'utf8'))); } catch { continue; }
        if (!report) continue;
        out.push({ device: name.slice(0, -5), frameMs: report.frameMs, switches: report.switches.length, frames: report.frames, summary: summarizePerf(report) });
      }
      return out;
    },
    // 到價提醒各段的時間（第一批 B1-4-10，第 6 段實機量測用）：每則每台幾毫秒，不帶價位與成交價。
    'alert-timings': () => {
      const ms = (from: number | undefined, to: number | undefined) => (from === undefined || to === undefined ? null : Math.round((to - from) / 100) / 10);
      return core.alerts.timings().map((t) => ({
        alert: t.alertId, instrument: t.instrument,
        tradeToReceived: ms(t.tradeTs, t.recvTs), receivedToJudged: ms(t.recvTs, t.judgedAt),
        devices: t.devices.map((d) => ({
          device: d.deviceId, judgedToHanded: ms(t.judgedAt, d.handedAt), handedToResponded: ms(d.handedAt, d.respondedAt),
          respondedToPhone: ms(d.respondedAt, d.receivedAt), tradeToPhone: ms(t.tradeTs, d.receivedAt),
        })),
      }));
    },
    // 到價提醒最近幾段行情中斷（4c；只有時段與推了什麼，沒有價格）。
    'alert-outages': () => core.alerts.outages().map((o) => ({
      day: o.tradingDay, ...(o.market === undefined ? {} : { market: o.market }), index: o.index, from: o.restart ? null : microsToLocalText(o.from, options.venue), to: o.to === undefined ? null : microsToLocalText(o.to, options.venue),
      seconds: o.to === undefined ? null : Math.round((o.to - o.from) / 1_000_000), restart: o.restart, slept: o.slept, pushed: o.pushed, backfill: o.backfill ?? null,
    })),
    // 休市日的標記與取消：只認這台伺服器的市場（R1-S8）。
    'mark-closed': async (args) => {
      const { targets, day } = closedDayArgs(args);
      return changeClosedDay(targets, day, async () => {
        const markedAt = systemNow();
        await storage.markClosed(targets.map((venue) => ({ venue, tradingDay: day, markedAt })));
        for (const venue of targets) options.calendar.markClosed(venue, day);
        return { marked: true };
      });
    },
    'unmark-closed': async (args) => {
      const { targets, day } = closedDayArgs(args);
      return changeClosedDay(targets, day, async () => {
        const unmarked = await storage.unmarkClosed(targets, day);
        for (const venue of targets) options.calendar.unmarkClosed(venue, day);
        return { unmarked };
      });
    },
    'sim.hold': simOnly((args) => {
      const on = args.on !== false;
      const target = typeof args.session === 'string' ? args.session : undefined;
      let held = 0;
      for (const session of http?.sessions() ?? []) {
        if (target !== undefined && session.id !== target) continue;
        session.hold(on);
        held++;
      }
      return { sessions: held };
    }),
    'sim.sessions': simOnly(() => (http?.sessions() ?? []).map((s) => ({ id: s.id, ...s.stats() }))),
    // 行情時鐘的控制（只開模擬行情、時鐘可以控制時）：停住、恢復、往後跳到某個時間（epoch 微秒）。
    'sim.clock': simOnly((args) => {
      const clock = options.clock;
      if (!isSessionClock(clock)) throw new AdminError('這個行情時鐘不能控制');
      if (args.action === 'pause') clock.pause();
      else if (args.action === 'resume') clock.resume();
      else if (args.action === 'jump') {
        if (typeof args.ts !== 'number') throw new AdminError('要給 ts（epoch 微秒）');
        try { clock.jumpTo(args.ts); } catch { throw new AdminError('只能往後跳'); }
      } else if (args.action !== 'status') throw new AdminError('action 只能是 pause、resume、jump、status');
      return { now: clock.now(), paused: clock.paused };
    }),
    // 之後的快照查詢失敗或恢復（5-9：只有快照的那幾檔變舊）。
    'sim.snapshots': simOnly((args) => {
      if (args.result !== 'ok' && args.result !== 'rateLimited' && args.result !== 'empty') throw new AdminError('result 只能是 ok、rateLimited、empty');
      const adapter = core.adapter as { setSnapshotResult?: (r: 'ok' | 'rateLimited' | 'empty') => void };
      if (!adapter.setSnapshotResult) throw new AdminError('這個來源不能控制');
      adapter.setSnapshotResult(args.result);
      return { result: args.result };
    }),
    'sim.drop': simOnly(() => {
      const n = http?.sessions().length ?? 0;
      http?.cutAll();
      return { dropped: n };
    }),
  };
  for (const [name, fn] of Object.entries(options.commands?.({ core, vault: () => vault!, log, connections: () => http?.sessions().length ?? 0, storage, dataDir: options.dataDir, holdings: (service) => { holdings = service; }, analysis: (service) => { analysis = service; }, dailyHistory: (ask) => { dailyHistory = ask; }, onStop: (fn) => { stopHooks.push(fn); }, onStopped: (fn) => { stoppedHooks.push(fn); } }) ?? {})) {
    if (name in commands) throw new Error(`管理指令的名稱重複：${name}`);
    // 要用保管處的指令：打不開時一開始就說原因，不叫人去存一把現在存不了的金鑰，也不讓人登入到最後才失敗。
    commands[name] = NEEDS_VAULT.has(name) ? (args) => {
      if (vaultFailure !== undefined) throw new AdminError(`保管處打不開（${vaultFailure}）：先弄好、重新啟動，再跑一次`);
      return fn(args);
    } : fn;
  }

  /**
   * 休市日一次改一個（兩條管理連線同時標記、取消時，存著的和記憶體裡的才會一樣），每一個照順序：核心把要重對的起點存好、標記存好、
   * 才改記憶體。前面有一步存不進去，指令就失敗，記憶體裡的不動。
   */
  let closedDayQueue: Promise<unknown> = Promise.resolve();
  function changeClosedDay<T>(targets: readonly Venue[], day: string, change: () => Promise<T>): Promise<T> {
    const run = closedDayQueue.then(async () => {
      const done = await core.expectDayChange(targets, day);
      try { return await change(); } finally { done(); }
    });
    closedDayQueue = run.catch(() => undefined);
    return run;
  }
  /** mark-closed、unmark-closed 的參數。沒寫市場就是和主要市場同一個時區的：臺北市停止上班，台股和期貨同一天休市，美股照常；要標美股就寫市場。 */
  function closedDayArgs(args: Record<string, unknown>): { targets: readonly Venue[]; day: string } {
    const targets = args.venue === undefined ? venues.filter((v) => marketOf(v).rules.timeZone === marketOf(options.venue).rules.timeZone) : venues.filter((v) => v === args.venue);
    if (!targets.length) throw new AdminError('市場只能是這台伺服器的市場');
    if (typeof args.day !== 'string' || !isTradingDayText(args.day)) throw new AdminError('日期要寫成 YYYY-MM-DD');
    return { targets, day: args.day };
  }

  const admin = createAdminChannel({ dataDir: options.dataDir, platform: options.platform, commands, log, readers: options.operators ?? [] });
  try {
    await admin.listen();
  } catch (error) {
    if (error instanceof AdminChannelBusyError) log.error('server.admin-busy', error);
    return fail('server.admin-failed', error);
  }

  let keepAwake: KeepAwake | undefined;
  const stopAll = async () => {
    keepAwake?.stop();
    funnel.stop();
    // 等著重送的推播放棄（到價提醒的紀錄留在「待送」，重開時 5 分鐘內的補送）。
    push.close();
    await http?.close().catch((error: unknown) => log.error('server.http-close-failed', error));
    await admin.close().catch((error: unknown) => log.error('server.admin-close-failed', error));
  };

  let stopping: Promise<void> | undefined;
  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((resolve) => { resolveDone = resolve; });
  shutdown = (reason: string) => {
    stopping ??= (async () => {
      log.info('server.stopping', { reason });
      await stopAll();
      for (const hook of stopHooks) await Promise.resolve().then(hook).catch((error: unknown) => log.error('server.stop-hook-failed', error));
      // 核心停的時候丟錯也照樣往下：核心之後的 hook（向來源登出）與關 log 還要做。
      await core.stop().catch((error: unknown) => log.error('server.core-stop-failed', error));
      for (const hook of stoppedHooks) await Promise.resolve().then(hook).catch((error: unknown) => log.error('server.stop-hook-failed', error));
      log.info('server.stopped', { written: core.status().storage.written });
      await log.close();
      resolveDone(exitCode);
    })();
    return stopping;
  };
  if (requested !== undefined) {
    await shutdown(requested);
    return { ok: false, code: exitCode, stoppedEarly: true };
  }


  try {
    // 放 socket 的地方不對就不要啟動來源：登入有次數的上限，每次重開都登入一次才失敗會用完。
    await options.deviceSocket?.prepare();
    await funnel.start();
    await core.start();
  } catch (error) {
    // 啟動到一半就在關機（收到結束的訊號、儲存當掉）：失敗是關機造成的，等關機做完就好。
    if (stopping) {
      await stopping;
      return { ok: false, code: exitCode, stoppedEarly: true };
    }
    log.error('server.start-failed', error);
    exitCode = 1;
    await shutdown('start-failed');
    return { ok: false, code: 1 };
  }
  if (stopping) {
    await stopping;
    return { ok: false, code: exitCode, stoppedEarly: true };
  }

  const deviceServer = createDeviceServer({
    port: options.port, socket: options.deviceSocket, core, storage, devices, push, funnel, log, timers, now: () => systemNow() / 1000,
    privateHost: () => privateHost,
    marketNow: () => options.clock.now(),
    webRoot: options.webRoot,
    hostSupportEnds: options.hostSupportEnds,
    holdings: () => holdings,
    analysis: () => analysis,
    dailyHistory: async (id) => dailyHistory?.(id),
    rolls: async (id) => {
      // 看代碼的市場，不看商品清單：剛開機、清單還沒有期貨時 K 棒照樣給，裝置要知道這裡有換月
      const { venue } = parseInstrumentId(id);
      const rule = kindRules(venue, 'future')?.settlement;
      if (!rule) return undefined;
      const stored = parseRolls(await storage.getMarketMeta(ROLLS_META));
      return continuousRolls(stored[id] ?? {}, rule, options.calendar.days(venue), (year) => options.calendar.coversYear(venue, year), options.clock.now());
    },
    pushInfo: {
      publicKey: () => vapid?.publicKey.toString('base64url'),
      // 💡 10 秒後送一則固定的測試通知（不帶任何行情）；同一台排著的那一則還沒送就不再排。
      test(deviceId) {
        if (!vapid || pushTests.has(deviceId)) return false;
        pushTests.set(deviceId, timers.setTimeout(() => {
          pushTests.delete(deviceId);
          push.enqueue([{ deviceId, payload: Buffer.from(JSON.stringify(TEST_NOTIFICATION)) }]);
        }, PUSH_TEST_DELAY_MS));
        return true;
      },
    },
    barTimes,
    perf: {
      async save(deviceId, body) {
        const report = parsePerfReport(body);
        if (!report || !/^[0-9a-f]{1,64}$/.test(deviceId)) return false;
        await mkdir(perfDir, { recursive: true });
        await writeFile(join(perfDir, `${deviceId}.json`), JSON.stringify(report));
        log.info('server.perf-saved', { switches: report.switches.length });
        return true;
      },
    },
    ...(options.sessionLimits ? { sessionLimits: options.sessionLimits } : {}),
  });
  try {
    await deviceServer.listen();
  } catch (error) {
    log.error('server.listen-failed', error);
    exitCode = 1;
    // 開了一半才失敗的（改不了 socket 的權限）也要關：關機時 http 還沒指定，還在聽的話程序不會結束。
    await deviceServer.close();
    await shutdown('listen-failed');
    return { ok: false, code: 1 };
  }
  // 開的途中收到結束的訊號：那時 http 還沒指定，關機沒關到它。
  if (stopping) {
    await deviceServer.close();
    await stopping;
    return { ok: false, code: exitCode, stoppedEarly: true };
  }
  http = deviceServer;
  // 自選股改了（任何一台的指令、或伺服器自己）：推給所有連著的裝置（3b）。
  core.watchlist.onChange((change) => {
    for (const session of deviceServer.sessions()) session.sendControl({ type: 'watchlist.change', change });
  });
  // 跟著人走的設定改了（任何一台）：推給所有連著的裝置，改的那一台也收到（照版本判斷是不是比手上的新；docs/tasks/ma-lines.md 3.8）。
  core.userSettings.onChange((change) => {
    for (const session of deviceServer.sessions()) session.sendControl({ type: 'setting.change', change });
  });
  // 畫的線改了（任何一台）：推給所有連著的裝置，改的那一台也收到（照每條線的版本判斷新舊；docs/tasks/drawing.md 第 2 段）。
  core.drawings.onChange((change) => {
    for (const session of deviceServer.sessions()) session.sendControl({ type: 'drawing.change', change });
  });
  // 庫存變了、「更新」的狀態變了：整份送給每一台。
  holdings?.onChange((state) => {
    for (const session of deviceServer.sessions()) session.sendControl({ type: 'holdings', state });
  });
  // 交易分析換了新的一份、正在重算、設定改了：狀態送給每一台，內容等它來問。
  analysis?.onChange((state) => {
    for (const session of deviceServer.sessions()) session.sendControl({ type: 'analysis', state });
  });
  // 到價提醒（第一批 4a）：設定改了、多了紀錄，推給所有連著的裝置；觸發的推播送給每一台訂了推播的裝置，任何一台送到就是已送。
  core.alerts.onChange((change) => {
    for (const session of deviceServer.sessions()) session.sendControl({ type: 'alert.change', change });
  });
  core.alerts.onEvent((event) => {
    for (const session of deviceServer.sessions()) session.sendControl({ type: 'alert.event', event });
  });
  core.alerts.onMode((snapshotMode) => {
    for (const session of deviceServer.sessions()) session.sendControl({ type: 'alert.mode', snapshotMode });
  });
  try {
    // 每台各自送、提醒排在一般通知前面（狀態通知不算提醒）；送不出去的重送到 retryUntil（4b 第 3 點，push.ts）。
    // 每一台有結果就告訴提醒那邊（任何一台送到就記成已送，不等最慢的那一台）。
    // 行情中斷的通知只送給某幾台、帶 key 讓接回時取消得掉（4c 第 1 點）。
    await core.alerts.start(async (payload, retryUntil, onDevice, target) => {
      let ids: string[];
      try {
        ids = [...new Set((await storage.pushSubscriptions()).map((s) => s.deviceId))];
      } catch (error) {
        log.error('server.push-subscriptions-failed', error);
        return { sent: false, devices: [] };
      }
      if (target?.only) { const only = new Set(target.only); ids = ids.filter((id) => only.has(id)); }
      if (target?.except) { const except = new Set(target.except); ids = ids.filter((id) => !except.has(id)); }
      const body = Buffer.from(JSON.stringify(payload));
      const devices = await Promise.all(ids.map((deviceId) => new Promise<DeliveryDevice>((resolve) => push.enqueue([{
        deviceId, payload: body, priority: payload.kind === 'alert' ? 'alert' : 'normal', retryUntil, ...(target?.key === undefined ? {} : { key: target.key }),
        done: (result) => {
          const device: DeliveryDevice = {
            deviceId, sent: result.sent, ...(result.aborted ? { aborted: true } : {}),
            ...(result.handedAt === undefined ? {} : { handedAt: result.handedAt }), ...(result.respondedAt === undefined ? {} : { respondedAt: result.respondedAt }),
          };
          onDevice?.(device);
          resolve(device);
        },
      }]))));
      return { sent: devices.some((d) => d.sent), aborted: devices.some((d) => d.aborted), devices };
    }, (key) => push.cancel(key));
  } catch (error) {
    log.error('server.alerts-start-failed', error);
  }
  // 用系統挑的埠（測試）：聽好之後照實際的埠再查一次。
  if (options.port === 0 && !options.deviceSocket) await funnel.check();
  if (stopping) {
    await stopping;
    return { ok: false, code: exitCode, stoppedEarly: true };
  }

  if (options.keepAwake) {
    keepAwake = createKeepAwake({
      venues, calendar: options.calendar, now: () => options.clock.now(), hold: () => options.platform.keepAwake(), timers, log,
    });
  }
  log.info('server.ready', { platform: options.platform.name, port: deviceServer.port, realSource, tradingDay: core.tradingDay });
  if (options.runForMs !== undefined) timers.setTimeout(() => { void shutdown('run-for'); }, options.runForMs);

  return {
    ok: true,
    server: {
      core, storage, devices, push, funnel, http: deviceServer, admin, vault, log, realSource,
      port: deviceServer.port,
      stop: (reason) => shutdown(reason) ?? Promise.resolve(),
      done,
    },
  };
}

/**
 * 骨架回顧 S5：SYSTEM 的排程寫 Tailscale 轉送狀態的檔，要在服務帳號改不動的地方（dev-service.ps1 給 --serve-status-dir）。
 * 沒給、伺服器的資料夾裡又有排程寫的檔：之前裝的還沒跑 -Update。
 */
function serveStatusPlace(options: Pick<ServerOptions, 'serveStatusDir' | 'dataDir'>): { ok: boolean; detail: string } {
  if (options.serveStatusDir !== undefined) return { ok: true, detail: '寫在另外的資料夾（--serve-status-dir）' };
  if (![SERVE_STATUS_FILE, SERVE_ERROR_FILE].some((name) => existsSync(join(options.dataDir, name)))) return { ok: true, detail: '沒有系統排程' };
  return { ok: false, detail: '寫在伺服器的資料夾：用系統管理員的身分跑一次服務安裝腳本的 -Update（installer/README.md 第 12 步），跑完馬上重開服務；已經跑過的只要重開服務' };
}

/** 7-1：這台電腦每一個不是本機迴路的位址（區網、Tailscale）連伺服器的埠，都要連不上。只印個數，不印位址。 */
async function lanUnreachable(port: number): Promise<{ ok: boolean; detail: string }> {
  const addresses = Object.values(networkInterfaces()).flat().filter((a) => a && !a.internal).map((a) => a!.address);
  if (!addresses.length) return { ok: false, detail: '這台電腦沒有區網的位址，沒試到' };
  const reached = await Promise.all(addresses.map((address) => new Promise<boolean>((resolve) => {
    const socket = connect({ host: address, port, timeout: 1_000 });
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  })));
  const count = reached.filter(Boolean).length;
  return { ok: count === 0, detail: count === 0 ? `試了 ${addresses.length} 個位址，都連不上` : `${addresses.length} 個位址裡有 ${count} 個連得上` };
}

/** 7-2：掃 log 的每一個檔：信箱與金鑰的樣式（tools/leak-scan.mjs 的規則）、發過的配對碼、保管處的值。只印找到幾處，不印內容。 */
async function scanLogs(dir: string, secrets: readonly string[]): Promise<{ ok: boolean; detail: string }> {
  let names: string[];
  try { names = (await readdir(dir)).filter((n) => n.endsWith('.log')); } catch { return { ok: false, detail: '讀不到 log 的資料夾，沒掃完' }; }
  let found = 0;
  let unread = 0;
  for (const name of names) {
    let text: string;
    try { text = await readFile(join(dir, name), 'utf8'); } catch { unread++; continue; }
    found += scanText(text, { kind: 'message' }).length;
    for (const value of secrets) if (value.length >= 6) found += text.split(value).length - 1;
  }
  if (unread) return { ok: false, detail: `${unread} 個檔讀不到，沒掃完；找到 ${found} 處` };
  return { ok: found === 0, detail: `掃了 ${names.length} 個檔，找到 ${found} 處` };
}
