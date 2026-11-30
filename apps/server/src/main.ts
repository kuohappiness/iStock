// 核心服務的進入點：Node 26 直接執行這個 .ts，不另外編譯（docs/tasks/skeleton.md〈共同規則〉）。
// - --self-check：自我檢查（Windows 的 CI 在乾淨的部署上跑）。
// - 沒有參數：用模擬行情跑核心服務（第 3 段）。對外的連線（WebSocket、HTTP）在第 4 段才有，這一段只在本機跑、寫 log 與資料庫。
//   --data-dir 改資料夾（改到 git 的工作樹裡就拒絕）；--clock session|fast|manual 選行情時鐘、--speed 快轉的倍數；
//   --run-for 跑幾秒之後自己正常關機（CI 與量測用）。收到 Ctrl+C（SIGINT）或 SIGTERM 時正常關機：排著的 K 棒寫完再結束。
import { homedir, hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import { selfCheck } from './self-check.ts';
import { currentPlatform } from './platform/index.ts';
import { prepareDataDir } from './storage/data-dir.ts';
import { openStorage } from './storage/storage.ts';
import { createLogger } from './core/log.ts';
import { createCalendar, holidayTables } from './core/calendar.ts';
import { createCore } from './core/core.ts';

const USAGE = '用法：node apps/server/src/main.ts [--self-check] [--data-dir <資料夾>] [--clock session|fast] [--speed <倍數>] [--seed <種子>] [--run-for <秒>]';

let values: Record<string, string | boolean | undefined>;
try {
  ({ values } = parseArgs({
    options: {
      'self-check': { type: 'boolean' },
      'data-dir': { type: 'string' },
      clock: { type: 'string' },
      speed: { type: 'string' },
      seed: { type: 'string' },
      'run-for': { type: 'string' },
    },
  }));
} catch {
  console.error(USAGE);
  process.exit(2);
}

if (values['self-check']) {
  const results = await selfCheck();
  for (const r of results) console.log(`${r.ok ? '通過' : '沒通過'}｜${r.name}｜${r.detail}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `自我檢查沒通過：${failed} 項` : `自我檢查通過：${results.length} 項`);
  process.exitCode = failed ? 1 : 0;
} else {
  await serve();
}

async function serve() {
  const clockKind = typeof values.clock === 'string' ? values.clock : 'session';
  if (clockKind !== 'session' && clockKind !== 'fast') { console.error(USAGE); process.exitCode = 2; return; }
  const speed = typeof values.speed === 'string' ? Number(values.speed) : undefined;
  const seed = typeof values.seed === 'string' ? Number(values.seed) : DEFAULT_CONFIG.seed;
  const runFor = typeof values['run-for'] === 'string' ? Number(values['run-for']) : undefined;
  if ((speed !== undefined && !(speed > 0)) || !Number.isSafeInteger(seed) || (runFor !== undefined && !(runFor > 0))) { console.error(USAGE); process.exitCode = 2; return; }

  const platform = currentPlatform();
  const dataDir = prepareDataDir({ configured: typeof values['data-dir'] === 'string' ? values['data-dir'] : undefined, env: process.env, home: homedir(), platform });
  if (!dataDir.ok) {
    console.error(`資料夾不能用：${dataDir.reason}`);
    process.exitCode = 2;
    return;
  }
  // 本機的名字照字面從 log 裡換掉（錯誤訊息裡的路徑長什麼樣子都一樣）。
  const identities = [dataDir.dir, homedir(), hostname()];
  try { identities.push(userInfo().username); } catch { /* 有的系統查不到使用者名稱：靠路徑的規則 */ }
  const log = createLogger({ dir: join(dataDir.dir, 'logs'), now: () => Date.now() * 1000, echo: (line) => console.log(line), identities });
  // 結束的訊號在開儲存之前就接好：鎖檔建好之後、核心還沒建好時收到的，記下來，儲存開好就照正常關機（鎖放掉）。
  let requested: string | undefined;
  let shutdown = (reason: string): Promise<void> | undefined => { requested ??= reason; return undefined; };
  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
  let storage;
  try {
    storage = await openStorage({ dir: dataDir.dir, log });
  } catch (error) {
    log.error('server.storage-failed', error);
    await log.close();
    process.exitCode = 1;
    return;
  }
  const clock = createClock({ kind: clockKind, ...(speed === undefined ? {} : { speed }) });
  const core = createCore({
    createAdapter: (emit) => createSimAdapter({ config: { ...DEFAULT_CONFIG, seed }, clock, emit }),
    clock,
    venue: 'SIM',
    calendar: createCalendar(holidayTables()),
    storage,
    quota: DEFAULT_CONFIG.subscriptionLimit,
    log,
    autoTick: true,
  });
  let stopping: Promise<void> | undefined;
  shutdown = (reason: string) => {
    stopping ??= (async () => {
      log.info('server.stopping', { reason });
      await core.stop();
      log.info('server.stopped', { written: core.status().storage.written });
      await log.close();
    })();
    return stopping;
  };
  if (requested !== undefined) {
    await shutdown(requested);
    return;
  }
  // 儲存的背景執行緒當掉：K 棒與自選股都寫不進去了，結束（不是 0），讓服務管理員重開。
  storage.onCrash((error) => {
    log.error('server.storage-crashed', error);
    process.exitCode = 1;
    void shutdown('storage-crashed');
  });
  try {
    await core.start();
  } catch (error) {
    // 啟動到一半就在關機（收到結束的訊號、儲存當掉）：啟動停在等儲存的那一步，失敗是關機造成的，等關機做完就好。
    if (stopping) {
      await stopping;
      return;
    }
    log.error('server.start-failed', error);
    process.exitCode = 1;
    await shutdown('start-failed');
    return;
  }
  if (stopping) {
    await stopping;
    return;
  }
  log.info('server.ready', { platform: platform.name, clock: clockKind, tradingDay: core.tradingDay });
  if (runFor !== undefined) setTimeout(() => { void shutdown('run-for'); }, runFor * 1000);
}
