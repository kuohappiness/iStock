// 管家（docs/tasks/linux-host.md 3.3）：伺服器的上層，容器一啟動就在。裝好這一版、開關伺服器、停乾淨、記得上次是開還是關。
// 由 compose 檔裡寫死的啟動程式（installer/linux/start/pid1.sh）開起來，不能自己單獨跑。
// 結束代碼：0 是照停止的訊號停好了；1 是有清不掉的程序或出錯，讓整個容器重開。
import { mkdirSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import module from 'node:module';
import { join } from 'node:path';
import { askBarTimes } from './ask-server.ts';
import { waitForClock } from './clock.ts';
import { CONTROL_SOCKET, listenControl } from './control.ts';
import { createDiary, keepDiary } from './diary.ts';
import { writeAtomic } from './files.ts';
import { BUILD_LIMIT_MS, isReady, prepareVersion } from './install.ts';
import { bootId, readLaunch, writeLaunch } from './launch.ts';
import type { Launch } from './launch.ts';
import { layoutArgs, parseLayout, versionDir } from './layout.ts';
import type { Layout } from './layout.ts';
import { NODE_FLAGS } from '../../../memory-settings.ts';
import { prepareUntilReady } from './prepare.ts';
import { strayProcesses } from './processes.ts';
import { TIMES } from './supervisor.ts';
import { linuxMeasure } from '../measure.ts';
import { createSwitch } from './switch.ts';
import { beforeTrial, notCounted, PROVE, watchTrial } from './trial.ts';
import { createUpdater, finishRollback } from './updater.ts';

/** 容器自己開起來時先等這麼久才開伺服器（ISTOCK_BOOT_WAIT 秒數可以改）：另一台可能正在用，讓它有時間說。 */
const BOOT_WAIT_SECONDS = 90;

const log = (text: string) => { console.log(`[管家] ${new Date().toLocaleString('sv-SE')} ${text}`); };

/** 伺服器轉好的程式存在哪裡：和程式同一個儲存區，不和資料放在一起。 */
const serverCache = (layout: Layout) => join(layout.app, 'cache', 'server');

/** 伺服器的參數。source 是 sinopac 時伺服器照樣開，但下單鎖在這台主機驗過之前不啟動來源、不收金鑰（../key-gate.ts）。 */
export function serverArgs(layout: Layout, source: string | undefined): string[] {
  if (source !== 'sim' && source !== 'sinopac') throw new Error('ISTOCK_SOURCE 只能是 sim（模擬行情）或 sinopac（真的行情）');
  const src = join(versionDir(layout), 'apps/server/src');
  return [
    // 省記憶體的兩個設定，和 Windows 的服務一樣（memory-settings.ts、compile-cache-rules.cjs）。
    ...NODE_FLAGS, '--require', join(src, 'compile-cache-preload.cjs'), join(src, 'main.ts'), '--deployment', 'container',
    '--data-dir', layout.data, '--vault-key-dir', layout.keys, '--socket-dir', layout.sockets, '--serve-status-dir', layout.serveStatus,
    // 模擬行情也跟著真的時間走：重開之後時鐘不會往回，也會真的跨過換日。
    ...(source === 'sinopac' ? ['--source', 'sinopac'] : ['--source', 'sim', '--clock', 'live', '--instruments', '2800', '--subscription-limit', '200']),
    '--compile-cache-dir', serverCache(layout),
  ];
}

/** 真的問伺服器一次；回什麼都算有在服務（沒帶對的網址是 421）。只連上不算：程式停住時 socket 也連得上。 */
function answering(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const asked = request({ socketPath: path, path: '/', timeout: 3000 }, (response) => { response.destroy(); resolve(true); });
    asked.once('error', () => resolve(false));
    asked.once('timeout', () => { asked.destroy(); resolve(false); });
    asked.end();
  });
}

/** 終端機用的短指令：`./istock status`。每次啟動重寫，指到現在這一版。 */
function writeCommand(layout: Layout): void {
  const quoted = [join(versionDir(layout), 'apps/server/src/platform/linux/manager/cli.ts'), ...layoutArgs(layout)].map((part) => `'${part.replaceAll("'", "'\\''")}'`).join(' ');
  writeAtomic(join(layout.app, 'istock'), `#!/bin/sh\nexec node ${quoted} -- "$@"\n`, 0o700);
}

async function main(): Promise<void> {
  // 管家會清掉第一個程序底下別的程序：只有在自己的容器裡、由啟動程式開起來時才可以。
  if (process.ppid !== 1 || process.platform !== 'linux') throw new Error('管家只能由容器的啟動程式開起來');
  const { layout } = parseLayout(process.argv.slice(2));
  const dir = versionDir(layout);
  const args = serverArgs(layout, process.env.ISTOCK_SOURCE);
  let ready = isReady(dir);
  const ending = new AbortController();
  const env = (name: string) => { const value = process.env[name]; if (!value) throw new Error(`少了環境變數 ${name}`); return value; };
  const github = { api: env('ISTOCK_API'), tar: env('ISTOCK_TAR'), ref: env('ISTOCK_REF') };
  const bootWait = Number(process.env.ISTOCK_BOOT_WAIT ?? BOOT_WAIT_SECONDS);
  if (!(bootWait >= 0 && bootWait <= 3600)) throw new Error('ISTOCK_BOOT_WAIT 要是秒數');
  const launchFile = join(layout.app, 'launch.json');
  let launch = readLaunch(launchFile);
  /** 空間滿了：先刪掉可以重做的再寫一次。 */
  const makingRoom = (work: () => void) => { try { work(); } catch { rmSync(join(layout.app, 'cache'), { recursive: true, force: true }); work(); } };
  const save = (next: Launch) => { makingRoom(() => { writeLaunch(launchFile, next); }); launch = next; };
  // 換版重開的不用等、不用再對時鐘：同一次開機裡，剛剛還在跑。
  const justSwapped = launch?.boot !== undefined && launch.boot === bootId();

  const launchState = { get: () => launch, save };
  // 啟動程式每開一次就加一：是 0 表示它不認得這個檔，開不好的新版不會換回來。
  if (launch?.trial === 0) log('installer/linux/compose.yml 太舊，新版開不好時換不回來：重新上傳一次');
  /** 剛換回上一版、資料還沒還原好：不開伺服器。 */
  let restoring = launch?.rolledBack !== undefined;
  let problem: string | undefined;

  // 只是比較慢，不擋：空間滿了也要能還原、能更新。
  try { mkdirSync(serverCache(layout), { recursive: true }); } catch { log('建不了放快取的資料夾'); }

  const healthy = () => answering(join(layout.sockets, 'server.sock'));
  const power = createSwitch({
    // 管家自己那一份轉好的程式（pid1.sh 設的）不給伺服器：它只收參數給的位置。
    file: process.execPath, args, cwd: dir, env: { ...process.env, NODE_COMPILE_CACHE: undefined }, log, ...TIMES,
    healthy,
    strays: () => strayProcesses(new Set(power.server.pid === undefined ? [] : [power.server.pid])),
    wantFile: join(layout.app, 'desired.json'), ready: () => ready && !restoring, exit: (code) => { process.exit(code); },
    clockReady: (signal) => waitForClock({ dataDir: layout.data, log }, signal),
    // 還沒確定開得好的新版要開伺服器了：先記，管家在這時候壞掉才換得回來。
    beforeStart: () => { const next = launch && beforeTrial(launch, bootId()); if (next) save(next); },
  });

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (ending.signal.aborted) return;
      ending.abort(new Error('要結束了'));
      log('容器要停了');
      // 記不進去（空間滿了）也要停好。
      try { if (launch?.trial) save(notCounted(launch)); } catch { log('記不進去：這一次會算成新版沒開好'); }
      void power.end();
    });
  }
  // 太久沒說開好（pid1.sh 的 watch）：算它開不好，不是使用者要停。
  process.on('SIGUSR2', () => {
    if (ending.signal.aborted) return;
    ending.abort(new Error('太久沒有開好'));
    void power.giveUp();
  });

  const install = (at: string, commit: string) => prepareVersion({ dir: at, commit, ask: layout.ask, build: layout.build, log, signal: ending.signal, pollMs: 2000, buildLimitMs: BUILD_LIMIT_MS });
  const updater = createUpdater({
    version: layout.version, app: layout.app, data: layout.data, source: github, launch: launchState, ready: () => ready && !restoring, install,
    // 只有這時候要：平常不多佔記憶體。算不出來時當成盤中。
    marketOpen: () => import('./hours.ts').then(({ marketOpen }) => marketOpen(Date.now()), () => true),
    swap: (work) => power.swap(work), log, signal: ending.signal, answerMs: 500,
  });

  const diary = createDiary(join(layout.app, 'diary.ndjson'));
  const keeper = keepDiary({ diary, server: power.server, sampler: linuxMeasure.sampler(), answers: healthy, barTimes: () => askBarTimes(layout.data), log, everyMs: 60_000 });
  // 不管怎麼結束都先存：清不掉程序而重開容器的時候，正是要看得到次數的時候。
  process.once('exit', () => { keeper.stop(); });

  await listenControl(CONTROL_SOCKET, {
    status: () => ({
      version: layout.version, ready, want: power.want, server: power.server.state, since: power.server.since ?? null, crashes: power.server.crashes,
      hold: power.hold ?? null, updating: updater.doing ?? null, problem: problem ?? null, unproven: launch?.unproven ?? false, failed: launch?.failed ?? null,
    }),
    start: async () => { await power.start(); return { ready: ready && !restoring }; },
    stop: async () => { await power.stop(); return {}; },
    standby: async () => { await power.standby(); return {}; },
    summary: async () => { await keeper.refresh(); return diary.summary(); },
    update: () => updater.update(false),
    'update-anytime': () => updater.update(true),
  });
  try { makingRoom(() => { writeCommand(layout); }); } catch { log('寫不進程式區，可能空間滿了：./istock 可能是舊的'); }
  log(`開始，版本 ${layout.version.slice(0, 7)}，上次是${{ on: '開著', off: '關著', standby: '待命' }[power.want]}的`);

  await finishRollback({ version: layout.version, app: layout.app, data: layout.data, launch: launchState, log, signal: ending.signal, retryMs: 60_000, onProblem: (text) => { problem = text; } });
  if (ending.signal.aborted) return;
  restoring = false;

  ready ||= await prepareUntilReady({
    version: layout.version, file: join(layout.app, 'failures.json'), log, signal: ending.signal,
    install: () => install(dir, layout.version),
    wait: (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); ending.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); }),
    restart: () => { process.exit(1); },
  });
  if (!ready) return;
  if (ending.signal.aborted) return;
  if (launch?.current !== layout.version) save({ current: layout.version });
  // 管家平常不結束，等不到 Node 在結束時自己存。
  module.flushCompileCache();
  await power.resume(justSwapped ? { trusted: true } : { waitMs: bootWait * 1000 });
  await watchTrial({ ...launchState, server: power.server, healthy, giveUp: () => power.giveUp(), log, signal: ending.signal, ...PROVE }).catch((error: unknown) => {
    log(`記不住新版開得好不好：${error instanceof Error ? error.message : '不明的錯誤'}`);
    return power.giveUp();
  });
}

if (import.meta.main) {
  try { await main(); } catch (error) {
    log(`管家結束：${error instanceof Error ? error.message : '不明的錯誤'}`);
    process.exit(1);
  }
}
