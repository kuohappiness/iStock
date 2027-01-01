// 永豐的來源接上伺服器（docs/tasks/skeleton.md 第 8 段）：建轉接器（金鑰從保管處拿、自己啟動 `shioaji`），
// 加上第 8 段的管理指令。這些指令都在伺服器（服務的帳號）裡跑，回給 istock-admin 的只有通過與否、數字、
// 欄位的名稱與型別；不回金鑰、代號、價格與路徑。
//
// 資料夾：伺服器資料夾底下的 shioaji/（程式、工作資料夾、狀態檔、SJ_HOME_PATH、SJ_LOG_DIR、存下來的介面說明），
// 建立時權限只給伺服器的帳號（platform.preparePrivateDir）。錄行情寫進 repo 的 .local/recordings/（recorder.ts）。
//
// 指令：
// - source、source-restart：來源的狀態（含 shioaji 為什麼結束的種類，不含原文）；再試一次（今天的重啟次數歸零）。
// - check-source（8-1、8-3）：程式的雜湊、聽埠的是自己啟動的那一個而且只在 127.0.0.1、沒帶認證的 HTTP 與 SSE 被拒、
//   別的網站的 Origin 拿不到允許、工作資料夾與上層的資料夾都沒有 .env、預設的 log 與暫存位置沒有新的檔、子程序的環境變數的名稱、模式、
//   沒有上傳的網頁程式、資料夾的權限（SID 比對）。Linux 部署（platform.keyGate）：下單鎖驗過之前不准用真的金鑰，
//   這個指令全部通過才准許；不管什麼時候看到下單鎖沒開，就關回去、停掉來源（docs/tasks/linux-host.md 第 4 段）。
// - check-secrets（8-2）：服務那邊讀得到的地方找金鑰的片段（伺服器的資料夾、錄行情的資料夾、服務帳號的家目錄與暫存、
//   服務管理員的 log）。check-secrets-tokens：istock-admin 送來使用者那邊的字段，這裡比對、只回哪幾段對得上
//   （金鑰、片段與雜湊都不離開服務）。比對的範圍與規則見 admin/secret-scan.ts；兩個指令一起算次數（SECRET_CHECKS），
//   每次記一筆 log（只有個數）。都是非同步、檔與檔之間讓出主執行緒；還是建議收盤後跑。
// - openapi（握手）：存下 /openapi.json，回它和轉接器以為的格式差在哪裡。
// - watchlist-probe（自選股第 5 段）：只讀一次永豐 App 的雲端自選股，回叫不叫得到、幾組、合起來幾檔與欄位的名稱
//   （不回群組名稱與代號，也不存）。
// - futures-probe（台指期第 0 段）：行情權限的金鑰收不收得到台指期：商品檔、歷史 K、推播，只回個數、時間與欄位名稱（futures-probe.ts）
// - index-probe（大盤指數第 0 段）：收不收得到加權與櫃買指數：商品檔、歷史 K 能往前多久、推播，只回個數、時間與欄位名稱（index-probe.ts）
// - us-check（美股第 2 段）：用真行情核對轉接器的換算：時間、日期、時段、累計量、快照、哪些成交算價格，只回是否、筆數、比例與時間（us-check.ts）
// - us-probe（美股的試讀）：收不收得到美股、標普 500 的 ETF 在不在清單：商品檔、各時段的歷史 K 能往前多久、推播的量與延遲，只回個數、時間與欄位名稱（us-probe.ts）
// - accounting-probe（帳務第 0 段）：另外開一支帳務專用的 shioaji 跑探針、跑完關掉（../accounting/command.ts）；看盤那支不動，
//   這裡只告訴它看盤那支的程序編號與斷線次數
// - recording-summary（第 8 段交易日）：錄下來的檔的摘要（recording/summary.ts）。
// - usage、snapshot-cost（8-7）：來源報的用量；全市場快照一次刷新用掉多少。
// - watch-top、watch-status（8-4）：當天快照成交量最大的 N 檔當量測用的自選股（不用使用者的清單）；訂到幾個、收到了沒。
// - compare-bars（8-5）：即時合成的 1 分 K 和永豐的歷史 1 分 K 逐根比對。即時那一份先存一份到 measure/（重開之後還能比）；
//   還沒訂到之前、來源斷線那幾段的分開算，相同的比例只算兩邊都該有的時段。
// - resources（量測、8-8）：讀 resources.ts 取樣的檔算摘要。
import { createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACCOUNTING_SECRETS, INDEXES, inspectWatchlists, knownSchema, PROBE_ERROR_CODES, createSinopacSource, readHarness, diffOpenApi, findDotEnv, responseFields, otherPaths, proxyWouldIntercept, SINOPAC_SECRETS, sinopacPlatform } from '@istock/adapter-sinopac';
import type { SinopacSource } from '@istock/adapter-sinopac';
import type { Adapter, Bar, HistoryBarRequest, MarketData, Snapshot } from '@istock/sdk';
import { addDays, localToMicros, marketDays, parseInstrumentId } from '@istock/model';
import type { MarketDays } from '@istock/model';
import type { DelistedList } from './delisted.ts';
import { countDrops } from './drops.ts';
import { createAccountingProbe } from '../accounting/command.ts';
import type { AccountingGate, AccountingProbe, AccountingProbeOptions } from '../accounting/command.ts';
import { ACCOUNT_PREFIX, DATABASE_NAME } from '../accounting/accounts.ts';
import { createAccountingCollector } from '../accounting/collector.ts';
import { createHoldingsService } from '../accounting/holdings.ts';
import { createAnalysis } from '../analysis/service.ts';
import { eventsSeen } from './exchange.ts';
import type { AccountingCollector, CollectorServerOptions } from '../accounting/collector.ts';
import { AdminError } from '../admin/channel.ts';
import type { AdminCommand } from '../admin/channel.ts';
import { createCheckBudget, createMatcher, scanPaths, SCAN_VERSION, TOKEN_MAX } from '../admin/secret-scan.ts';
import type { KeyGate, KeyGateState, Platform } from '../platform/index.ts';
import { openRecording, recordingPath } from '../recording/recorder.ts';
import { realish } from '../storage/data-dir.ts';
import type { Recording } from '../recording/recorder.ts';
import { createRecordingSummarizer } from '../recording/summary.ts';
import type { AdapterHost, CommandHost } from '../server.ts';
import { SLEEP_GAP_MICROS } from '../core/alerts.ts';
import { startResourceMonitor, summarizeResources } from './resources.ts';
import { dayComplete } from './minute.ts';
import { createTickFacts, futuresFacts } from './futures-facts.ts';
import { FUTURES_PROBE_MAX_SECONDS, probeBars, probeContracts, probeInfo, probeStream } from './futures-probe.ts';
import { checkIndexes, createIndexCapture } from './index-check.ts';
import { fitReply, INDEX_PROBE_MAX_SECONDS, probeIndexes } from './index-probe.ts';
import type { ResourceRow } from './resources.ts';
import { isTw } from './tw.ts';
import { checkUs, US_CHECK_MAX_SECONDS } from './us-check.ts';
import { probeUs, US_PROBE_MAX_SECONDS } from './us-probe.ts';

/** 帳務那支在查的時候，隔多久看一次還准不准（Linux 部署）。 */
const GATE_POLL_MS = 2_000;
/** repo 的根（錄行情只能寫進它的 .local/recordings/）。 */
/**
 * check-secrets 不掃的：
 * - FinLab 從網路裝下來的套件（uv 的快取、Python 的 site-packages）：第一次握手時保管處裡 FinLab 的一個值在套件自己的程式碼裡對得上，
 *   那是套件裡本來就公開的值，不是外洩；這兩處只放下載的套件，伺服器不寫東西進去。
 * - 服務帳號家目錄的登錄檔（NTUSER.DAT、UsrClass.dat 與它們的 .LOG1、.LOG2）：作業系統載入時鎖住，讀不到，不是漏掃。
 */
export function skipInScan(path: string, finlabDir: string): boolean {
  const rel = relative(finlabDir, path);
  if (!rel.startsWith('..') && !isAbsolute(rel)) {
    const parts = rel.split(/[\\/]/);
    if (parts[0] === 'uv-cache' || parts.includes('site-packages')) return true;
  }
  return /^(ntuser|usrclass)\.dat/i.test(basename(path));
}

export const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const HISTORY_BYTES = 270 * 250;
const MEASURE_DEVICE = 'measure.top';
/**
 * check-secrets 與 check-secrets-tokens 合起來的次數：伺服器每次啟動 60 次，用掉的每分鐘回一次。
 * 跑一次 check-secrets 是服務那邊 1 次，加上使用者那邊的字段每 4 萬字 1 次（一般十次以內）；
 * check-secrets 開始時要還有 runNeeds 次以上，免得服務這邊掃完、字段送到一半就用完。
 */
export const SECRET_CHECKS = { capacity: 60, refillMs: 60_000, runNeeds: 30 };
/** check-secrets-tokens 一批最多幾個字（istock-admin 一批送 4 萬字以內，user-scan.ts 的 BATCH_CHARS）。 */
const SECRET_BATCH_CHARS = 48_000;
/** 給 shioaji 的環境變數（adapters/sinopac 的 buildEnv）；另外加平台的 baseEnv。 */
const ENV_NAMES = ['SJ_API_KEY', 'SJ_SEC_KEY', 'SJ_HTTP_ADDR', 'SJ_HTTP_AUTH', 'SJ_HTTP_CORS', 'SJ_PRODUCTION', 'SJ_LOG_DIR', 'SJ_HOME_PATH', 'SJ_AGENT_HARNESS', 'SJ_AGENT_HARNESS_BOOTSTRAP', 'RUST_LOG', 'SJ_DATASTORE_ENABLED'];

export interface SinopacServerOptions {
  dataDir: string;
  platform: Platform;
  /** 正式模式（接行情）；false 是模擬模式（握手時看一下模擬模式有沒有行情）。 */
  production: boolean;
  port?: number;
  /** 錄行情的檔名（.local/recordings/ 底下，自動加上啟動的時間，重開不會撞名）；不給就不錄。 */
  record?: string | undefined;
  /** 服務管理員（WinSW）接伺服器輸出的 log 資料夾：check-secrets 也掃它。 */
  serviceLogDir?: string | undefined;
  /** check-secrets 掃的家目錄與暫存資料夾（測試用；預設是服務帳號的 homedir() 與 tmpdir()）。 */
  scanRoots?: { home: string; temp: string };
  /** check-secrets 與 check-secrets-tokens 的次數（測試用；預設 SECRET_CHECKS）。 */
  secretChecks?: { capacity: number; refillMs: number; runNeeds: number };
  /** 伺服器有開期貨市場才給：期貨的交易日（核心的行事曆）；沒給就不接期貨。 */
  futures?: { days: MarketDays } | undefined;
  /** 伺服器有開美股市場才給（adapters/sinopac/src/us.ts）。 */
  us?: { days: MarketDays } | undefined;
  /** 每 10 秒取樣資源（第 8 段的量測）。 */
  measure?: boolean;
  repoRoot?: string;
  systemNow?: () => number;
  /** 測試換掉（adapters/sinopac 的 SinopacSourceOptions）。 */
  source?: Partial<Parameters<typeof createSinopacSource>[0]>;
  accounting?: Pick<AccountingProbeOptions, 'session' | 'probe' | 'nowMs'> & Partial<Pick<CollectorServerOptions, 'supported' | 'sleep' | 'tickMs'>>;
  /** 台股的交易日（使用者標的臨時休市算在裡面）；沒給就只照休市日的表。 */
  tw?: { days: MarketDays } | undefined;
  /** 官方的下市、下櫃清單（delisted.ts）：帳務拿來認以前買賣過的是哪個市場。 */
  delisted?: (() => DelistedList | undefined) | undefined;
}

export interface SinopacServer {
  createAdapter(emit: (data: MarketData) => void, host: AdapterHost): Adapter;
  commands(host: CommandHost): Record<string, AdminCommand>;
  /** 建好之後才有。 */
  readonly source: SinopacSource | undefined;
  /** 這個來源放檔的資料夾（只有伺服器的帳號讀得到）。 */
  readonly dir: string;
}

/** 系統時鐘的台北日期。 */
export const taipeiDay = (ms = Date.now()): string => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);

/**
 * 收盤後（14:00 起）核心補 K 抓回來的今天整天 1 分 K（--measure 時）：compare-bars 直接拿來比，不再向永豐重抓一次
 * （歷史 K 一天只能查 54 次，補 K 和比對各抓一次會不夠：2026-12-08 只比到 16 檔）。存檔，重開後也還在。
 * 14:00 以前抓的（盤中補正在看的那一檔）不是整天的，不留。
 */
export function createHistoryKeeper(options: { dir: string; enabled: boolean; nowMs?: () => number }) {
  const nowMs = options.nowMs ?? Date.now;
  const file = (day: string) => join(options.dir, `history-bars-${day}.json`);
  const cache = new Map<string, Bar[]>();
  let cacheDay: string | undefined;
  const load = (day: string): ReadonlyMap<string, Bar[]> => {
    if (cacheDay !== day) {
      cache.clear();
      cacheDay = day;
      try {
        const saved = JSON.parse(readFileSync(file(day), 'utf8')) as Record<string, Bar[]>;
        for (const [id, bars] of Object.entries(saved)) if (Array.isArray(bars)) cache.set(id, bars);
      } catch { /* 還沒有 */ }
    }
    return cache;
  };
  return {
    load,
    keep(request: HistoryBarRequest, bars: readonly Bar[]) {
      const now = nowMs();
      const day = taipeiDay(now);
      if (!options.enabled || request.interval !== '1m' || request.start !== day || request.end !== day || !bars.length || !isTw(request.instrument)) return;
      // 收盤後（台股 14:00）的那一份才是整天的。
      if (now * 1000 < (marketDays('TWSE').sessions(day).at(-1)?.lateEnd ?? Infinity)) return;
      load(day);
      cache.set(request.instrument, [...bars]);
      try {
        mkdirSync(options.dir, { recursive: true });
        writeFileSync(file(day), JSON.stringify(Object.fromEntries(cache)));
      } catch { /* 存不了就比對時再抓 */ }
    },
  };
}

export function createSinopacServer(options: SinopacServerOptions): SinopacServer {
  const dir = join(options.dataDir, 'shioaji');
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const systemNow = options.systemNow ?? (() => Date.now() * 1000);
  let source: SinopacSource | undefined;
  let recording: Recording | undefined;
  /** 收到推播的代號（只在記憶體，只回個數）。 */
  const seen = { tick: new Set<string>(), bidask: new Set<string>() };
  /** futures-probe、index-probe、us-probe、us-check 跑的時候看轉接器收到的原始推播（只在那段時間；同一時間只跑一個試讀）。 */
  let probeTap: ((event: { event: string; data: string }) => void) | undefined;
  let probing = false;
  /** 試讀開始前：同一時間只跑一個；回看推播幾秒（沒給是 60）。 */
  const probeSeconds = (args: Record<string, unknown>, max: number): number => {
    if (probing) throw new AdminError('上一次的試讀（futures-probe、index-probe、us-probe 或 us-check）還在跑');
    const { seconds = 60 } = args;
    if (!(typeof seconds === 'number' && Number.isInteger(seconds) && seconds >= 1 && seconds <= max)) throw new AdminError(`秒數要是 1～${max} 的整數`);
    return seconds;
  };
  /** 今天收到的加權、櫃買推播（只留幾個欄位、有上限，只在記憶體；index-check 拿來核對，大盤指數第 3 段）。 */
  const indexCodes = INDEXES.map((e) => ({ code: e.instrument.slice(e.instrument.indexOf(':') + 1), instrument: e.instrument }));
  const indexCapture = createIndexCapture(indexCodes.map((i) => i.code));
  let startedAt = 0;
  let monitor: { stop(): void } | undefined;
  let recordingName: string | undefined;
  /** 來源不是「連上了」的時段（系統時鐘，微秒）：8-5 分開算這幾段缺的 K 棒。 */
  const outages: [number, number][] = [];
  let downSince: number | undefined = 0;
  /** 連上之後斷過幾次（帳務探針跑的前後各看一次）。 */
  const drops = countDrops();
  let accounting: AccountingProbe | undefined;
  let collector: AccountingCollector | undefined;
  const measureDir = join(options.dataDir, 'measure');
  const { keyGate } = options.platform;
  const shutGate = (log: Pick<AdapterHost['log'], 'warn'>) => { log.warn('sinopac.key-gate-closed'); keyGate?.close(true); };
  const history = createHistoryKeeper({ dir: measureDir, enabled: options.measure === true });
  const prepare = () => {
    if (!existsSync(dir)) { mkdirSync(dir, { recursive: true }); options.platform.preparePrivateDir(dir); }
  };

  return {
    get source() { return source; },
    dir,
    createAdapter(emit, host) {
      prepare();
      if (options.record) {
        // 檔名加上啟動的時間（台北），同一天重開也不會撞名（撞名的話伺服器起不來）。開不了就不錄、照常啟動。
        const stamp = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
        recordingName = `${options.record}-${stamp}.ndjson`;
        try { recording = openRecording(repoRoot, recordingName, options.platform); } catch (error) {
          host.log.warn('sinopac.recording-failed', { reason: error instanceof Error ? error.name : 'unknown' });
          recordingName = undefined;
        }
      }
      const track = (data: MarketData) => {
        if (data.type === 'sourceStatus') {
          if (data.state === 'connected' && downSince !== undefined) { outages.push([downSince, systemNow()]); downSince = undefined; }
          else if (data.state !== 'connected' && downSince === undefined) downSince = systemNow();
          drops.seen(data.state === 'connected');
        }
        emit(data);
      };
      source = createSinopacSource({
        emit: track, systemNow, secret: host.secret, programDir: dir, privateDir: dir, production: options.production,
        today: () => taipeiDay(), log: host.log, futures: options.futures, us: options.us,
        ...(keyGate ? { allowed: () => {
          if (source?.adapter.unlocked && keyGate.state().kind !== 'closed') shutGate(host.log);
          return keyGate.state().kind !== 'closed';
        } } : {}),
        ...(options.port === undefined ? {} : { port: options.port }),
        onRaw: (event) => {
          if (recording) {
            // 寫不進去（磁碟滿、檔被鎖）就不錄了，不能擋住行情。
            try { recording.write(JSON.stringify({ r: systemNow(), e: event.event, d: event.data })); } catch {
              host.log.warn('sinopac.recording-write-failed');
              try { recording.close(); } catch { /* 已經壞了 */ }
              recording = undefined;
            }
          }
          const code = /"code"\s*:\s*"([^"]{1,20})"/.exec(event.data)?.[1];
          if (code && (event.event === 'tick_stk' || event.event === 'tick_fop')) seen.tick.add(code);
          if (code && (event.event === 'bidask_stk' || event.event === 'bidask_fop')) seen.bidask.add(code);
          // 試讀看的只是原始推播：它出錯不能擋住行情（丟出去會被當成串流斷了）。
          try { probeTap?.(event); } catch { /* 試讀的結果少一筆 */ }
          try { indexCapture.add(event, systemNow()); } catch { /* 核對少一筆 */ }
        },
        ...options.source,
      });
      const inner = source;
      startedAt = Date.now();
      return {
        source: inner.source,
        // 帳務的探針上次留下的程序與檔在這裡清：管理通道已經開好，確定沒有另一個伺服器在用同一個資料夾。
        start: () => { void accounting?.begin(); collector?.begin(); inner.start(); },
        stop: () => { inner.stop(); monitor?.stop(); monitor = undefined; recording?.close(); recording = undefined; },
        subscribe: (instrument, kind) => inner.subscribe(instrument, kind),
        unsubscribe: (instrument, kind) => inner.unsubscribe(instrument, kind),
        liveKinds: (instrument) => inner.liveKinds(instrument),
        instruments: () => inner.instruments(),
        catalog: (venue) => inner.catalog(venue),
        details: (requests) => inner.details(requests),
        snapshots: (instruments) => inner.snapshots(instruments),
        historyBars: async (request) => {
          const outcome = await inner.historyBars(request);
          if (outcome.ok) history.keep(request, outcome.value);
          return outcome;
        },
        usage: () => inner.usage(),
        recover: (request) => inner.recover(request),
        relogin: () => inner.relogin(),
      };
    },

    commands(host) {
      if (options.measure) {
        monitor = startResourceMonitor({
          dir: join(options.dataDir, 'measure'), today: () => taipeiDay(), devices: host.connections, sampler: options.platform.measure.sampler(),
          shioajiPid: () => (source?.state.kind === 'process' && source.state.process.kind === 'running' ? source.state.process.pid : undefined),
        });
      }
      const need = (): SinopacSource => { if (!source) throw new AdminError('永豐的來源還沒建立'); return source; };
      // 伺服器正常停下：核心停下（來源停了、資料庫關了）之後，等 shioaji 結束，再請它向永豐登出、清掉登入暫存（8-1 補做）。
      // 排在核心之後：登出要連外網，不讓它擋住資料庫正常關，核心停之前來源也不會被當成還連著、白送查詢。
      host.onStopped(async () => { await source?.close(); });
      /**
       * 比對器（只在伺服器裡）：永豐的金鑰（看盤與帳務的，各有兩個值）照 admin/secret-scan.ts 的規則；full 另外整段比保管處其他的值，
       * sinopac 只比永豐的（錄行情的資料夾用：它在 repo 底下，使用者的帳號放得進檔，只會有永豐的推播）。
       */
      const matcher = () => {
        const vault = host.vault();
        const apiKey = vault.get(SINOPAC_SECRETS.apiKey);
        const secretKey = vault.get(SINOPAC_SECRETS.secretKey);
        if (!apiKey || !secretKey) throw new AdminError('保管處裡沒有永豐的金鑰：先用 set-secret 存');
        // 帳務那把和看盤那把同一套規則（shioaji 會印金鑰的開頭，整段比抓不到）；還沒存的話就只有看盤那把。
        const own: string[] = [...Object.values(SINOPAC_SECRETS), ...Object.values(ACCOUNTING_SECRETS)];
        const stored = (name: string) => { const v = vault.get(name); return v ? [v] : []; };
        const prefixed = [apiKey, ...stored(ACCOUNTING_SECRETS.apiKey)];
        const anywhere = [secretKey, ...stored(ACCOUNTING_SECRETS.secretKey)];
        // 帳號太短，整段比會和不相干的數字撞在一起；資料庫的編號本來就在資料庫裡：帳務的這兩種不比。
        const others = vault.names().filter((n) => !own.includes(n) && !n.startsWith(ACCOUNT_PREFIX) && n !== DATABASE_NAME).map((n) => vault.get(n)).filter((v): v is string => typeof v === 'string');
        return { full: createMatcher({ prefixed, anywhere, whole: others }), sinopac: createMatcher({ prefixed, anywhere, whole: [] }) };
      };
      const gate: AccountingGate = {};
      /** 帳務那支的下單鎖在這裡驗過了沒：Linux 部署看閘，其他看平台。 */
      const accountingReady = () => (keyGate ? keyGate.state().kind === 'open' : sinopacPlatform().accountingVerified);
      /** 帳務那支看到下單鎖沒開：同一個程式，看盤那支也不能再用。 */
      const onUnlocked = () => { if (keyGate) shutGate(host.log); };
      const connections = async () => { const got = await source?.usage(); return got?.ok ? got.value.connections : undefined; };
      const market = () => ({ pid: source?.state.kind === 'process' && source.state.process.kind === 'running' ? source.state.process.pid : undefined, connected: downSince === undefined, drops: drops.count });
      const probe = accounting = createAccountingProbe({
        gate, dataDir: options.dataDir, platform: options.platform, secret: (name) => host.vault().get(name), store: (name, value) => host.vault().set(name, value), log: host.log,
        market, connections, onUnlocked, ...options.accounting,
      });
      host.onStop(() => probe.close());
      // 每天自動收集帳務（../accounting/collector.ts）：和探針共用一把鎖；行情那邊只看它是不是被券商限流、有沒有斷線。
      const daily = collector = createAccountingCollector({
        dataDir: options.dataDir, platform: options.platform, get supported() { return accountingReady(); }, vault: () => host.vault(), log: host.log, gate, ready: () => probe.begin(), market, connections,
        marketLimited: () => host.core.status().scheduler?.halted?.reason === 'rateLimited',
        days: { tw: options.tw?.days ?? marketDays('TWSE'), futures: options.futures?.days ?? marketDays('TAIFEX'), us: options.us?.days ?? marketDays('US') },
        instruments: () => host.core.instrumentList(), delisted: options.delisted, onUnlocked, ...options.accounting,
      });
      host.onStop(() => daily.close());
      const holdings = createHoldingsService({ source: daily.holdings, core: host.core, storage: host.storage, events: () => eventsSeen(host.storage), days: options.tw?.days ?? marketDays('TWSE'), log: host.log });
      host.holdings(holdings);
      host.onStop(() => holdings.close());
      const analysis = createAnalysis({ source: daily.books, storage: host.storage, dataDir: options.dataDir, indexes: () => host.core.instrumentList().filter((i) => i.kind === 'index').map((i) => i.instrument), log: host.log });
      host.analysis(analysis);
      host.onStop(() => analysis.close());
      if (keyGate) {
        // 帳務查到一半變成不准：停下、登出。
        const watch = setInterval(() => { if (gate.holder && !accountingReady()) { void daily.halt(); void probe.halt(); } }, GATE_POLL_MS);
        watch.unref();
        host.onStop(() => { clearInterval(watch); });
      }
      const checks = options.secretChecks ?? SECRET_CHECKS;
      const scanCostFile = join(dir, 'check-secrets-last.json');
      // 不受改系統時間影響的時鐘。
      const budget = createCheckBudget({ capacity: checks.capacity, refillMs: checks.refillMs, nowMs: () => performance.now() });
      /** 用掉一次比對（need：要還有幾次以上才開始）；不夠就停下，說要等多久。 */
      const takeCheck = (kind: string, need = 1) => {
        const got = budget.take(need);
        if (!got.ok) {
          host.log.warn('sinopac.check-secrets-limited', { kind });
          throw new AdminError(`比對的次數暫時用完了：${Math.ceil(got.waitMs / 60_000)} 分鐘後再跑（重開伺服器也會重新算）`);
        }
        return got.left;
      };

      const compareJob: { running: boolean; done: number; total: number; result?: unknown } = { running: false, done: 0, total: 0 };
      /** 全市場 1 分 K 的收集已經存了那一天整天的歷史 K（docs/tasks/minute-kbars.md 3.4）：比對直接用，不再向永豐查。 */
      const storedHistory = async (id: string, day: string): Promise<Bar[] | undefined> => {
        try {
          const venue = parseInstrumentId(id).venue;
          const read = await host.storage.readBars({ instrument: id, interval: '1m', from: localToMicros(venue, day), to: localToMicros(venue, addDays(day, 1)) });
          const history = read.bars.filter((b) => b.source !== 'core');
          return dayComplete({ core: read.bars.length - history.length, history: history.length }) ? history : undefined;
        } catch { return undefined; }
      };
      const liveFile = (day: string) => join(measureDir, `live-bars-${day}.json`);
      /** 即時合成的那一份存一份（只在記憶體，重開就沒了）：收盤後自動存（--measure 時），compare-bars 也先存。 */
      const saveLive = (day: string) => {
        const all: Record<string, Bar[]> = {};
        for (const id of host.core.bars.instruments().filter(isTw)) all[id] = host.core.bars.liveBars(id);
        if (!Object.values(all).some((b) => b.length)) return;
        mkdirSync(measureDir, { recursive: true });
        writeFileSync(liveFile(day), JSON.stringify({ outages: [...outages, ...(downSince === undefined ? [] : [[downSince, systemNow()]])], bars: all }));
      };
      if (options.measure) {
        // 電腦睡著時伺服器整個停住，健康檢查也不會跑：醒來看到系統時鐘一下子跳很多，就把睡著那段記成斷線（8-5 分開算）。
        let lastBeat = systemNow();
        const beat = setInterval(() => {
          const now = systemNow();
          if (now - lastBeat >= SLEEP_GAP_MICROS) outages.push([lastBeat, now]);
          lastBeat = now;
        }, 2_000);
        beat.unref?.();
        let savedFor: string | undefined;
        const timer = setInterval(() => {
          const day = host.core.tradingDay;
          const minutes = (Math.floor(Date.now() / 60_000) + 8 * 60) % (24 * 60);
          if (!day || savedFor === day || minutes < 13 * 60 + 40) return;
          try { saveLive(day); savedFor = day; } catch { /* 下一分鐘再試 */ }
        }, 60_000);
        timer.unref?.();
      }

      return {
        // 來源現在怎樣：等金鑰、程式的問題、shioaji 在跑／重啟中／停了（原因、結束代碼、輸出裡的種類與錯誤代碼）、聽埠的確認。
        source: () => {
          const s = need();
          return { state: s.state, listener: s.listener.kind, adapter: s.adapter.mode };
        },
        // 使用者要求再試（例如金鑰生效了）：今天的重啟次數歸零、馬上啟動。
        'source-restart': () => {
          need().restartProcess();
          return { requested: true };
        },

        'check-source': async () => {
          const s = need();
          const checks: { name: string; ok: boolean; detail: string }[] = [];
          checks.push({ name: 'shioaji 程式的雜湊和 repo 寫的一樣', ok: s.binaryOk(), detail: '' });
          checks.push({ name: '伺服器的代理設定不會把往 127.0.0.1 的請求（帶金鑰）送給代理', ok: !proxyWouldIntercept((name) => process.env[name], process.execArgv), detail: '' });
          const running = s.state.kind === 'process' && s.state.process.kind === 'running' ? s.state.process.pid : undefined;
          checks.push({ name: 'shioaji 在跑', ok: running !== undefined, detail: running === undefined ? describeState(s) : '' });
          const list = await s.listeners();
          const foreign = list?.filter((l) => l.pid !== running).length ?? 0;
          const notLoopback = list?.filter((l) => l.address !== '127.0.0.1').length ?? 0;
          checks.push({
            name: '聽那個埠的全部是自己啟動的 shioaji，只聽 127.0.0.1',
            ok: list !== undefined && list.length > 0 && foreign === 0 && notLoopback === 0,
            detail: list === undefined ? '查不到' : `${list.length} 個 socket，別的程序 ${foreign}、不在 127.0.0.1 的 ${notLoopback}`,
          });
          checks.push({ name: '帶金鑰的請求可以送（確認過聽埠的程序）', ok: s.listener.kind === 'ok', detail: s.listener.kind });
          if (list !== undefined && foreign === 0) {
            const base = `http://127.0.0.1:${s.port}`;
            const noAuth = await rawStatus(`${base}/api/v1/auth/usage`, {});
            checks.push({ name: '沒帶認證的 HTTP 請求被拒', ok: noAuth === 401 || noAuth === 403, detail: `HTTP ${noAuth ?? '連不上'}` });
            const sse = await rawStatus(`${base}/api/v1/stream/data`, { Accept: 'text/event-stream' });
            checks.push({ name: '沒帶認證的 SSE 請求被拒', ok: sse === 401 || sse === 403, detail: `HTTP ${sse ?? '連不上'}` });
            // 503 是 shioaji 說自己不健康（和永豐的連線在恢復、登入過期）：換版後先看平常是不是 200。
            const health = await rawStatus(`${base}/api/v1/health`, {});
            checks.push({ name: 'shioaji 說自己健康（和永豐的連線正常）', ok: health === 200, detail: `HTTP ${health ?? '連不上'}` });
            const origin = await rawCors(`${base}/api/v1/info`);
            checks.push({ name: '別的網站的 Origin 拿不到允許（CORS）', ok: origin !== undefined && (origin.status >= 400 || !origin.allowed), detail: origin ? `HTTP ${origin.status}，${origin.allowed ? '有' : '沒有'}允許的標頭` : '連不上' });
          }
          const dotEnv = findDotEnv(s.dirs.work);
          checks.push({ name: '工作資料夾與上層的資料夾都沒有 .env（shioaji 會往上找）', ok: dotEnv === undefined, detail: dotEnv ? '有（路徑不印出來）' : '' });
          const stray = newFiles([homedir(), ...options.platform.measure.appDataDirs(), tmpdir()], startedAt);
          checks.push({ name: '預設的 log 與暫存位置沒有 shioaji 的新檔', ok: stray === 0, detail: `${stray} 個` });
          // 給子程序的環境變數的名稱（不是讀實際的子程序：那一部分是 6-4 的單元測試）。集合相等：多一個也不過。
          const names = s.envNames();
          const expected = new Set([...ENV_NAMES, ...s.baseEnvNames()]);
          const same = names.length === expected.size && names.every((n) => expected.has(n));
          checks.push({ name: '給子程序的環境變數就是列出來的那幾個（實際的子程序看單元測試 6-4）', ok: same, detail: names.join(',') });
          // 下單鎖（金鑰暫時有「交易」權限）：/api/v1/info 說鎖開著、模擬與正式都鎖、密鑰經標準輸入給（unlocked 就是沒開）。
          checks.push({ name: `/api/v1/info 的模式是${options.production ? '正式' : '模擬'}，下單鎖開著`, ok: s.adapter.mode === 'ok', detail: s.adapter.harness ? `${s.adapter.mode}（${s.adapter.harness}）` : s.adapter.mode });
          // 8-1：上傳的網頁程式不用金鑰就打得開、又和它的介面同一個網站，等於繞過金鑰：一個都不能有（伺服器自己不會上傳）。
          const apps = await s.client.get<unknown>('/api/v1/apps');
          const appCount = apps.ok ? countApps(apps.value) : undefined;
          checks.push({
            name: 'shioaji 上沒有上傳的網頁程式',
            ok: appCount === 0,
            detail: apps.ok ? (appCount === undefined ? '看不懂回應（預期 { apps: [名稱…] }）' : `${appCount} 個`) : `查不到：${apps.error.kind === 'http' ? `HTTP ${apps.error.status}` : apps.error.kind}`,
          });
          // shioaji 自己的 K 線暫存要關著（docs/tasks/kbar-cache.md）：開著時每查一檔一天多一個小檔，從不清掉。
          const store = await s.client.get<unknown>('/api/v1/datastore/status');
          const storing = store.ok ? datastoreEnabled(store.value) : undefined;
          checks.push({
            name: 'shioaji 自己的 K 線暫存關著',
            ok: storing === false,
            detail: !store.ok ? `查不到：${store.error.kind === 'http' ? `HTTP ${store.error.status}` : store.error.kind}` : storing === undefined ? '看不懂回應（預期有 enabled）' : storing ? '開著' : '',
          });
          // 8-3：權限用 SID 比對（platform.checkPrivate）。
          const recordings = join(repoRoot, '.local', 'recordings');
          for (const [name, path, kind] of [
            ['伺服器的資料夾', options.dataDir, 'dir'], ['保管處', options.platform.vaultFile(options.dataDir), 'file'],
            ['shioaji 的資料夾（SJ_HOME_PATH 與 log）', dir, 'dir'], ['SJ_HOME_PATH', s.dirs.home, 'dir'], ['錄行情的資料夾', recordings, 'dir'],
            // 收集過帳務、跑過 accounting-probe 才有。
            ...(existsSync(join(options.dataDir, 'accounting')) ? [['帳務資料庫的資料夾', join(options.dataDir, 'accounting'), 'dir'] as const] : []),
            ...(existsSync(join(options.dataDir, 'accounting-shioaji')) ? [['帳務的 shioaji 的資料夾', join(options.dataDir, 'accounting-shioaji'), 'dir'] as const] : []),
          ] as const) {
            if (!existsSync(path)) { checks.push({ name: `權限：${name}`, ok: name === '錄行情的資料夾', detail: '還沒有' }); continue; }
            checks.push({ name: `權限：${name}只有伺服器的帳號、SYSTEM、Administrators`, ...options.platform.checkPrivate(path, kind) });
          }
          checks.push(...(options.platform.vaultChecks?.() ?? []));
          if (keyGate) checks.push(await judgeKeyGate(keyGate, () => readHarness(s.client), checks.every((c) => c.ok), () => shutGate(host.log)));
          return checks;
        },

        // 上一次 check-secrets 掃了幾個檔、花幾秒：istock-admin 開始掃之前先印，使用者才知道要等多久。沒掃過或讀不懂是 null。
        'check-secrets-last': () => readScanCost(scanCostFile),

        'check-secrets': async () => {
          const { full, sinopac } = matcher();
          const left = takeCheck('service', checks.runNeeds);
          // 花的時間與伺服器的記憶體（RSS）最多比開始時多多少：每段比完看一次（backlog「補量」那一列在基準機上照這個量）。
          const started = performance.now();
          const rssStart = process.memoryUsage.rss();
          let rssPeak = rssStart;
          const measured = (count: number) => { rssPeak = Math.max(rssPeak, process.memoryUsage.rss()); return count; };
          const vaultFile = options.platform.vaultFile(options.dataDir);
          const recordings = join(repoRoot, '.local', 'recordings');
          const home = options.scanRoots?.home ?? homedir();
          const temp = options.scanRoots?.temp ?? tmpdir();
          const optional = new Set([recordings, temp]);
          const finlab = join(options.dataDir, 'finlab');
          const roots = [options.dataDir, recordings, home, temp, ...(options.serviceLogDir ? [options.serviceLogDir] : [])];
          // 錄行情的資料夾（第 1 個位置）在 repo 底下，使用者的帳號放得進檔：只比永豐的兩把（sinopac）。其他位置比全部（full）。
          // 錄行情的資料夾照真正的位置跳過（寫法不同也認得出來）。它在 repo 裡經過連結（.local 或它自己是連結，真正的位置不在
          // repo 的 .local/recordings）時算沒讀到，也不跳過它指到的地方：那裡照其他位置的規則掃。
          const pathKey = options.platform.pathKey;
          const aliased = existsSync(recordings) && pathKey(realish(recordings)) !== pathKey(join(realish(repoRoot), '.local', 'recordings'));
          const others = await scanPaths(
            roots.filter((_, i) => i !== 1),
            (chunk) => measured(full.count(chunk)),
            {
              skip: (path) => path === vaultFile || path.startsWith(`${vaultFile}.`) || skipInScan(path, finlab),
              skipDirs: aliased ? [] : [recordings], pathKey, optional: (path) => optional.has(path),
            },
          );
          const recorded = aliased
            ? { found: 0, files: 0, unread: 1, hits: [], unreadPaths: [{ root: 0, path: '.' }] }
            : await scanPaths([recordings], (chunk) => measured(sinopac.count(chunk)), { optional: (path) => optional.has(path) });
          const at = (root: number) => (root === 0 ? 0 : root + 1);
          const result = {
            found: others.found + recorded.found, files: others.files + recorded.files, unread: others.unread + recorded.unread,
            hits: [...others.hits.map((h) => ({ ...h, root: at(h.root) })), ...recorded.hits.map((h) => ({ ...h, root: 1 }))],
            unreadPaths: [...others.unreadPaths.map((u) => ({ ...u, root: at(u.root) })), ...recorded.unreadPaths.map((u) => ({ ...u, root: 1 }))],
          };
          // 位置用名稱代替完整路徑（服務帳號的家目錄等不印出來）；相對路徑與處數讓人知道是哪個檔，不含內容。
          const names = ['資料夾', '錄的行情', '家目錄', '暫存', '服務的 log'];
          const label = <T extends { root: number }>(x: T) => { const { root, ...rest } = x; return { at: names[root] ?? String(root), ...rest }; };
          const cost = { seconds: Math.round((performance.now() - started) / 100) / 10, memoryAddMB: Math.round((rssPeak - rssStart) / 1048576) };
          try { writeFileSync(scanCostFile, JSON.stringify({ files: result.files, seconds: cost.seconds })); } catch { /* 下次少一句「上次花多久」 */ }
          host.log.info('sinopac.check-secrets', { kind: 'service', files: result.files, found: result.found, unread: result.unread, unchecked: full.unchecked, left, ...cost });
          return { ...result, hits: result.hits.map(label), unreadPaths: result.unreadPaths.map(label), unchecked: full.unchecked, version: SCAN_VERSION, serviceLog: options.serviceLogDir !== undefined, ...(options.platform.outsideLog ? { outsideLog: options.platform.outsideLog } : {}),
            // istock-admin 照這個分批送使用者那邊的字段：不夠時先說要等多久、每分鐘送一批（user-scan.ts）。
            budget: { left, refillMs: checks.refillMs }, cost };
        },

        // istock-admin 送來使用者那邊的字段（去掉重複的），回對得上的那幾個的位置。
        'check-secrets-tokens': (args) => {
          const tokens = args.tokens;
          if (!Array.isArray(tokens) || tokens.length > 10_000 || !tokens.every((t) => typeof t === 'string' && t.length <= TOKEN_MAX)) throw new AdminError('字段的格式不對');
          if ((tokens as string[]).reduce((n, t) => n + t.length, 0) > SECRET_BATCH_CHARS) throw new AdminError('一批的字段太多');
          const match = matcher().full;
          const left = takeCheck('tokens');
          const matches: number[] = [];
          (tokens as string[]).forEach((t, i) => { if (match(t)) matches.push(i); });
          host.log.info('sinopac.check-secrets', { kind: 'tokens', count: tokens.length, found: matches.length, left });
          return { matches };
        },

        openapi: async () => {
          const s = need();
          const got = await s.client.get<unknown>('/openapi.json');
          if (!got.ok) throw new AdminError(`拿不到 /openapi.json（${got.error.kind}${got.error.kind === 'http' ? ` ${got.error.status}` : ''}）`);
          writeFileSync(join(dir, 'openapi.json'), JSON.stringify(got.value));
          // 轉接器用不到的多出來的欄位另外列（不算差異）：真的文件常常比轉接器讀的多。
          const all = diffOpenApi(got.value);
          return { differences: all.filter((d) => d.kind !== 'extra'), extra: all.filter((d) => d.kind === 'extra').map((d) => `${d.where} ${d.part} ${d.field}`), others: otherPaths(got.value) };
        },

        // 自選股第 5 段：行情權限的金鑰叫不叫得到永豐 App 的雲端自選股。只讀、只數數：群組名稱、代號不回、不存、不進 log。
        'watchlist-probe': async () => {
          const s = need();
          const doc = await s.client.get<unknown>('/openapi.json');
          // 介面說明寫的格式：只回 repo 裡認得的欄位名稱（knownSchema），其他的只數個數（獨立查核第 2 輪 1）
          const schema = knownSchema(doc.ok ? responseFields(doc.value, 'GET', '/api/v1/watchlist') : []);
          const got = await s.client.get<unknown>('/api/v1/watchlist');
          if (!got.ok) {
            const e = got.error;
            host.log.info('sinopac.watchlist-probe', { ok: false, kind: e.kind, ...(e.kind === 'http' ? { status: e.status } : {}) });
            // 錯誤碼只回 repo 裡列過的（PROBE_ERROR_CODES），其他的寫「其他」；錯誤的說明文字不回
            return { ok: false, error: e.kind === 'http' ? { kind: e.kind, status: e.status, code: e.code === undefined ? undefined : PROBE_ERROR_CODES.has(e.code) ? e.code : 'other' } : { kind: e.kind }, schema: schema.fields, schemaOthers: schema.others };
          }
          const seen = inspectWatchlists(got.value);
          host.log.info('sinopac.watchlist-probe', { ok: true, shape: seen.shape, groups: seen.groups, items: seen.items });
          return { ok: true, ...seen, schema: schema.fields, schemaOthers: schema.others };
        },

        // 台指期第 0 段：行情權限的金鑰收不收得到台指期（商品檔、一檔的資料、歷史 1 分 K、推播 seconds 秒，預設 60）。
        // 只回個數、時間、月份代號與欄位名稱；價格與量不回、不進 log。同一時間只跑一個。
        'futures-probe': async (args) => {
          const s = need();
          const seconds = probeSeconds(args, FUTURES_PROBE_MAX_SECONDS);
          probing = true;
          try {
            const contracts = await probeContracts(s.client);
            const target = contracts.found.TXFR1?.target ?? null;
            const info = await probeInfo(s.client, 'TXFR1', target);
            const today = taipeiDay();
            const bars = await probeBars(s.client, 'TXFR1', target, addDays(today, -7), today);
            const connected = downSince === undefined;
            const mode = s.adapter.mode;
            const days = options.futures?.days ?? marketDays('TAIFEX');
            const ticks = createTickFacts(days, systemNow);
            const tap = (listener: typeof probeTap) => { probeTap = (event) => { ticks.add(event); listener?.(event); }; };
            const sleep = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.(); });
            // 轉接器訂著台指期時不自己訂退（試讀結束的退訂會把核心訂的一起退掉）：只看它收到的。
            const live = () => (s.adapter.liveFutures.size > 0 ? '轉接器正在訂台指期' : undefined);
            const off = mode !== 'ok' ? `轉接器的模式是 ${mode}` : !connected ? '串流沒有連上' : undefined;
            if (!off && live()) { tap(undefined); await sleep(seconds * 1000); }
            const stream = await probeStream(s.client, tap, 'TXFR1', target, seconds, sleep, off ?? live(), live);
            const facts = await futuresFacts(s.client, 'TXFR1', target, days, systemNow(), ticks);
            host.log.info('sinopac.futures-probe', {
              contractsOk: contracts.ok, found: Object.keys(contracts.found).length, monthCount: contracts.monthCount, infoOk: info.ok, bars: bars.count,
              tick: stream.subscribed.Tick?.ok ?? false, bidask: stream.subscribed.BidAsk?.ok ?? false,
              unsubscribed: (['Tick', 'BidAsk'] as const).every((q) => stream.unsubscribed[q]?.ok || stream.unsubscribed[q]?.notNeeded),
              skipped: stream.skipped !== undefined,
              events: Object.values(stream.events).reduce((a, b) => a + b, 0), matched: stream.matched,
            });
            return { connected, mode, contracts, info, bars, stream, facts };
          } finally { probing = false; probeTap = undefined; }
        },

        // 大盤指數第 0 段：收不收得到加權與櫃買指數（商品檔、一檔的資料、歷史 1 分 K 與往前多久、推播 seconds 秒，預設 60）。
        // 只回個數、時間、代號與欄位名稱；指數的點數、量與成交金額不回、不進 log。和 futures-probe 同一時間只跑一個。
        'index-probe': async (args) => {
          const s = need();
          const seconds = probeSeconds(args, INDEX_PROBE_MAX_SECONDS);
          probing = true;
          try {
            // 串流連上沒有、轉接器的模式：在要訂之前才看（前面的查詢要一段時間）
            let connected = false;
            let mode = s.adapter.mode;
            const skip = () => {
              connected = downSince === undefined;
              mode = s.adapter.mode;
              // 轉接器訂著指數時不自己訂退（試讀結束的退訂會把核心訂的一起退掉；大盤指數第 1 段）
              return mode !== 'ok' ? `轉接器的模式是 ${mode}` : !connected ? '串流沒有連上' : s.adapter.liveIndexes.size > 0 ? '轉接器正在訂指數' : undefined;
            };
            const got = await probeIndexes(s.client, (listener) => { probeTap = listener; }, taipeiDay(), seconds, (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }), skip,
              // 退訂前逐筆再問：只留轉接器真的訂著的那幾檔指數的 Quote，其他照退（第 2 輪審查 N5、第 3 輪）
              (sub) => (sub.body.quote_type === 'Quote' && s.adapter.liveIndexes.has(String(sub.body.code)) ? '轉接器正在訂指數' : undefined));
            const sum = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0);
            host.log.info('sinopac.index-probe', {
              contractsOk: got.contracts.ok, rows: got.contracts.rows, found: Object.keys(got.contracts.found).length,
              infoOk: Object.values(got.info).filter((i) => i.ok).length, bars: Object.values(got.bars).reduce((a, b) => a + b.count, 0),
              // 推播分兩段（清單的寫法、其他寫法）：退訂看兩段都退掉沒有（審查第 2 輪 1）
              subscribed: Object.values(got.stream.subscribed).filter((r) => r.ok).length, otherSubscribed: Object.values(got.otherStream.subscribed).filter((r) => r.ok).length,
              unsubscribed: [...Object.values(got.stream.unsubscribed), ...Object.values(got.otherStream.unsubscribed)].every((r) => r.ok || r.notNeeded || r.kept !== undefined),
              // 留給轉接器沒退的幾筆（第 2 輪審查 N5）
              kept: [...Object.values(got.stream.unsubscribed), ...Object.values(got.otherStream.unsubscribed)].filter((r) => r.kept !== undefined).length,
              skipped: got.stream.skipped !== undefined, events: sum(got.stream.events), matched: got.stream.matched,
              otherEvents: sum(got.otherStream.events), otherMatched: got.otherStream.matched,
            });
            return fitReply({ connected, mode, ...got });
          } finally { probing = false; probeTap = undefined; }
        },

        // 美股的試讀：來源收不收得到美股、標普 500 的 ETF 在不在清單（商品檔、商品資料、歷史 1 分 K 與往前多久、快照、推播 seconds 秒，預設 60）。
        // 只回個數、時間、交易所與欄位名稱；價格與量不回、不進 log。和其他試讀同一時間只跑一個。核心還不收美股，試讀的訂閱不會和它撞。
        'us-probe': async (args) => {
          const s = need();
          const seconds = probeSeconds(args, US_PROBE_MAX_SECONDS);
          probing = true;
          try {
            let connected = false;
            let mode = s.adapter.mode;
            const skip = () => {
              connected = downSince === undefined;
              mode = s.adapter.mode;
              return mode !== 'ok' ? `轉接器的模式是 ${mode}` : !connected ? '串流沒有連上' : undefined;
            };
            // 用量查不到或看不懂（丟例外）時只是少一個數字，不讓整份結果拿不到
            const usage = () => s.usage().then((u) => (u.ok ? u.value.bytes : undefined), () => undefined);
            const before = await usage();
            const got = await probeUs(s.client, (listener) => { probeTap = listener; }, systemNow, seconds, (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }), skip);
            const after = await usage();
            // 這次試讀算進每日流量多少（這段時間其他查詢用的也在裡面）；查不到用量就是 null
            const usageBytes = before !== undefined && after !== undefined ? after - before : null;
            host.log.info('sinopac.us-probe', {
              contractsOk: got.contracts.ok, rows: got.contracts.rows, found: Object.keys(got.contracts.found).length, etfListed: got.targets.etf.fromList,
              infoOk: Object.values(got.info).filter((i) => i.ok).length, regularBars: got.bars.regular.count, allBars: got.bars.all.count,
              subscribed: Object.values(got.stream.subscribed).filter((r) => r.ok).length,
              unsubscribed: Object.values(got.stream.unsubscribed).every((r) => r.ok || r.notNeeded),
              skipped: got.stream.skipped !== undefined, matched: got.stream.matched,
            });
            return { connected, mode, usageBytes, ...got };
          } finally { probing = false; probeTap = undefined; }
        },

        // 美股第 2 段：文件沒寫清楚的用真行情對一次。伺服器有沒有打開美股都能跑：自己換算，不經過核心。和試讀同一時間只跑一個。
        'us-check': async (args) => {
          const s = need();
          const seconds = probeSeconds(args, US_CHECK_MAX_SECONDS);
          probing = true;
          try {
            // 轉接器訂著美股時不自己訂退（結束的退訂會把核心訂的一起退掉）
            const skip = () => (s.adapter.mode !== 'ok' ? `轉接器的模式是 ${s.adapter.mode}` : downSince !== undefined ? '串流沒有連上' : s.adapter.liveUs.size > 0 ? '轉接器正在訂美股' : undefined);
            const got = await checkUs(s.client, (listener) => { probeTap = listener; }, options.us?.days ?? marketDays('US'), systemNow, seconds, (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }), skip);
            host.log.info('sinopac.us-check', { lines: got.lines.length, skipped: got.stream.skipped !== undefined, unsubscribed: Object.values(got.stream.unsubscribed).every((r) => r.ok || r.notNeeded) });
            return got;
          } finally { probing = false; probeTap = undefined; }
        },

        // 帳務第 0 段：另外開一支帳務專用的 shioaji 看券商查得到什麼。只回個數、日期、認得的欄位名稱與類別（../accounting/）。
        'accounting-probe': (args) => {
          if (keyGate && args.action === 'start' && !accountingReady()) throw new AdminError('下單鎖在這台主機還沒驗過，不能開帳務那支：先照安裝說明用看盤的金鑰驗過');
          return probe.command(args);
        },
        ...daily.commands,
        ...analysis.commands,

        'recording-summary': async (args) => {
          if (typeof args.name !== 'string') throw new AdminError('要給錄下來的檔名');
          let path: string;
          try { path = recordingPath(repoRoot, args.name, options.platform); } catch (error) { throw new AdminError(error instanceof Error ? error.message : '檔名不對'); }
          if (!existsSync(path)) throw new AdminError('沒有這個檔');
          // 一行一行讀（一整個盤中可能好幾百 MB，不整個讀進記憶體）。
          const summarizer = createRecordingSummarizer();
          for await (const line of createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity })) summarizer.add(line);
          return summarizer.result();
        },

        // 大盤指數第 3 段：今天收到的指數推播和來源的歷史 1 分 K、快照、核心合成的 1 分 K 比（index-check.ts）。
        // 只回個數、比例、時間與單位的判斷；點數、量與成交金額不回、不進 log。歷史 K 與快照照排程查（兩檔各一次）。
        'index-check': async () => {
          const s = need();
          const day = taipeiDay();
          const got = await checkIndexes(indexCapture.read(), {
            now: systemNow(), indexes: indexCodes, subscribed: s.adapter.liveIndexes,
            history: async (id) => {
              const outcome = await host.core.scheduler.request<Bar[]>({
                kind: 'history.bar', key: `measure.index-check|${id}|${day}`, estimateBytes: HISTORY_BYTES, expectData: false,
                isEmpty: (v) => v.length === 0, run: () => s.historyBars({ instrument: id, interval: '1m', start: day, end: day }),
              });
              return outcome.ok ? outcome.value : outcome.code ?? outcome.reason;
            },
            snapshots: async (ids) => {
              const outcome = await host.core.scheduler.request<Snapshot[]>({
                kind: 'snapshot', key: `measure.index-check|${Date.now()}`, estimateBytes: 20_000, expectData: true,
                isEmpty: (v) => v.length === 0, run: () => s.snapshots(ids),
              });
              return outcome.ok ? outcome.value : undefined;
            },
            liveBars: (id) => host.core.bars.liveBars(id),
          });
          host.log.info('sinopac.index-check', { events: got.events, dropped: got.dropped, history: Object.values(got.indexes).filter((i) => i.history.ok).length });
          return got;
        },

        usage: async () => {
          const got = await need().usage();
          if (!got.ok) throw new AdminError(`查不到用量（${got.error.code}／${got.error.message.slice(0, 500)}）`);
          return got.value;
        },

        'snapshot-cost': async () => {
          const s = need();
          const before = await s.usage();
          const outcome = await host.core.scheduler.request({
            kind: 'snapshot', key: `measure.snapshot|${Date.now()}`, estimateBytes: 2_000_000, expectData: true,
            isEmpty: (value: unknown[]) => value.length === 0, run: () => s.snapshots(),
          });
          const after = await s.usage();
          if (!before.ok || !after.ok) throw new AdminError('查不到用量');
          if (!outcome.ok) throw new AdminError(`快照沒查成（${outcome.reason}）`);
          return { instruments: outcome.value.length, bytes: after.value.bytes - before.value.bytes, remainingBytes: after.value.remainingBytes, limitBytes: after.value.limitBytes };
        },

        'watch-top': (args) => {
          const n = typeof args.n === 'number' && Number.isInteger(args.n) && args.n > 0 && args.n <= 200 ? args.n : 100;
          const ranked = host.core.instrumentList().filter((i) => isTw(i.instrument))
            .map((i) => ({ id: i.instrument, volume: host.core.snapshots.get(i.instrument)?.volume ?? 0 }))
            .filter((x) => x.volume > 0)
            .sort((a, b) => b.volume - a.volume)
            .slice(0, n)
            .map((x) => x.id);
          if (!ranked.length) throw new AdminError('還沒有當天的快照（開盤後、快照刷新過一次再試）');
          host.core.setDemand(MEASURE_DEVICE, 'watchlist', ranked);
          return { chosen: ranked.length };
        },

        'watch-status': () => {
          const units = host.core.subscriptions.units();
          const count = (kind: string, state: string) => units.filter((u) => u.kind === kind && u.state === state).length;
          return {
            trade: { active: count('trade', 'active'), pending: count('trade', 'pending') },
            book: { active: count('book', 'active'), pending: count('book', 'pending') },
            receivedTick: seen.tick.size, receivedBidAsk: seen.bidask.size,
            recording: recordingName ?? null,
          };
        },

        'compare-bars': (args) => {
          if (compareJob.running) return { running: true, done: compareJob.done, total: compareJob.total };
          // 結果留著（再打一次還看得到）；要重跑給 again。
          if (compareJob.result && args.again !== true) return compareJob.result;
          const s = need();
          const day = host.core.tradingDay;
          if (!day) throw new AdminError('還沒有交易日');
          // 記憶體裡有就先存一份；沒有（重開過）就讀存下來的那一份。
          try { saveLive(day); } catch { /* 存不了照樣比 */ }
          let saved: { outages: [number, number][]; bars: Record<string, Bar[]> };
          try { saved = JSON.parse(readFileSync(liveFile(day), 'utf8')) as typeof saved; } catch { throw new AdminError('沒有即時合成的 1 分 K（伺服器在盤中重開過、也沒存到）'); }
          // 存下來的那一份可能是舊版寫的：讀回來也只挑台股。
          const ids = Object.keys(saved.bars).filter((id) => isTw(id) && saved.bars[id]!.length > 0);
          compareJob.running = true;
          compareJob.done = 0;
          compareJob.total = ids.length;
          void (async () => {
            const totals = newBarTotals();
            let failed = 0;
            const failedReasons: Record<string, number> = {};
            const cached = history.load(day);
            let reused = 0;
            for (const id of ids) {
              const hit = cached.get(id) ?? await storedHistory(id, day);
              if (hit) { compareBars(saved.bars[id]!, hit, totals, saved.outages); reused++; compareJob.done++; continue; }
              const outcome = await host.core.scheduler.request<Bar[]>({
                kind: 'history.bar', key: `measure.compare|${id}|${day}`, estimateBytes: HISTORY_BYTES, expectData: false,
                isEmpty: (v) => v.length === 0, run: () => s.historyBars({ instrument: id, interval: '1m', start: day, end: day }),
              });
              if (outcome.ok) compareBars(saved.bars[id]!, outcome.value, totals, saved.outages);
              else { failed++; const why = outcome.code ?? outcome.reason; failedReasons[why] = (failedReasons[why] ?? 0) + 1; }
              compareJob.done++;
            }
            compareJob.result = { day, instruments: ids.length, reused, failed, failedReasons, ...totals };
            compareJob.running = false;
          })().catch(() => { compareJob.running = false; compareJob.result = { error: true }; });
          return { running: true, done: 0, total: ids.length };
        },

        resources: (args) => {
          const day = typeof args.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.day) ? args.day : taipeiDay();
          const file = join(measureDir, `resources-${day}.ndjson`);
          if (!existsSync(file)) throw new AdminError('那一天沒有取樣（伺服器要加 --measure）');
          const rows: ResourceRow[] = [];
          for (const line of readFileSync(file, 'utf8').split('\n')) { if (line.trim()) { try { rows.push(JSON.parse(line) as ResourceRow); } catch { /* 寫到一半的那一行 */ } } }
          return { day, ...summarizeResources(rows, availableParallelism()) };
        },
      };
    },
  };
}

/**
 * GET /api/v1/apps 回的程式個數。1.8.0 回 `{ apps: string[] }`（它內嵌的儀表板這樣讀：`e.apps??[]`，每一項拿去組 `/apps/<名稱>/`）。
 * 只認這個格式：多了別的欄位、apps 不是字串的陣列都回 undefined（看不懂就不通過，不當成 0 個）。
 */
export function countApps(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  const apps = (value as { apps?: unknown }).apps;
  if (keys.length !== 1 || !Array.isArray(apps) || !apps.every((a) => typeof a === 'string')) return undefined;
  return apps.length;
}

/** 上一次 check-secrets 的檔數與秒數；沒有檔、不是 JSON、欄位不是合理的數字回 null。 */
export function readScanCost(file: string): { files: number; seconds: number } | null {
  try {
    const { files, seconds } = JSON.parse(readFileSync(file, 'utf8')) as { files?: unknown; seconds?: unknown };
    return Number.isSafeInteger(files) && (files as number) >= 0 && Number.isFinite(seconds) && (seconds as number) >= 0 ? { files: files as number, seconds: seconds as number } : null;
  } catch { return null; }
}

/**
 * check-source 的最後一項（Linux 部署）：下單鎖沒開就關回去；正在驗、全部通過就准許。passed 是前面各項是不是都通過。
 * 下單鎖這時候再問一次，不用轉接器記著的。
 */
export async function judgeKeyGate(gate: KeyGate, harness: () => Promise<'locked' | 'unlocked' | 'unknown'>, passed: boolean, shut: () => void): Promise<{ name: string; ok: boolean; detail: string }> {
  const name = '這台主機准許用真的金鑰（下單鎖驗過了）';
  const closed = (state: KeyGateState, detail: string) => ({ name, ok: false, detail: state.kind === 'closed' && state.unlocked ? '上次看到下單鎖沒開，已經關上：到券商網站作廢放在這台主機的金鑰，先不要再准許' : detail });
  const before = gate.state();
  if (before.kind === 'closed') return closed(before, '還沒准許：在主機的終端機跑 ./istock keys allow');
  const lock = await harness();
  if (lock === 'unlocked') {
    shut();
    return { name, ok: false, detail: '下單鎖沒開：已經關回去、正在停掉來源。到券商網站作廢這把金鑰' };
  }
  if (gate.state().kind === 'open') return { name, ok: true, detail: '' };
  if (lock === 'unknown') return { name, ok: false, detail: '還問不到下單鎖（可能還在登入）：等一兩分鐘再跑一次' };
  if (!passed) return { name, ok: false, detail: '下單鎖開著，但上面有沒通過的：弄好再跑一次。准許驗的時間過了會自己關、停掉來源' };
  try {
    return gate.pass() ? { name, ok: true, detail: '全部通過，從現在起准許' } : closed(gate.state(), '准許驗的時間剛好過了：再跑一次 ./istock keys allow');
  } catch { return { name, ok: false, detail: '全部通過，但記不下來（空間滿了？）：弄好再跑一次' }; }
}

/** GET /api/v1/datastore/status 說 K 線暫存開不開；沒有 enabled 或它不是布林值回 undefined（看不懂就不通過，不當成關著）。 */
export function datastoreEnabled(value: unknown): boolean | undefined {
  const enabled = typeof value === 'object' && value !== null ? (value as { enabled?: unknown }).enabled : undefined;
  return typeof enabled === 'boolean' ? enabled : undefined;
}

function describeState(s: SinopacSource): string {
  const st = s.state;
  if (st.kind === 'process') {
    if (st.process.kind !== 'failed') return st.process.kind;
    const reason = st.process.reason;
    // 今天啟動或重啟太多次：隔天自動再試；查明原因後也可以跑 source-restart 馬上再試（每一次都是一次登入）。
    if (reason === 'tooManyStarts' || reason === 'tooManyRestarts') return `停了：${reason}（隔天自動再試；查明原因後可跑 source-restart）`;
    return `停了：${reason}`;
  }
  if (st.kind === 'binary') return `程式：${st.reason}`;
  if (st.kind === 'notAllowed') return '這台主機還沒准許用真的金鑰（./istock keys 看現在怎樣）';
  if (st.kind === 'proxy') return '有代理設定會攔下 127.0.0.1（NO_PROXY 加 127.0.0.1，或拿掉 NODE_USE_ENV_PROXY）';
  return st.kind;
}

/** 不帶認證送一個請求，回狀態碼（連不上是 undefined）。只讀標頭就關掉（SSE 不會一直開著）。 */
async function rawStatus(url: string, headers: Record<string, string>): Promise<number | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(url, { headers, redirect: 'manual', signal: controller.signal });
    controller.abort();
    return response.status;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function rawCors(url: string): Promise<{ status: number; allowed: boolean } | undefined> {
  try {
    const response = await fetch(url, { headers: { Origin: 'https://example.com' }, redirect: 'manual', signal: AbortSignal.timeout(5_000) });
    await response.body?.cancel();
    const allow = response.headers.get('access-control-allow-origin');
    return { status: response.status, allowed: allow === '*' || allow === 'https://example.com' };
  } catch {
    return undefined;
  }
}

/** 這幾個資料夾（只看第一層）裡名字像 shioaji 的、在 since 之後改過的檔或資料夾的個數。 */
function newFiles(dirs: readonly string[], since: number): number {
  let n = 0;
  for (const d of dirs) {
    let names: string[];
    try { names = readdirSync(d); } catch { continue; }
    for (const name of names) {
      if (!/shioaji|sinopac|^\.sj/i.test(name)) continue;
      try { if (Math.max(lstatSync(join(d, name)).mtimeMs, statSync(join(d, name)).mtimeMs) >= since) n++; } catch { /* 不見了 */ }
    }
  }
  return n;
}

export interface BarTotals {
  /** 兩邊都有、開高低收量都一樣 */
  same: number;
  /** 永豐有、即時合成的沒有 */
  missing: number;
  /** 即時合成的有、永豐沒有 */
  extra: number;
  /** 兩邊都有但不一樣：價格不同、量不同 */
  priceDiff: number;
  volumeDiff: number;
  /** 缺的裡面，在第一根即時 K 之前（還沒訂到）、來源斷線那幾段的：不算進 sameRatio */
  beforeLive: number;
  duringOutage: number;
  /** 不一樣的原因的線索：13:25 以後的、量差 1000 倍的、往前或往後一分鐘就對得上的 */
  hints: { afterClose: number; volumeThousand: number; shiftedMinute: number };
  /** 缺的裡面，永豐那一根的量是 0 的：沒有成交的分鐘永豐補一根空 K、即時合成的不補（格式不同，不是資料錯）。不算進 sameRatio */
  noTrade: number;
  /** 不一樣的裡面，即時合成的那一根是交接分鐘（訂到、重開、斷線後第一筆成交那一分鐘，只收到半分鐘）。不算進 sameRatio */
  handover: number;
  /** 缺的裡面沒有上面任何原因的，照台北時間每半小時各幾根（找原因用） */
  unexplained: { byHalfHour: Record<string, number> };
  /** same ÷（永豐與即時合成的聯集 − beforeLive − duringOutage − noTrade − handover） */
  sameRatio: number;
}

export const newBarTotals = (): BarTotals => ({ same: 0, missing: 0, extra: 0, priceDiff: 0, volumeDiff: 0, beforeLive: 0, duringOutage: 0, hints: { afterClose: 0, volumeThousand: 0, shiftedMinute: 0 }, noTrade: 0, handover: 0, unexplained: { byHalfHour: {} }, sameRatio: 0 });

const MINUTE = 60_000_000;
const sameBar = (a: Bar, b: Bar) => a.open === b.open && a.high === b.high && a.low === b.low && a.close === b.close && a.volume === b.volume;

/** 逐根比對一檔（8-5）：照 start 對齊，結果加進 totals。 */
export function compareBars(live: readonly Bar[], history: readonly Bar[], totals: BarTotals, outages: readonly (readonly [number, number])[] = []): void {
  const firstLive = live.length ? Math.min(...live.map((b) => b.start)) : Infinity;
  const inOutage = (start: number) => outages.some(([a, b]) => start < b && start + MINUTE > a);
  const liveBy = new Map(live.map((b) => [b.start, b]));
  const histBy = new Map(history.map((b) => [b.start, b]));
  const late = (start: number) => { const d = new Date(start / 1000 + 8 * 3_600_000); return d.getUTCHours() * 60 + d.getUTCMinutes() >= 13 * 60 + 25; };
  for (const h of history) {
    const l = liveBy.get(h.start);
    if (!l) {
      totals.missing++;
      if (h.start < firstLive) totals.beforeLive++;
      else if (inOutage(h.start)) totals.duringOutage++;
      // 量 0 先算沒成交：13:25 起的收盤集合競價那幾分鐘也是（之前先判 late，被算成缺，2026-12-08）。
      else if (h.volume === 0) totals.noTrade++;
      else if (late(h.start)) totals.hints.afterClose++;
      else {
        const d = new Date(h.start / 1000 + 8 * 3_600_000);
        const slot = `${String(d.getUTCHours()).padStart(2, '0')}:${d.getUTCMinutes() < 30 ? '00' : '30'}`;
        totals.unexplained.byHalfHour[slot] = (totals.unexplained.byHalfHour[slot] ?? 0) + 1;
      }
      continue;
    }
    if (sameBar(l, h)) { totals.same++; continue; }
    if (l.incomplete) { totals.handover++; continue; }
    const priceSame = l.open === h.open && l.high === h.high && l.low === h.low && l.close === h.close;
    if (!priceSame) totals.priceDiff++; else totals.volumeDiff++;
    if (late(h.start)) totals.hints.afterClose++;
    if (l.volume !== h.volume && (l.volume === h.volume * 1000 || h.volume === l.volume * 1000)) totals.hints.volumeThousand++;
    const shifted = liveBy.get(h.start - MINUTE) ?? liveBy.get(h.start + MINUTE);
    if (shifted && sameBar(shifted, h)) totals.hints.shiftedMinute++;
  }
  for (const l of live) if (!histBy.has(l.start)) { totals.extra++; if (late(l.start)) totals.hints.afterClose++; }
  const union = totals.same + totals.missing + totals.extra + totals.priceDiff + totals.volumeDiff - totals.beforeLive - totals.duringOutage - totals.noTrade;
  totals.sameRatio = union ? totals.same / union : 0;
}

