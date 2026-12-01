// 伺服器（docs/tasks/skeleton.md 第 3、4 段）：把儲存、核心、對裝置的 HTTP 與 WebSocket、Funnel 的檢查、管理通道、保管處接在一起。
// 進入點（main.ts）只讀參數、交給這裡；訊號、時鐘、關機的等待都能注入（backlog 技術債：測試不靠真的時間）。
//
// 啟動的順序：log → 接好結束的訊號 → 開儲存 → 保管處 → 休市日、配對過的裝置、私人網路的網址 → 管理通道（名稱被佔住就不啟動）
// → 第一次 Funnel 的檢查 → 核心 → 對裝置的 HTTP（只聽 127.0.0.1）。
// 啟動到一半收到結束的訊號：做完正在做的那一步就照正常關機（不是啟動失敗）。儲存的背景執行緒當掉：結束（代碼 1），讓服務管理員重開。
// 關機：先關對裝置的連線與管理通道，再停核心（排著的 K 棒寫完）、關 log。
import { createCore } from './core/core.ts';
import type { Core, CoreOptions } from './core/core.ts';
import { createLogger } from './core/log.ts';
import type { Logger } from './core/log.ts';
import { realTimers } from './core/scheduler.ts';
import type { Timers } from './core/scheduler.ts';
import type { TradingCalendar } from './core/calendar.ts';
import { AdminChannelBusyError, AdminError, createAdminChannel } from './admin/channel.ts';
import type { AdminChannel, AdminCommand } from './admin/channel.ts';
import { createDeviceRegistry } from './net/devices.ts';
import type { DeviceRegistry } from './net/devices.ts';
import { createFunnelGuard } from './net/funnel.ts';
import type { FunnelGuard, FunnelReason } from './net/funnel.ts';
import { createDeviceServer } from './net/http.ts';
import type { DeviceServer } from './net/http.ts';
import { createPushService } from './net/push.ts';
import type { PushService } from './net/push.ts';
import type { SessionLimits } from './net/session.ts';
import type { Platform } from './platform/index.ts';
import { openStorage } from './storage/storage.ts';
import type { Storage, StorageOptions } from './storage/storage.ts';
import { createMemoryVault, isVaultName, isVaultValue } from './vault/vault.ts';
import type { Vault } from './vault/vault.ts';
import { homedir, hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import { isTradingDayText } from '@istock/model';
import type { Adapter, MarketClock, MarketData, Micros, Venue } from '@istock/sdk';

/** 私人網路的網址（主機名稱，或「主機:埠」）。 */
const HOST = /^(?=.{1,253}(?::\d{1,5})?$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::\d{1,5})?$/;
/** 查一次 `tailscale serve status --json` 最多等多久（💡）。 */
export const DEFAULT_FUNNEL_TIMEOUT_MS = 5000;
export const PRIVATE_HOST_SETTING = 'private_host';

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

/** 本機的名字：資料夾、家目錄、電腦名稱、使用者名稱（錯誤訊息裡的路徑長什麼樣子都照字面換掉）。 */
export function localIdentities(dataDir: string): string[] {
  const names = [dataDir, homedir(), hostname()];
  try { names.push(userInfo().username); } catch { /* 有的系統查不到使用者名稱：靠路徑的規則 */ }
  return names;
}

export interface SignalSource {
  once(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
}

export interface ServerOptions {
  dataDir: string;
  platform: Platform;
  clock: MarketClock;
  createAdapter(emit: (data: MarketData) => void): Adapter;
  venue: Venue;
  calendar: TradingCalendar;
  quota: number;
  /** 對裝置的埠；0 由系統挑（測試）。 */
  port: number;
  /** 本機的名字，交給 log 照字面換掉。沒給就用 localIdentities(dataDir)（資料夾、家目錄、電腦名稱、使用者名稱）。 */
  identities?: readonly string[];
  /** 'memory' 只准在只開模擬行情時用（測試與開發）。 */
  vault: 'platform' | 'memory';
  signals: SignalSource;
  /** 假的 tailscale 指令（測試；可以是「程式＋前面的參數」）。 */
  tailscaleCommand?: string | readonly string[] | undefined;
  echo?: ((line: string) => void) | undefined;
  systemNow?: () => Micros;
  timers?: Timers;
  storage?: Partial<Omit<StorageOptions, 'dir' | 'log'>>;
  funnelIntervalMs?: number;
  /** 查一次 `tailscale serve status --json` 最多等多久（💡 5 秒；測試設短）。 */
  funnelTimeoutMs?: number;
  sessionLimits?: Partial<SessionLimits>;
  webRoot?: string | undefined;
  /** 跑幾毫秒之後自己正常關機（CI 與量測）。 */
  runForMs?: number | undefined;
  /** 核心是不是自己跑 tick（測試不開，手動呼叫）。 */
  autoTick?: boolean;
  /** 核心的其他設定（測試：保留時間、查詢的逾時）。 */
  core?: Partial<Omit<CoreOptions, 'createAdapter' | 'clock' | 'venue' | 'calendar' | 'storage' | 'quota' | 'log' | 'systemNow' | 'timers' | 'autoTick'>>;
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

  const core = createCore({
    createAdapter: options.createAdapter, clock: options.clock, venue: options.venue, calendar: options.calendar,
    storage, quota: options.quota, log, systemNow, timers, autoTick: options.autoTick ?? true,
    ...options.core,
  });
  // 轉接器自己宣告是模擬的才算模擬行情；沒宣告的一律當成真的來源（sdk 的 Adapter.simulated；R1-S7）。
  const realSource = core.adapter.simulated !== true;

  try {
    if (options.vault === 'memory') {
      if (realSource) throw new Error('有真的來源開著時不能用只放在記憶體的保管處');
      vault = createMemoryVault();
    } else {
      vault = options.platform.createVault(join(options.dataDir, 'vault.json'));
    }
    await vault.load();
  } catch (error) {
    return fail('server.vault-failed', error);
  }

  devices = createDeviceRegistry({ storage, systemNow, log });
  const push = createPushService({ storage, systemNow, log });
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
    query: () => options.platform.queryServe({ command: options.tailscaleCommand, timeoutMs: options.funnelTimeoutMs ?? DEFAULT_FUNNEL_TIMEOUT_MS }),
    port: () => http?.port ?? options.port,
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
  });

  const simOnly = (fn: AdminCommand): AdminCommand => (args) => {
    if (realSource) throw new AdminError('有真的來源開著：模擬行情的控制一律拒絕');
    return fn(args);
  };

  const status = () => {
    const s = core.status();
    const f = funnel.state;
    return {
      mode: realSource ? '有真的來源' : '只開模擬行情',
      serving: f.serving,
      funnel: f.serving ? (f.mode === 'serve' ? '有 HTTPS 轉送、沒有 Funnel' : f.mode === 'none' ? '沒有轉送（只有本機連得到）' : '沒有 Tailscale') : `擋下：${BLOCKED[f.reason ?? 'checking']}`,
      privateHost: privateHost ? '已設定' : '還沒設定：用 istock-admin set-host 輸入私人網路的網址，裝置才連得進來',
      devices: devices!.list().filter((d) => d.revokedAt === undefined).length,
      connections: http?.sessions().length ?? 0,
      tradingDay: s.tradingDay ?? null,
      market: s.market,
      vault: vault!.kind,
      secrets: vault!.names().length,
    };
  };

  const commands: Record<string, AdminCommand> = {
    status,
    doctor: () => {
      const checks = [
        { name: '對裝置的連線只聽 127.0.0.1', ok: (() => { const a = http?.server.address(); return Boolean(a && typeof a === 'object' && a.address === '127.0.0.1'); })(), detail: '' },
        { name: '管理通道的資料夾只有自己讀寫得到', ...options.platform.checkPrivate(join(options.dataDir, 'admin'), 'dir') },
        { name: '通行碼的檔只有自己讀寫得到', ...options.platform.checkPrivate(admin.keyFile, 'file') },
        { name: '管理通道', ...options.platform.checkPrivate(admin.endpoint, 'socket') },
        { name: 'Funnel 的檢查', ok: funnel.state.serving, detail: status().funnel },
        { name: '私人網路的網址', ok: privateHost !== undefined, detail: privateHost ? '已設定' : '還沒設定' },
        { name: '保管處', ok: vault!.kind !== 'memory' || !realSource, detail: `${vault!.kind}，${vault!.names().length} 個` },
      ];
      return checks.map((c) => ({ name: c.name, ok: c.ok, detail: c.detail }));
    },
    pair: () => devices!.createPairingCode(),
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
      try { await vault!.set(args.name, args.value); } catch (error) {
        throw new AdminError(error instanceof Error && (error as { code?: unknown }).code === 'VAULT_REFUSED' ? error.message : '存不進保管處');
      }
      return { saved: true };
    },
    secrets: () => ({ names: vault!.names() }),
    // 休市日的標記與取消：只認這台伺服器的市場（R1-S8）。
    'mark-closed': async (args) => {
      const { venue, day } = closedDayArgs(args);
      options.calendar.markClosed(venue, day);
      await storage.markClosed({ venue, tradingDay: day, markedAt: systemNow() });
      return { marked: true };
    },
    'unmark-closed': async (args) => {
      const { venue, day } = closedDayArgs(args);
      options.calendar.unmarkClosed(venue, day);
      return { unmarked: await storage.unmarkClosed(venue, day) };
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
    'sim.drop': simOnly(() => {
      const n = http?.sessions().length ?? 0;
      http?.cutAll();
      return { dropped: n };
    }),
  };

  /** mark-closed、unmark-closed 的參數。 */
  function closedDayArgs(args: Record<string, unknown>): { venue: Venue; day: string } {
    if (args.venue !== undefined && args.venue !== options.venue) throw new AdminError('市場只能是這台伺服器的市場');
    if (typeof args.day !== 'string' || !isTradingDayText(args.day)) throw new AdminError('日期要寫成 YYYY-MM-DD');
    return { venue: options.venue, day: args.day };
  }

  const admin = createAdminChannel({ dataDir: options.dataDir, platform: options.platform, commands, log });
  try {
    await admin.listen();
  } catch (error) {
    if (error instanceof AdminChannelBusyError) log.error('server.admin-busy', error);
    return fail('server.admin-failed', error);
  }

  const stopAll = async () => {
    funnel.stop();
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
      await core.stop();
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
    port: options.port, core, storage, devices, push, funnel, log, timers, now: () => systemNow() / 1000,
    privateHost: () => privateHost,
    marketNow: () => options.clock.now(),
    webRoot: options.webRoot,
    ...(options.sessionLimits ? { sessionLimits: options.sessionLimits } : {}),
  });
  try {
    await deviceServer.listen();
  } catch (error) {
    log.error('server.listen-failed', error);
    exitCode = 1;
    await shutdown('listen-failed');
    return { ok: false, code: 1 };
  }
  http = deviceServer;
  // 自選股改了（任何一台的指令、或伺服器自己）：推給所有連著的裝置（3b）。
  core.watchlist.onChange((change) => {
    for (const session of deviceServer.sessions()) session.sendControl({ type: 'watchlist.change', change });
  });
  // 用系統挑的埠（測試）：聽好之後照實際的埠再查一次。
  if (options.port === 0) await funnel.check();
  if (stopping) {
    await stopping;
    return { ok: false, code: exitCode, stoppedEarly: true };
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
