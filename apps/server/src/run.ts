// 伺服器的本體：讀參數、準備資料夾，交給 server.ts（訊號、時鐘、關機的等待都能注入，測試不靠真的時間）。
// 進入點是 main.ts：它先查 Node 的版本、再載入這一支（載入失敗時只印錯誤代碼，不印本機路徑），然後呼叫 run()。
// - --self-check：自我檢查（Windows 的 CI 在乾淨的部署上跑）。
// - 沒有參數：用模擬行情跑伺服器（第 3、4 段）。對裝置的 HTTP 與 WebSocket 只聽 127.0.0.1 的 --port（💡 預設 8700），
//   由 `tailscale serve` 轉進來；管理通道給同一台電腦的 istock-admin 用。
//   --data-dir 改資料夾（改到 git 的工作樹裡就拒絕）；--clock session|fast|live 選行情時鐘（live 跟系統時間，只給 --deployment container）、--speed 快轉的倍數；
//   --run-for 跑幾秒之後自己正常關機（CI 與量測用）；--tailscale 換掉查 Funnel 用的 tailscale 指令（測試用假的；接真的來源時不收，骨架回顧 S3）；
//   --serve-status-dir（Windows）讀系統排程查好的 Tailscale 轉送狀態的資料夾（installer/dev-service.ps1 給，只有 SYSTEM 與 Administrators 寫得進去）。
//   它和 --data-dir 一樣信任啟動參數：服務的參數在只有系統管理員改得動的服務設定裡；能改參數的人本來就能換掉要跑的程式。
//   S3 關掉的是「命令列換掉查詢的指令」這一條，不是「改得到啟動參數的人」；
//   --compile-cache-dir 存轉好的程式的資料夾：伺服器本身不用，給 main.ts 之前的預載與 main.ts 的檢查讀（compile-cache-rules.cjs）；
//   --vault memory 用只放在記憶體的保管處（只開模擬行情時才准）。收到 Ctrl+C（SIGINT）或 SIGTERM 時正常關機。
//   --day、--start-at 讓模擬行情的時鐘從某一天的幾點開始（網頁的端對端測試）；--sim-disconnect HH:MM:SS/秒數 讓模擬行情每天在那個時間斷線；
//   --operator-sid（Windows，可以給好幾次）伺服器用服務帳號跑時，使用者自己的帳號：讀得到管理通道的通行碼、連得上（6b，installer/dev-service.ps1 會給）。
//   盤中（交易日 08:30～13:45，照行情時鐘）向作業系統要求不睡眠（6b）。
//   --source sinopac 接永豐的真行情（第 8 段，sources/sinopac.ts）：行情時鐘跟系統時間，保管處只能用 platform（金鑰由使用者
//   自己用 istock-admin set-secret 輸入），模擬行情的參數都不准給。--sinopac-simulation 用 shioaji 的模擬模式（握手時看一下）；
//   --record <名稱> 把原始推播錄進 .local/recordings/；--measure 每 10 秒取樣資源、收盤前存即時合成的 1 分 K；
//   --service-log-dir 服務管理員接伺服器輸出的 log 資料夾（check-secrets 也掃它）。這四個只有接永豐時才准。
//   --deployment container（只在 Linux；docs/tasks/linux-host.md 3.1、3.2）：裝在一直開著的 Linux 主機的容器裡。對裝置改開在 --socket-dir 的 Unix socket、
//   不聽 TCP 埠；保管處改用加密的檔（鑰匙檔在 --vault-key-dir，要在 --data-dir 外面）；Tailscale 的轉送狀態只讀 --serve-status-dir 的檔。
//   這三個資料夾和 --data-dir 都要寫明，不猜位置。沒給 --deployment 時 Linux 照舊拒存帳密。
//   --subscription-limit 訂閱上限（模擬行情 💡 預設 20、永豐預設 200；第 7 段量 100 檔同時跳動時給 120）；--instruments 模擬的檔數；--scenario 模擬行情的情境（stress 是每檔每分鐘 600 筆的壓力情境，量測用）；--web-root 網頁 App 打包好的資料夾（不給時用 apps/web/dist，有的話）。
import './markets.ts';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isTradingDayText } from '@istock/model';
import type { Venue } from '@istock/model';
import { parseArgs } from 'node:util';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import { selfCheck } from './self-check.ts';
import { createContainerDeployment, currentPlatform } from './platform/index.ts';
import type { ContainerDeployment } from './platform/index.ts';
import { checkDataDir, inside, prepareDataDir } from './storage/data-dir.ts';
import { createCalendar, holidayTables } from './core/calendar.ts';
import type { TradingCalendar } from './core/calendar.ts';
import { localIdentities, runServer } from './server.ts';
import type { ServerOptions } from './server.ts';
import { finlabCommands } from './sources/finlab.ts';
import { exchangeCommands } from './sources/exchange.ts';
import { createKbars } from './sources/kbars.ts';
import { FUTURES } from '@istock/adapter-sinopac';
import { futuresHistory } from './sources/futures-history.ts';
import { indexHistory } from './sources/index-history.ts';
import { minuteCollector } from './sources/minute.ts';
import { createSinopacServer } from './sources/sinopac.ts';
import type { SinopacServerOptions } from './sources/sinopac.ts';

export const DEFAULT_PORT = 8700;
/** 接永豐時的訂閱上限（D-004：200 個）。 */
const SINOPAC_SUBSCRIPTION_LIMIT = 200;
/** 只有模擬行情用的參數。 */
// tailscale：換掉查 Funnel 的指令就能讓「Funnel 狀態不確定就不送」失效，真的來源一律用 Program Files 那一份（骨架回顧 S3）。
const SIM_ONLY = ['clock', 'speed', 'seed', 'day', 'start-at', 'sim-disconnect', 'instruments', 'scenario', 'tailscale'] as const;
/** 只有接永豐時用的參數。 */
const SINOPAC_ONLY = ['sinopac-simulation', 'record', 'measure', 'service-log-dir'] as const;
/** Linux 部署（--deployment container）一定要寫的，和不能給的（不聽埠、不自己跑 tailscale 指令、那是 Windows 的）。 */
const CONTAINER_DIRS = ['data-dir', 'vault-key-dir', 'socket-dir', 'serve-status-dir'] as const;
const NOT_CONTAINER = ['port', 'tailscale', 'operator-sid'] as const;
const CONTAINER_ONLY = ['vault-key-dir', 'socket-dir'] as const;
const USAGE = '用法：node apps/server/src/main.ts [--self-check] [--data-dir <資料夾>] [--port <埠>] [--clock session|fast] [--speed <倍數>] [--seed <種子>] [--run-for <秒>] [--vault platform|memory] [--tailscale <指令>] [--serve-status-dir <資料夾>] [--compile-cache-dir <資料夾>] [--day YYYY-MM-DD] [--start-at HH:MM[:SS]] [--sim-disconnect HH:MM:SS/秒數] [--instruments <檔數>] [--scenario normal|stress] [--web-root <資料夾>] [--operator-sid <SID>] [--subscription-limit <個數>] [--source sim|sinopac] [--sinopac-simulation] [--record <名稱>] [--measure] [--service-log-dir <資料夾>] [--deployment container --vault-key-dir <資料夾> --socket-dir <資料夾> [--clock live]]';
/** 網頁 App 打包好的資料夾（pnpm build:web 的輸出）。 */
const DEFAULT_WEB_ROOT = fileURLToPath(new URL('../../web/dist', import.meta.url));

let values: Record<string, string | boolean | string[] | undefined>;

/** 照參數跑：自我檢查，或伺服器（跑到關機）。結束代碼放在 process.exitCode。 */
export async function run(argv: string[]): Promise<void> {
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        'self-check': { type: 'boolean' },
        'data-dir': { type: 'string' },
        port: { type: 'string' },
        clock: { type: 'string' },
        speed: { type: 'string' },
        seed: { type: 'string' },
        'run-for': { type: 'string' },
        vault: { type: 'string' },
        tailscale: { type: 'string' },
        'serve-status-dir': { type: 'string' },
        'compile-cache-dir': { type: 'string' },
        day: { type: 'string' },
        'start-at': { type: 'string' },
        'sim-disconnect': { type: 'string' },
        instruments: { type: 'string' },
        scenario: { type: 'string' },
        'web-root': { type: 'string' },
        'operator-sid': { type: 'string', multiple: true },
        'subscription-limit': { type: 'string' },
        source: { type: 'string' },
        'sinopac-simulation': { type: 'boolean' },
        record: { type: 'string' },
        measure: { type: 'boolean' },
        'service-log-dir': { type: 'string' },
        deployment: { type: 'string' },
        'vault-key-dir': { type: 'string' },
        'socket-dir': { type: 'string' },
      },
    }));
  } catch {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }

  if (values['self-check']) {
    const results = await selfCheck();
    for (const r of results) console.log(`${r.ok ? '通過' : '沒通過'}｜${r.name}｜${r.detail}`);
    const failed = results.filter((r) => !r.ok).length;
    console.log(failed ? `自我檢查沒通過：${failed} 項` : `自我檢查通過：${results.length} 項`);
    process.exitCode = failed ? 1 : 0;
  } else {
    process.exitCode = await serve();
  }
}

/** 接永豐時，台股以外一起跑的市場。要關掉美股就拿掉 'US'：轉接器與核心都完全不碰美股，自選股裡的美股留著、只剩代號（us-open.test.ts）。 */
const OTHER_VENUES: readonly Venue[] = ['TAIFEX', 'US'];

type MarketSource = Pick<ServerOptions, 'createAdapter' | 'commands' | 'venue' | 'otherVenues'>;

/** 接永豐的那一份：來源、管理指令與要跑的市場。測試用同一份，只把 shioaji 換成假的（options 的 port、source）。 */
export function sinopacSource(options: Omit<SinopacServerOptions, 'tw' | 'futures' | 'us'>, calendar: TradingCalendar, otherVenues = OTHER_VENUES): MarketSource {
  const daysOf = (venue: Venue) => (otherVenues.includes(venue) ? { days: calendar.days(venue) } : undefined);
  const server = createSinopacServer({ ...options, tw: { days: calendar.days('TWSE') }, futures: daysOf('TAIFEX'), us: daysOf('US') });
  // FinLab 的多年日 K 與除權息只接真的來源（商品清單的市場要是 TWSE、TPEX）；保管處沒有 FinLab 的憑證時什麼都不做。
  return { createAdapter: (emit, host) => server.createAdapter(emit, host), commands: (host) => {
    const finlab = finlabCommands(host);
    const exchange = exchangeCommands(host);
    const exchangeBusy = async () => ((await exchange['exchange-status']!({})) as { running: boolean }).running;
    // 全市場 1 分 K（docs/tasks/minute-kbars.md）：收集與 K 棒資料模組的匯出不同時跑。
    const kbarsRef: { busy?: () => boolean } = {};
    const minute = minuteCollector(host, {
      historyBars: (request) => server.source?.historyBars(request) ?? Promise.resolve({ ok: false, error: { code: 'disconnected', message: 'no source' } }),
      usage: () => server.source?.usage() ?? Promise.resolve({ ok: false, error: { code: 'disconnected', message: 'no source' } }),
      exportBusy: () => kbarsRef.busy?.() ?? false,
      // 指數與台指期今晚還有事要做就先讓它們（一輪幾分鐘；不然全市場的那一輪用掉預算的九成，它們只剩一點）。
      indexBusy: () => indexes.busy() || futures.busy(),
      indexFirst: () => indexes.wantsTurn() || futures.wantsTurn(),
    });
    // 指數的歷史 K（docs/tasks/market-index.md 第 3 段）：指數沒有交易所的日 K，另外向來源查 1 分 K 合成；寫 1 分 K，不和匯出、全市場 1 分 K 同時跑（流量的量測與預算）。
    const indexes = indexHistory(host, {
      historyBars: (request) => server.source?.historyBars(request) ?? Promise.resolve({ ok: false, error: { code: 'disconnected', message: 'no source' } }),
      otherBusy: () => (kbarsRef.busy?.() ?? false) || minute.busy() || futures.busy(),
    });
    // 台指期的歷史 K 與換月的價差（docs/tasks/taifex-futures.md 第 5 段）：同一套做法，也不和上面幾個同時跑。
    const futures = futuresHistory(host, {
      historyBars: (request) => server.source?.historyBars(request) ?? Promise.resolve({ ok: false, error: { code: 'disconnected', message: 'no source' } }),
      otherBusy: () => (kbarsRef.busy?.() ?? false) || minute.busy() || indexes.busy(),
      calendar, continuous: FUTURES,
    });
    const kbars = createKbars(host, { exchangeBusy, minuteBusy: () => minute.busy() || indexes.busy() || futures.busy() });
    kbarsRef.busy = kbars.busy;
    return { ...server.commands(host), ...finlab.commands, ...exchange, ...kbars.commands, ...minute.commands, ...indexes.commands, ...futures.commands };
  }, venue: 'TWSE', otherVenues };
}

async function serve(): Promise<number> {
  const sourceKind = typeof values.source === 'string' ? values.source : 'sim';
  if (sourceKind !== 'sim' && sourceKind !== 'sinopac') { console.error(USAGE); return 2; }
  const sinopac = sourceKind === 'sinopac';
  const wrong = (sinopac ? SIM_ONLY : SINOPAC_ONLY).filter((name) => values[name] !== undefined);
  if (wrong.length) { console.error(`${USAGE}\n${sinopac ? '接永豐時不能給模擬行情的參數' : '這幾個參數只有 --source sinopac 時才能給'}：${wrong.map((n) => `--${n}`).join(' ')}`); return 2; }
  if (sinopac && values.vault === 'memory') { console.error(`${USAGE}\n接永豐時保管處只能用 platform`); return 2; }
  const clockKind = typeof values.clock === 'string' ? values.clock : 'session';
  const vault = typeof values.vault === 'string' ? values.vault : 'platform';
  if ((clockKind !== 'session' && clockKind !== 'fast' && clockKind !== 'live') || (vault !== 'platform' && vault !== 'memory')) { console.error(USAGE); return 2; }
  const speed = typeof values.speed === 'string' ? Number(values.speed) : undefined;
  const seed = typeof values.seed === 'string' ? Number(values.seed) : DEFAULT_CONFIG.seed;
  const runFor = typeof values['run-for'] === 'string' ? Number(values['run-for']) : undefined;
  const port = typeof values.port === 'string' && /^\d{1,5}$/.test(values.port) ? Number(values.port) : values.port === undefined ? DEFAULT_PORT : -1;
  if ((speed !== undefined && !(speed > 0)) || !Number.isSafeInteger(seed) || (runFor !== undefined && !(runFor > 0)) || !(port >= 0 && port <= 65535)) { console.error(USAGE); return 2; }
  const day = typeof values.day === 'string' ? values.day : undefined;
  const startAt = typeof values['start-at'] === 'string' ? values['start-at'] : undefined;
  const instruments = typeof values.instruments === 'string' ? Number(values.instruments) : DEFAULT_CONFIG.instruments;
  const subscriptionLimit = typeof values['subscription-limit'] === 'string' ? Number(values['subscription-limit']) : sinopac ? SINOPAC_SUBSCRIPTION_LIMIT : DEFAULT_CONFIG.subscriptionLimit;
  if (!Number.isSafeInteger(subscriptionLimit) || subscriptionLimit < 1 || subscriptionLimit > 1000) { console.error(USAGE); return 2; }
  const scenario = typeof values.scenario === 'string' ? values.scenario : DEFAULT_CONFIG.scenario;
  if (scenario !== 'normal' && scenario !== 'stress') { console.error(USAGE); return 2; }
  let disconnect: { at: string; seconds: number } | undefined;
  if (typeof values['sim-disconnect'] === 'string') {
    const m = /^(\d{2}:\d{2}:\d{2})\/(\d{1,5})$/.exec(values['sim-disconnect']);
    if (!m) { console.error(USAGE); return 2; }
    disconnect = { at: m[1]!, seconds: Number(m[2]) };
  }
  // 跟系統時間（一直開著的主機上試跑用）：從哪一天、幾點開始與快轉都沒有意義，寫了就是弄錯。
  if (clockKind === 'live' && (values.deployment === undefined || day !== undefined || startAt !== undefined || speed !== undefined)) { console.error(`${USAGE}\n--clock live 跟系統時間：只有 --deployment container 時才能給，也不能和 --day、--start-at、--speed 一起給`); return 2; }
  if ((day !== undefined && !isTradingDayText(day)) || !Number.isSafeInteger(instruments) || instruments < 1 || instruments > 9999) { console.error(USAGE); return 2; }
  const webRoot = typeof values['web-root'] === 'string' ? values['web-root'] : existsSync(DEFAULT_WEB_ROOT) ? DEFAULT_WEB_ROOT : undefined;

  const serveStatusDir = typeof values['serve-status-dir'] === 'string' ? values['serve-status-dir'] : undefined;
  if (serveStatusDir !== undefined && !isAbsolute(serveStatusDir)) { console.error(`${USAGE}\n--serve-status-dir 要寫完整的路徑`); return 2; }

  const operators = Array.isArray(values['operator-sid']) ? values['operator-sid'] : [];
  if (operators.some((sid) => !/^S-1-5-21(-\d{1,10}){4}$/.test(sid))) { console.error(`${USAGE}\n--operator-sid 要寫成本機或網域帳號的 SID（S-1-5-21-…）`); return 2; }

  const host = currentPlatform();
  if (operators.length && host.name !== 'windows') { console.error('--operator-sid 只在 Windows 用'); return 2; }
  const container = values.deployment !== undefined;
  if (container) {
    if (values.deployment !== 'container') { console.error(USAGE); return 2; }
    if (host.name !== 'linux') { console.error('--deployment container 只在 Linux 用'); return 2; }
    const refused = [...NOT_CONTAINER.filter((name) => values[name] !== undefined).map((name) => `--${name}`), ...(vault === 'memory' ? ['--vault memory'] : [])];
    if (refused.length) { console.error(`${USAGE}\n--deployment container 不能同時給：${refused.join(' ')}`); return 2; }
    const missing = CONTAINER_DIRS.filter((name) => { const dir = values[name]; return typeof dir !== 'string' || !isAbsolute(dir); });
    if (missing.length) { console.error(`${USAGE}\n--deployment container 要寫明這幾個資料夾的完整路徑：${missing.map((name) => `--${name}`).join(' ')}`); return 2; }
  } else {
    const alone = CONTAINER_ONLY.filter((name) => values[name] !== undefined);
    if (alone.length) { console.error(`${USAGE}\n這幾個參數只有 --deployment container 時才能給：${alone.map((name) => `--${name}`).join(' ')}`); return 2; }
  }
  const dataDir = prepareDataDir({ configured: typeof values['data-dir'] === 'string' ? values['data-dir'] : undefined, env: process.env, home: homedir(), platform: host });
  if (!dataDir.ok) {
    console.error(`資料夾不能用：${dataDir.reason}`);
    return 2;
  }
  let deployment: ContainerDeployment | undefined;
  if (container) {
    const keyDir = checkDataDir(values['vault-key-dir'] as string, host);
    if (!keyDir.ok) { console.error(`放鑰匙檔的資料夾不能用：${keyDir.reason}`); return 2; }
    // 備份、匯出資料的那一份不能順便帶走鑰匙（3.2）。
    if (inside(host, keyDir.dir, dataDir.dir) || inside(host, dataDir.dir, keyDir.dir)) { console.error('放鑰匙檔的資料夾要在 --data-dir 外面'); return 2; }
    deployment = createContainerDeployment({ dataDir: dataDir.dir, keyDir: keyDir.dir, socketDir: values['socket-dir'] as string, serveStatusDir: serveStatusDir! });
  }
  const platform = deployment?.platform ?? host;
  let clock;
  try {
    clock = sinopac || clockKind === 'live' ? createClock({ kind: 'live' }) : createClock({ kind: clockKind, ...(speed === undefined ? {} : { speed }), ...(day === undefined ? {} : { day }), ...(startAt === undefined ? {} : { startAt }) });
  } catch {
    console.error(USAGE);
    return 2;
  }
  const calendar = createCalendar(holidayTables());
  let source: MarketSource;
  if (sinopac) {
    source = sinopacSource({
      dataDir: dataDir.dir,
      platform,
      production: values['sinopac-simulation'] !== true,
      record: typeof values.record === 'string' ? values.record : undefined,
      measure: values.measure === true,
      serviceLogDir: typeof values['service-log-dir'] === 'string' ? values['service-log-dir'] : undefined,
    }, calendar);
  } else {
    source = { createAdapter: (emit) => createSimAdapter({ config: { ...DEFAULT_CONFIG, seed, instruments, scenario, subscriptionLimit, corporateActions: true, ...(disconnect ? { disconnect } : {}) }, clock, emit }), venue: 'SIM' };
  }
  const outcome = await runServer({
    dataDir: dataDir.dir,
    platform,
    clock,
    ...source,
    calendar,
    quota: subscriptionLimit,
    port,
    vault,
    signals: process,
    tailscaleCommand: typeof values.tailscale === 'string' ? values.tailscale : undefined,
    serveStatusDir,
    ...(deployment ? { deviceSocket: deployment.deviceSocket, hostSupportEnds: deployment.supportEnds, identities: [...localIdentities(dataDir.dir), ...CONTAINER_DIRS.map((name) => values[name] as string)] } : {}),
    echo: (line) => console.log(line),
    runForMs: runFor === undefined ? undefined : runFor * 1000,
    webRoot,
    operators,
    keepAwake: true,
  });
  if (!outcome.ok) return outcome.code;
  return outcome.server.done;
}
