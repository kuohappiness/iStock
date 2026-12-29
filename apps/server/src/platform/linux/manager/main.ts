// 管家（docs/tasks/linux-host.md 3.3）：伺服器的上層，容器一啟動就在。裝好這一版、開關伺服器、停乾淨、記得上次是開還是關。
// 由 compose 檔裡寫死的啟動程式（installer/linux/start/pid1.sh）開起來，不能自己單獨跑。
// 結束代碼：0 是照停止的訊號停好了；1 是有清不掉的程序或出錯，讓整個容器重開。
import { mkdirSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import module from 'node:module';
import { join } from 'node:path';
import { backupUserData, restoreUserData } from './backup.ts';
import { waitForClock } from './clock.ts';
import { CONTROL_SOCKET, listenControl } from './control.ts';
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
import { createSwitch } from './switch.ts';
import { notCounted, PROVE, watchTrial } from './trial.ts';
import { downloadVersion, latestVersion, pruneVersions } from './update.ts';

/** 容器自己開起來時先等這麼久才開伺服器（ISTOCK_BOOT_WAIT 秒數可以改）：另一台可能正在用，讓它有時間說。 */
const BOOT_WAIT_SECONDS = 90;

const log = (text: string) => { console.log(`[管家] ${new Date().toLocaleString('sv-SE')} ${text}`); };

/** 伺服器轉好的程式存在哪裡：和程式同一個儲存區，不和資料放在一起。 */
const serverCache = (layout: Layout) => join(layout.app, 'cache', 'server');

/** 伺服器的參數。來源現在只有模擬行情：別的值不啟動，不會不小心連到真的來源。 */
export function serverArgs(layout: Layout, source: string | undefined): string[] {
  if (source !== 'sim') throw new Error('ISTOCK_SOURCE 現在只能是 sim（模擬行情）');
  const src = join(versionDir(layout), 'apps/server/src');
  return [
    // 省記憶體的兩個設定，和 Windows 的服務一樣（memory-settings.ts、compile-cache-rules.cjs）。
    ...NODE_FLAGS, '--require', join(src, 'compile-cache-preload.cjs'), join(src, 'main.ts'), '--deployment', 'container',
    '--data-dir', layout.data, '--vault-key-dir', layout.keys, '--socket-dir', layout.sockets, '--serve-status-dir', layout.serveStatus,
    // 跟著真的時間走：重開之後時鐘不會往回，也會真的跨過換日。
    '--source', 'sim', '--clock', 'live', '--instruments', '2800', '--subscription-limit', '200',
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
  const versions = join(layout.app, 'versions');
  const launchFile = join(layout.app, 'launch.json');
  let launch = readLaunch(launchFile);
  const save = (next: Launch) => { writeLaunch(launchFile, next); launch = next; };
  // 換版重開的不用等、不用再對時鐘：同一次開機裡，剛剛還在跑。
  const justSwapped = launch?.boot !== undefined && launch.boot === bootId();

  // 剛從開不好的新版換回來：資料的格式被它升級過的話，還原換版前的備份。還原不了就先不開，重開容器再試。
  if (launch?.rolledBack) {
    const { from, backup } = launch.rolledBack;
    log(`${from.slice(0, 7)} 沒有開好，換回 ${layout.version.slice(0, 7)}`);
    const restored = backup ? restoreUserData(layout.data, backup) : [];
    log(restored.length ? `資料的格式被新版改過，用換版前的備份還原：${restored.join('、')}` : '資料沒有被改過，照舊');
    save({ current: layout.version, failed: from });
    rmSync(join(versions, from), { recursive: true, force: true });
  }

  mkdirSync(serverCache(layout), { recursive: true });

  const power = createSwitch({
    // 管家自己那一份轉好的程式（pid1.sh 設的）不給伺服器：它只收參數給的位置。
    file: process.execPath, args, cwd: dir, env: { ...process.env, NODE_COMPILE_CACHE: undefined }, log, ...TIMES,
    healthy: () => answering(join(layout.sockets, 'server.sock')),
    strays: () => strayProcesses(new Set(power.server.pid === undefined ? [] : [power.server.pid])),
    wantFile: join(layout.app, 'desired.json'), ready: () => ready, exit: (code) => { process.exit(code); },
    clockReady: (signal) => waitForClock({ dataDir: layout.data, log }, signal),
  });

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (ending.signal.aborted) return;
      ending.abort(new Error('要結束了'));
      log('容器要停了');
      if (launch?.trial) save(notCounted(launch));
      void power.end();
    });
  }
  // 太久沒說開好（pid1.sh 的 watch）：算它開不好，不是使用者要停。
  process.on('SIGUSR2', () => {
    if (ending.signal.aborted) return;
    ending.abort(new Error('太久沒有開好'));
    void power.giveUp();
  });

  /** 正在更新到哪一步；沒有在更新是 undefined。 */
  let updating: string | undefined;
  const update = async () => {
    if (!ready) throw new Error('還在安裝，裝好才能更新');
    if (updating) throw new Error('已經在更新了');
    if (launch?.unproven) throw new Error('上一次換的新版還沒確定開得好：先開伺服器，過幾分鐘再試');
    updating = '查最新的版本';
    let to: string | undefined;
    try {
      const found = await latestVersion(github, ending.signal);
      if (found === layout.version) { updating = undefined; return { to: null }; }
      to = found;
      updating = `下載 ${to.slice(0, 7)}`;
      log(`更新：下載 ${to.slice(0, 7)}，現在這一版照跑`);
      pruneVersions(versions, [layout.version]);
      const next = await downloadVersion(github, to, versions, ending.signal);
      updating = `安裝 ${to.slice(0, 7)}`;
      await prepareVersion({ dir: next, commit: to, ask: layout.ask, build: layout.build, log, signal: ending.signal, pollMs: 2000, buildLimitMs: BUILD_LIMIT_MS });
    } catch (error) {
      updating = undefined;
      pruneVersions(versions, [layout.version]);
      const said = `更新沒有成功，現在這一版照跑：${error instanceof Error ? error.message : '不明的錯誤'}`;
      log(said);
      throw new Error(said);
    }
    const chosen = to;
    updating = `換成 ${chosen.slice(0, 7)}`;
    // 先回答問的人，再停伺服器、重開容器。
    setTimeout(() => {
      log(`換成 ${chosen.slice(0, 7)}`);
      void power.swap((wasOn) => {
        backupUserData(layout.data, chosen);
        rmSync(join(layout.app, 'cache'), { recursive: true, force: true });
        const boot = wasOn ? bootId() : undefined;
        save({ current: chosen, previous: layout.version, backup: chosen, ...(boot ? { boot } : {}), trial: 0, unproven: true });
      }).catch((error: unknown) => {
        updating = undefined;
        log(`沒有換過去，現在這一版照跑：${error instanceof Error ? error.message : '不明的錯誤'}`);
      });
    }, 500);
    return { to: chosen };
  };

  await listenControl(CONTROL_SOCKET, {
    status: () => ({
      version: layout.version, ready, want: power.want, server: power.server.state, since: power.server.since ?? null, crashes: power.server.crashes,
      hold: power.hold ?? null, updating: updating ?? null, unproven: launch?.unproven ?? false, failed: launch?.failed ?? null,
    }),
    start: async () => { await power.start(); return { ready }; },
    stop: async () => { await power.stop(); return {}; },
    standby: async () => { await power.standby(); return {}; },
    update,
  });
  writeCommand(layout);
  log(`開始，版本 ${layout.version.slice(0, 7)}，上次是${{ on: '開著', off: '關著', standby: '待命' }[power.want]}的`);

  ready ||= await prepareUntilReady({
    version: layout.version, file: join(layout.app, 'failures.json'), log, signal: ending.signal,
    install: () => prepareVersion({ dir, commit: layout.version, ask: layout.ask, build: layout.build, log, signal: ending.signal, pollMs: 2000, buildLimitMs: BUILD_LIMIT_MS }),
    wait: (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); ending.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); }),
    restart: () => { process.exit(1); },
  });
  if (!ready) return;
  if (ending.signal.aborted) return;
  if (launch?.current !== layout.version) save({ current: layout.version });
  // 管家平常不結束，等不到 Node 在結束時自己存。
  module.flushCompileCache();
  await power.resume(justSwapped ? { trusted: true } : { waitMs: bootWait * 1000 });
  void watchTrial({ launch: () => launch, save, server: power.server, giveUp: () => power.giveUp(), log, signal: ending.signal, ...PROVE });
}

if (import.meta.main) {
  try { await main(); } catch (error) {
    log(`管家結束：${error instanceof Error ? error.message : '不明的錯誤'}`);
    process.exit(1);
  }
}
