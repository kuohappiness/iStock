// 管理 `shioaji` 程序（docs/tasks/skeleton.md 6a 第 4 點、6-4；D-004 第 2 點）。
// - 每次啟動前核對程式的雜湊（6-5）；工作資料夾或任何一層上層資料夾有 `.env` 就不啟動（它會往上找、讀第一個找到的 `.env`）。
// - 啟動參數：`server start --auth --no-open`；只聽 127.0.0.1 的指定埠（不是 8080），用 SJ_HTTP_ADDR 給。
// - 環境變數一個一個列出來給，不繼承伺服器的（buildEnv）：這個程式還認得 CORS、公開的 HTTPS 憑證、代理伺服器、憑證檔、
//   Unix socket、AI 代理之類的設定，有幾項找不到時還會改讀 BIND_ADDR、ENABLE_CORS 這種很常見的名稱（〈平台事實〉），
//   電腦上剛好有設就會被打開。金鑰只在這個子程序的環境變數裡，不寫進檔案、參數與 log。
// - 當掉時重啟：💡 從 5 秒起每次加倍，一天（系統時鐘的台北日期）最多 5 次（永豐有登入次數與連線數的限制）；超過就停下、狀態寫出來，
//   之後每 10 分鐘看一次日期，到了隔天自己再啟動（伺服器不用重開）。次數存在狀態檔，伺服器重開也照算。
// - 伺服器啟動時清掉上一次留下來的：狀態檔記著程序編號、啟動時間與程式的路徑，三個都和現在那個編號的程序對得上才結束它，
//   編號被別的程式重用時不會殺錯。剛開好、啟動時間還沒查到就被強制結束的，只比編號與路徑（cleanupStale）。
// - 子程序的輸出不存、不寫 log、不轉給任何地方：6b 的哨兵測試看到它的標準錯誤會印出金鑰的前 10 個字（〈平台事實〉）。
//   只在記憶體裡一行一行比對，抽出「為什麼結束」的種類（登入、網路、埠、權限、當掉）與全大寫加底線的錯誤代碼
//   （金鑰沒有底線；和金鑰重疊的代碼也丟掉），連同結束代碼放進狀態與 log（第 8 段握手：不然看不出為什麼一直結束）。
// - restart()：使用者用 istock-admin 要求時，把今天的重啟次數歸零、馬上再啟動（例如金鑰生效了）。
// - recycle()：行情停了、重開 SSE 也救不回來時（docs/tasks/stale-feed.md 3.5），或換日後參考價還是前一天時（核心的 relogin）
//   結束正在跑的那一個，照「當掉」的路重啟，
//   算進一天的重啟次數（次數不歸零）。自己另有上限：一天 RECYCLES_PER_DAY 次、間隔 RECYCLE_GAP_MS，記在狀態檔（伺服器重開也照算）；
//   今天的重啟只剩最後一次時不做（留給真的當掉，不讓救行情的動作把 shioaji 關到隔天）。
// - 下單鎖（docs/tasks/skeleton.md〈里程碑的回顧與安全檢查〉改善 3）：打開官方的 Agent Harness（SJ_AGENT_HARNESS=all），密鑰走
//   one_shot_ipc：每次啟動在記憶體產生 32 個隨機位元組，經標準輸入交給 shioaji 後就丟掉，不存、不進環境變數與 log。
//   Linux 的標準輸入要是 FIFO（platform 的 oneShotStdin），密鑰在 shioaji 啟動之前就放好了；放不進去就不啟動，照當掉的路過一會兒再試。
//   下單、改單、刪單與切換這個鎖的請求都要用這把密鑰簽的一次性許可，沒有人簽得出來，所以這個 shioaji 應該收不了任何下單（待基準機確認）；
//   行情、推播、查詢不受影響（官方 references/AGENT_HARNESS.md〈Protected operations〉）。
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { verifyBinary } from './binary.ts';
import type { ShioajiPin } from './pins.ts';
import type { ProcessInfo, SinopacPlatform } from './platform/types.ts';

export const SHIOAJI_ARGS: readonly string[] = ['server', 'start', '--auth', '--no-open'];

/**
 * `shioaji` 從工作資料夾一路往上找 `.env`、讀第一個找到的（1.8.0 的 Linux 版重現過：上兩層的 `.env` 也會讀進去；
 * 已經給的環境變數不會被蓋掉，沒給的都塞得進去，例如代理與憑證）。回第一個找到的路徑，沒有就是 undefined。
 */
export function findDotEnv(workDir: string): string | undefined {
  for (let dir = resolve(workDir); ; dir = dirname(dir)) {
    const file = join(dir, '.env');
    if (existsSync(file)) return file;
    if (dirname(dir) === dir) return undefined;
  }
}
const DEFAULT_PORT = 8080;
const FIRST_BACKOFF_MS = 5_000;
const MAX_RESTARTS_PER_DAY = 5;
/**
 * 伺服器每次啟動（start）也是一次 shioaji 登入：伺服器一直當掉重開（WinSW 失敗後 10 秒重開、沒有上限）時，
 * 一天最多啟動這麼多次，超過就停到隔天或使用者跑 source-restart（永豐一天的登入有上限、反覆登入可能被停用；補審 N4）。
 */
const MAX_STARTS_PER_DAY = 20;
/**
 * 💡 結束正在跑的那一個、重新登入：一天最多幾次、兩次至少隔多久。換日後參考價還是前一天時的重新登入（核心的 relogin，
 * 大約每個交易日 1 次，docs/tasks/skeleton.md 3a 第 8 點）加行情停了時自動重啟 2 次（docs/tasks/stale-feed.md 3.5）。
 */
export const RECYCLES_PER_DAY = 3;
export const RECYCLE_GAP_MS = 10 * 60_000;
const DAY_CHECK_MS = 10 * 60_000;

export interface ShioajiCredentials {
  apiKey: string;
  secretKey: string;
}

export interface ShioajiEnvOptions {
  port: number;
  credentials: ShioajiCredentials;
  /** 骨架接行情用正式模式（第 8 段）；測試與開發用模擬模式。 */
  production: boolean;
  /** 它的登入暫存、商品資料（只有伺服器的帳號讀得到的資料夾）。 */
  homeDir: string;
  logDir: string;
  /** Windows 執行程式需要的最少幾項（平台給）。 */
  platformEnv: Readonly<Record<string, string>>;
}

/**
 * 子程序自己的 log 記哪些：只留警告以上；行情、歷史 K、帳務與它的 HTTP 那幾塊整個關掉，只留登入、連線與啟動的。
 * 那幾塊訂不到、查不到時會寫出是哪一檔，而庫存那幾檔也是這樣訂的：寫了代號就等於寫了持有哪幾檔（docs/tasks/accounting.md AC-3-4）。
 * 1.8.1 用假金鑰實際跑過（2026-12-30）：照模組分開寫的有效，畫面與 log 檔都照這個，登入失敗那幾行還在（classifyLine 靠它）。
 */
export const LOG_FILTER = 'warn,shioaji::api=off,shioaji::api::api_v1::auth=warn,shioaji::api::session=warn,shioaji::api::token_pool=warn,shioaji::server=off,shioaji::datastore=off';

/** 子程序的環境變數：就是這幾個，不繼承伺服器的（6-4）。 */
export function buildEnv(options: ShioajiEnvOptions): Record<string, string> {
  if (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65_535 || options.port === DEFAULT_PORT) {
    throw new Error('shioaji 的埠要是 1～65535、而且不是 8080');
  }
  return {
    ...options.platformEnv,
    SJ_API_KEY: options.credentials.apiKey,
    SJ_SEC_KEY: options.credentials.secretKey,
    SJ_HTTP_ADDR: `127.0.0.1:${options.port}`,
    SJ_HTTP_AUTH: 'true',
    SJ_HTTP_CORS: 'false',
    SJ_PRODUCTION: options.production ? 'true' : 'false',
    SJ_LOG_DIR: options.logDir,
    SJ_HOME_PATH: options.homeDir,
    // 官方只認 off、production、all（Sinotrade/Shioaji 的 references/AGENT_HARNESS.md〈Effective modes〉）；寫 'false' 會一啟動就結束（8-1 實測）。
    // all：模擬與正式都鎖住下單（檔頭〈下單鎖〉）。密鑰不放環境變數（同一個帳號的程式讀得到），走標準輸入（harnessBootstrap()）。
    SJ_AGENT_HARNESS: 'all',
    SJ_AGENT_HARNESS_BOOTSTRAP: 'one_shot_ipc',
    // 只留警告以上：SJ_HTTP_LOG=false 從 1.7.2 起沒有作用，info 的 log 一天可以長到約 100 MB（待握手時驗）。
    RUST_LOG: LOG_FILTER,
    // 關掉它自己的 K 線暫存（預設開著）：每查一檔一天就在工作資料夾的 .shioaji-data 多一個小檔、從不清掉，全市場 1 分 K 收了兩週就有
    // 34.7 萬個（docs/tasks/kbar-cache.md）。iStock 查到的自己存在 market.sqlite，不讀那一份。只認 false、off、0；其他的字都算開著。
    SJ_DATASTORE_ENABLED: 'false',
  };
}

/**
 * 下單鎖的密鑰交給 shioaji 的格式（官方 AGENT_HARNESS.md：繼承的匿名標準輸入管道，`SJAHIPC1` 加 64 個十六進位字，接著 EOF，
 * 5 秒內給完）。每次呼叫都是新的隨機值；呼叫的人寫進管道就丟掉。
 */
export function harnessBootstrap(): string {
  return `SJAHIPC1${randomBytes(32).toString('hex')}`;
}

/** 程序結束時抽出來的：結束代碼、輸出裡出現過的種類與錯誤代碼（不含原文）。 */
export interface ExitInfo {
  code: number | null;
  signal: string | null;
  kinds: string[];
  codes: string[];
}

export type ShioajiState =
  | { kind: 'stopped' }
  | { kind: 'starting' }
  | { kind: 'running'; pid: number }
  | { kind: 'restarting'; inMs: number; restartsToday: number; lastExit?: ExitInfo }
  | { kind: 'failed'; reason: 'binaryHash' | 'envFile' | 'tooManyRestarts' | 'tooManyStarts' | 'spawn'; lastExit?: ExitInfo };

/**
 * 下單鎖的密鑰出問題（格式、管道種類、逾時）的那一行：訊息裡有 secret 字樣，會被當成金鑰錯（login）。
 * 這種行算 harness、不算 login，其他種類照算（審查 F4、第 2 輪 N4）。
 */
const HARNESS_LINE = /agent.?harness|SJAHIPC/i;
/** 輸出的一行屬於哪幾種（看意思的關鍵字；不存原文）。 */
const KINDS: readonly [string, RegExp][] = [
  ['login', /login|log in|unauthori[sz]ed|forbidden|\b40[13]\b|api.?key|secret|credential|token|sign/i],
  ['network', /connect|timed? ?out|dns|resolve|network|unreachable|refused|tls|certificate|proxy/i],
  ['port', /address already in use|already in use|\bbind\b|10048/i],
  ['permission', /permission denied|access is denied|eacces|eperm/i],
  ['crash', /panic|panicked|stack overflow|segmentation/i],
];
const CODE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;
const MAX_CODES = 8;
const MAX_LINE = 4096;

/** 一行輸出抽出種類與代碼，加進 info（secrets 裡有的片段不收）。 */
export function classifyLine(line: string, secrets: readonly string[], info: { kinds: Set<string>; codes: Set<string> }): void {
  let matched = false;
  const harness = HARNESS_LINE.test(line);
  if (harness) { info.kinds.add('harness'); matched = true; }
  for (const [kind, re] of KINDS) if (re.test(line) && !(harness && kind === 'login')) { info.kinds.add(kind); matched = true; }
  if (!matched && /error|fail|fatal/i.test(line)) info.kinds.add('other');
  for (const m of line.matchAll(CODE)) {
    const code = m[0];
    if (code.length > 40 || info.codes.size >= MAX_CODES) continue;
    if (secrets.some((s) => s && (s.includes(code) || code.includes(s)))) continue;
    info.codes.add(code);
  }
}

interface StateFile {
  pid?: number;
  startedAt?: string;
  path?: string;
  /** 重啟的次數算在哪一天（系統時鐘的台北日期）。 */
  day?: string;
  restarts?: number;
  /** 這一天伺服器啟動 shioaji 幾次（不含當掉後的重啟）。 */
  starts?: number;
  /** 這一天行情停了自動重啟幾次、上一次的時間（毫秒）。 */
  recycles?: number;
  recycledAt?: number;
}

/** 核對程式的雜湊、開程式、等它登入、關掉與登出。 */
export type LaunchStep = 'verify' | 'spawn' | 'login' | 'close';

export interface ShioajiProcessOptions {
  pin: ShioajiPin;
  binaryPath: string;
  /** 工作資料夾（程式資料夾裡，沒有 `.env`）。 */
  workDir: string;
  /** 記程序編號、啟動時間、路徑與今天重啟幾次的檔。 */
  stateFile: string;
  env: ShioajiEnvOptions;
  platform: Pick<SinopacPlatform, 'processInfo' | 'kill' | 'oneShotStdin' | 'privateDir'>;
  /** 系統時鐘的台北日期（YYYY-MM-DD）：一天最多重啟幾次照這個算。 */
  today(): string;
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
  /** 測試換掉；預設是 node:child_process 的 spawn。 */
  spawn?: (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  onState?(state: ShioajiState): void;
  /** 接下來要做哪一步：開程式、開好了等它登入（量主執行緒停在哪一步用；核對雜湊與關掉由開的人說）。 */
  onStep?(step: LaunchStep): void;
  log?: { info(event: string, fields?: Record<string, unknown>): void; warn(event: string, fields?: Record<string, unknown>): void };
}

const readStateFile = (path: string): StateFile => {
  try { return JSON.parse(readFileSync(path, 'utf8')) as StateFile; } catch { return {}; }
};
const writeStateFile = (path: string, value: StateFile): void => {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  writeFileSync(temp, JSON.stringify(value));
  renameSync(temp, path);
};

/** 同一個檔嗎：大小寫、短檔名、連結不同的寫法算一樣。 */
const samePath = (a: string, b: string): boolean => {
  const real = (path: string) => { try { return realpathSync.native(path).toLowerCase(); } catch { return path.toLowerCase(); } };
  return a === b || real(a) === real(b);
};

/**
 * 清掉上一次留下來的程序：編號、啟動時間、程式的路徑三個都對得上才結束它。帳務的那一支平常不跑，伺服器啟動時單獨叫這個。
 * 啟動時間是空的：剛開好、還沒查到就被強制結束的。那時看編號與路徑：那支程式在伺服器自己的資料夾裡，別的程式不會從那裡跑。
 */
export async function cleanupStale(stateFile: string, platform: Pick<SinopacPlatform, 'processInfo' | 'kill'>, log?: ShioajiProcessOptions['log']): Promise<void> {
  const saved = readStateFile(stateFile);
  if (saved.pid === undefined || saved.startedAt === undefined || saved.path === undefined) return;
  const live: ProcessInfo | undefined = await platform.processInfo(saved.pid);
  // 查的時候可能已經換了一支、啟動時間剛補上、或別的次數改過：照現在的檔比、照現在的檔改。
  const { pid, startedAt = '', path = '', ...rest } = readStateFile(stateFile);
  if (pid !== saved.pid) return;
  if (live && (startedAt === '' ? samePath(live.path, path) : live.startedAt === startedAt && live.path === path)) {
    platform.kill(saved.pid);
    log?.info('sinopac.stale-killed');
  } else if (live) {
    log?.warn('sinopac.stale-mismatch');
  }
  writeStateFile(stateFile, rest);
}

export interface ShioajiProcess {
  /** 清掉上一次留下來的、核對雜湊、啟動。沒有留下來的，叫的當下就啟動好了。 */
  start(): Promise<void>;
  /** 結束它（不再重啟），清掉狀態檔的程序編號。 */
  stop(): Promise<void>;
  /** 今天的重啟次數歸零，沒在跑就馬上啟動（使用者要求時）。 */
  restart(): void;
  /**
   * 結束正在跑的那一個，照當掉的路重啟（算一次重啟）；沒在跑、到了上限或間隔還沒到回 false。nowMs 是系統時鐘（毫秒）。
   * keep：今天的次數要留下幾次給別的用。
   */
  recycle(nowMs: number, keep?: number): boolean;
  readonly state: ShioajiState;
}

export function createShioajiProcess(options: ShioajiProcessOptions): ShioajiProcess {
  const timers = options.timers ?? {
    setTimeout: (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
    clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const spawn = options.spawn ?? nodeSpawn;
  let state: ShioajiState = { kind: 'stopped' };
  let child: ChildProcess | undefined;
  let restartTimer: unknown;
  let stopping = false;
  /** start() 正在清上一次留下來的：清完它自己會啟動。 */
  let cleaning = false;
  /** 第幾次 start：清的時候停了又開，前一次的不再往下做。 */
  let turn = 0;
  let output = { kinds: new Set<string>(), codes: new Set<string>() };
  let lastExit: ExitInfo | undefined;
  const secrets = () => [options.env.credentials.apiKey, options.env.credentials.secretKey];

  const setState = (next: ShioajiState) => { state = next; options.onState?.(next); };

  const readState = (): StateFile => readStateFile(options.stateFile);
  const writeState = (value: StateFile) => writeStateFile(options.stateFile, value);

  const launch = () => {
    if (stopping) return;
    if (!verifyBinary(options.binaryPath, options.pin)) { setState({ kind: 'failed', reason: 'binaryHash' }); return; }
    if (findDotEnv(options.workDir)) { setState({ kind: 'failed', reason: 'envFile' }); return; }
    setState({ kind: 'starting' });
    options.onStep?.('spawn');
    let stdin: { fd: number; close(): void } | undefined;
    try {
      stdin = options.platform.oneShotStdin?.(harnessBootstrap(), dirname(options.stateFile));
    } catch (error) {
      // 只記代碼：訊息帶路徑。沒有登入，但照樣算一次重啟，不會一直試。
      options.log?.warn('sinopac.harness-stdin-failed', { code: (error as { code?: unknown } | undefined)?.code });
      output = { kinds: new Set(['harness']), codes: new Set(['HARNESS_STDIN']) };
      onExit(null, null);
      return;
    }
    let proc: ChildProcess;
    try {
      proc = spawn(options.binaryPath, SHIOAJI_ARGS, { cwd: options.workDir, env: buildEnv(options.env), stdio: [stdin?.fd ?? 'pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch {
      setState({ kind: 'failed', reason: 'spawn' });
      return;
    } finally {
      stdin?.close();
    }
    child = proc;
    // 下單鎖的密鑰（用管道的平台；用 FIFO 的上面已經放好了，這裡沒有 stdin）：寫進標準輸入就關掉（EOF），這裡不留。寫不進去（程序已經結束）時 shioaji 自己會因為沒拿到而結束，照當掉的路走。
    if (proc.stdin) {
      proc.stdin.on('error', () => {});
      proc.stdin.end(harnessBootstrap());
    }
    output = { kinds: new Set(), codes: new Set() };
    const seen = output;
    for (const stream of [proc.stdout, proc.stderr]) {
      if (!stream) continue;
      let carry = '';
      stream.on('data', (chunk: Buffer) => {
        const lines = (carry + chunk.toString('utf8')).split(/\r?\n/);
        carry = (lines.pop() ?? '').slice(-MAX_LINE);
        for (const line of lines) classifyLine(line.slice(0, MAX_LINE), secrets(), seen);
      });
      stream.on('end', () => { if (carry) classifyLine(carry, secrets(), seen); carry = ''; });
      stream.on('error', () => {});
    }
    proc.once('error', () => { if (child === proc) onExit(null, null); });
    // 'close' 在輸出都讀完之後才來（'exit' 可能比最後一段輸出早到），種類才收得全。
    proc.once('close', (code: number | null, signal: string | null) => { if (child === proc) onExit(code, signal); });
    const pid = proc.pid;
    if (pid === undefined) return;
    // 編號馬上存：伺服器這時被強制結束，下次也清得到。啟動時間晚一點查到才補上。
    writeState({ ...readState(), pid, startedAt: '', path: options.binaryPath });
    options.onStep?.('login');
    setState({ kind: 'running', pid });
    options.platform.processInfo(pid).then((info) => {
      // 已經結束、停下、換了一支的，狀態檔裡不是這個編號。
      const saved = readState();
      if (info && saved.pid === pid) writeState({ ...saved, startedAt: info.startedAt, path: info.path });
    }).catch((error: unknown) => { options.log?.warn('sinopac.process-info-failed', { code: (error as { code?: unknown } | undefined)?.code }); });
  };

  /** 每 10 分鐘看一次日期，隔天自己再啟動（伺服器沒重開時）。 */
  const waitForNextDay = (day: string) => {
    restartTimer = timers.setTimeout(() => {
      restartTimer = undefined;
      if (stopping) return;
      if (options.today() !== day) {
        options.log?.info('sinopac.new-day-restart');
        launch();
        return;
      }
      waitForNextDay(day);
    }, DAY_CHECK_MS);
  };
  /** 今天的次數（換了一天就從 0 算）。 */
  const todayCounts = (saved: StateFile, day: string) => (saved.day === day ? { restarts: saved.restarts ?? 0, starts: saved.starts ?? 0 } : { restarts: 0, starts: 0 });
  /** 同一天的自動重啟紀錄（換了一天就不帶）。 */
  const todayRecycles = (saved: StateFile, day: string): Pick<StateFile, 'recycles' | 'recycledAt'> => (saved.day === day && saved.recycles !== undefined ? { recycles: saved.recycles, ...(saved.recycledAt === undefined ? {} : { recycledAt: saved.recycledAt }) } : {});

  const onExit = (code: number | null, signal: string | null) => {
    child = undefined;
    lastExit = { code: typeof code === 'number' ? code : null, signal: typeof signal === 'string' ? signal : null, kinds: [...output.kinds].sort(), codes: [...output.codes].sort() };
    if (stopping) return;
    const saved = readState();
    const day = options.today();
    const { restarts, starts } = todayCounts(saved, day);
    if (restarts >= MAX_RESTARTS_PER_DAY) {
      options.log?.warn('sinopac.restart-limit', { restarts, exitCode: lastExit.code, kinds: lastExit.kinds, codes: lastExit.codes });
      writeState({ day, restarts, starts, ...todayRecycles(saved, day) });
      setState({ kind: 'failed', reason: 'tooManyRestarts', lastExit });
      waitForNextDay(day);
      return;
    }
    const inMs = FIRST_BACKOFF_MS * 2 ** restarts;
    writeState({ day, restarts: restarts + 1, starts, ...todayRecycles(saved, day) });
    options.log?.warn('sinopac.exited', { restartInMs: inMs, restartsToday: restarts + 1, exitCode: lastExit.code, kinds: lastExit.kinds, codes: lastExit.codes });
    setState({ kind: 'restarting', inMs, restartsToday: restarts + 1, lastExit });
    restartTimer = timers.setTimeout(() => { restartTimer = undefined; launch(); }, inMs);
  };

  return {
    async start() {
      stopping = false;
      const mine = ++turn;
      // shioaji 自己不建這幾個資料夾（暫存資料夾在 Windows 指到 homeDir\\temp）：沒有的話一啟動就可能結束（backlog ⑤）。
      for (const dir of [options.workDir, options.env.homeDir, join(options.env.homeDir, 'temp'), options.env.logDir]) mkdirSync(dir, { recursive: true });
      options.platform.privateDir?.(options.env.homeDir);
      cleaning = readState().pid !== undefined;
      if (cleaning) {
        try { await cleanupStale(options.stateFile, options.platform, options.log); } finally { if (mine === turn) cleaning = false; }
        if (mine !== turn || stopping) return;
      }
      const saved = readState();
      const day = options.today();
      const counts = todayCounts(saved, day);
      if (counts.starts >= MAX_STARTS_PER_DAY) {
        options.log?.warn('sinopac.start-limit', { starts: counts.starts });
        setState({ kind: 'failed', reason: 'tooManyStarts' });
        waitForNextDay(day);
        return;
      }
      const { recycles: _rc, recycledAt: _ra, ...kept } = saved;
      writeState({ ...kept, day, restarts: counts.restarts, starts: counts.starts + 1, ...todayRecycles(saved, day) });
      launch();
    },
    async stop() {
      stopping = true;
      if (restartTimer !== undefined) timers.clearTimeout(restartTimer);
      const proc = child;
      child = undefined;
      let exitedInTime = true;
      if (proc && proc.exitCode === null && proc.pid !== undefined) {
        let wait: ReturnType<typeof setTimeout> | undefined;
        const exited = new Promise<boolean>((resolve) => proc.once('exit', () => resolve(true)));
        options.platform.kill(proc.pid);
        exitedInTime = await Promise.race([exited, new Promise<boolean>((resolve) => { wait = setTimeout(() => resolve(false), 5_000); })]);
        // 保底的計時取消：不然關機時 Node 要多等 5 秒才結束（補審 N9）。
        clearTimeout(wait);
      }
      // 5 秒內沒結束、或上一次留下來的還沒清完：紀錄留著，下次啟動時照 pid、啟動時間、路徑找到它清掉。
      const { pid: _pid, startedAt: _s, path: _p, ...rest } = readState();
      if (exitedInTime && !cleaning && existsSync(options.stateFile)) writeState(rest);
      setState({ kind: 'stopped' });
    },
    restart() {
      stopping = false;
      if (restartTimer !== undefined) { timers.clearTimeout(restartTimer); restartTimer = undefined; }
      const saved = readState();
      const { restarts: _r, starts: _s, recycles: _rc, recycledAt: _ra, ...rest } = saved;
      const day = options.today();
      writeState({ ...rest, day, restarts: 0, starts: 0, ...todayRecycles(saved, day) });
      options.log?.info('sinopac.restart-requested');
      if (!child && !cleaning) launch();
    },
    recycle(nowMs, keep = 0) {
      const proc = child;
      if (stopping || !proc || proc.exitCode !== null || proc.pid === undefined) return false;
      const saved = readState();
      const day = options.today();
      const { restarts } = todayCounts(saved, day);
      const { recycles = 0, recycledAt } = todayRecycles(saved, day);
      if (restarts >= MAX_RESTARTS_PER_DAY - 1 || recycles >= RECYCLES_PER_DAY - keep || (recycledAt !== undefined && nowMs - recycledAt < RECYCLE_GAP_MS)) return false;
      writeState({ ...saved, day, restarts, starts: todayCounts(saved, day).starts, recycles: recycles + 1, recycledAt: nowMs });
      options.log?.warn('sinopac.recycle', { recyclesToday: recycles + 1 });
      options.platform.kill(proc.pid);
      return true;
    },
    get state() { return state; },
  };
}

/** 狀態檔（測試與管理工具讀）。 */
export function removeStateFile(path: string): void { rmSync(path, { force: true }); }
