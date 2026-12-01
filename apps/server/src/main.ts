// 核心服務的進入點：Node 26 直接執行這個 .ts，不另外編譯（docs/tasks/skeleton.md〈共同規則〉）。
// 這裡只讀參數、準備資料夾，伺服器本身在 server.ts（訊號、時鐘、關機的等待都能注入，測試不靠真的時間）。
// - --self-check：自我檢查（Windows 的 CI 在乾淨的部署上跑）。
// - 沒有參數：用模擬行情跑伺服器（第 3、4 段）。對裝置的 HTTP 與 WebSocket 只聽 127.0.0.1 的 --port（💡 預設 8700），
//   由 `tailscale serve` 轉進來；管理通道給同一台電腦的 istock-admin 用。
//   --data-dir 改資料夾（改到 git 的工作樹裡就拒絕）；--clock session|fast 選行情時鐘、--speed 快轉的倍數；
//   --run-for 跑幾秒之後自己正常關機（CI 與量測用）；--tailscale 換掉查 Funnel 用的 tailscale 指令（測試用假的）；
//   --vault memory 用只放在記憶體的保管處（只開模擬行情時才准）。收到 Ctrl+C（SIGINT）或 SIGTERM 時正常關機。
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import { selfCheck } from './self-check.ts';
import { currentPlatform } from './platform/index.ts';
import { prepareDataDir } from './storage/data-dir.ts';
import { createCalendar, holidayTables } from './core/calendar.ts';
import { runServer } from './server.ts';

export const DEFAULT_PORT = 8700;
const USAGE = '用法：node apps/server/src/main.ts [--self-check] [--data-dir <資料夾>] [--port <埠>] [--clock session|fast] [--speed <倍數>] [--seed <種子>] [--run-for <秒>] [--vault platform|memory] [--tailscale <指令>]';

let values: Record<string, string | boolean | undefined>;
try {
  ({ values } = parseArgs({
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
  process.exitCode = await serve();
}

async function serve(): Promise<number> {
  const clockKind = typeof values.clock === 'string' ? values.clock : 'session';
  const vault = typeof values.vault === 'string' ? values.vault : 'platform';
  if ((clockKind !== 'session' && clockKind !== 'fast') || (vault !== 'platform' && vault !== 'memory')) { console.error(USAGE); return 2; }
  const speed = typeof values.speed === 'string' ? Number(values.speed) : undefined;
  const seed = typeof values.seed === 'string' ? Number(values.seed) : DEFAULT_CONFIG.seed;
  const runFor = typeof values['run-for'] === 'string' ? Number(values['run-for']) : undefined;
  const port = typeof values.port === 'string' && /^\d{1,5}$/.test(values.port) ? Number(values.port) : values.port === undefined ? DEFAULT_PORT : -1;
  if ((speed !== undefined && !(speed > 0)) || !Number.isSafeInteger(seed) || (runFor !== undefined && !(runFor > 0)) || !(port >= 0 && port <= 65535)) { console.error(USAGE); return 2; }

  const platform = currentPlatform();
  const dataDir = prepareDataDir({ configured: typeof values['data-dir'] === 'string' ? values['data-dir'] : undefined, env: process.env, home: homedir(), platform });
  if (!dataDir.ok) {
    console.error(`資料夾不能用：${dataDir.reason}`);
    return 2;
  }
  const clock = createClock({ kind: clockKind, ...(speed === undefined ? {} : { speed }) });
  const outcome = await runServer({
    dataDir: dataDir.dir,
    platform,
    clock,
    createAdapter: (emit) => createSimAdapter({ config: { ...DEFAULT_CONFIG, seed }, clock, emit }),
    venue: 'SIM',
    calendar: createCalendar(holidayTables()),
    quota: DEFAULT_CONFIG.subscriptionLimit,
    port,
    vault,
    signals: process,
    tailscaleCommand: typeof values.tailscale === 'string' ? values.tailscale : undefined,
    echo: (line) => console.log(line),
    runForMs: runFor === undefined ? undefined : runFor * 1000,
  });
  if (!outcome.ok) return outcome.code;
  return outcome.server.done;
}
