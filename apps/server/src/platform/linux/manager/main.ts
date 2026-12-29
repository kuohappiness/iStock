// 管家（docs/tasks/linux-host.md 3.3）：伺服器的上層，容器一啟動就在。裝好這一版、開關伺服器、停乾淨、記得上次是開還是關。
// 由 compose 檔裡寫死的啟動程式（installer/linux/start/pid1.sh）開起來，不能自己單獨跑。
// 結束代碼：0 是照停止的訊號停好了；1 是有清不掉的程序或出錯，讓整個容器重開。
import { mkdirSync, readFileSync } from 'node:fs';
import module from 'node:module';
import { connect } from 'node:net';
import { join } from 'node:path';
import { CONTROL_SOCKET, listenControl } from './control.ts';
import { parseObject, writeAtomic } from './files.ts';
import { isReady, prepareVersion } from './install.ts';
import { layoutArgs, parseLayout, versionDir } from './layout.ts';
import type { Layout } from './layout.ts';
import { NODE_FLAGS } from '../../../memory-settings.ts';
import { strayProcesses } from './processes.ts';
import { createSwitch } from './switch.ts';

/** 裝不起來時隔多久再試；都試過還是不行就結束，由啟動程式重新查最新的版本（這一版可能就是壞的）。 */
const RETRY_PREPARE_MS = [60_000, 5 * 60_000];

const log = (text: string) => { console.log(`[管家] ${new Date().toLocaleString('sv-SE')} ${text}`); };
const read = (path: string) => { try { return readFileSync(path, 'utf8'); } catch { return undefined; } };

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

function answering(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once('error', () => resolve(false));
    socket.once('connect', () => { socket.destroy(); resolve(true); });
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

  mkdirSync(serverCache(layout), { recursive: true });

  const power = createSwitch({
    // 管家自己那一份轉好的程式（pid1.sh 設的）不給伺服器：它只收參數給的位置。
    file: process.execPath, args, cwd: dir, env: { ...process.env, NODE_COMPILE_CACHE: undefined }, log,
    healthy: () => answering(join(layout.sockets, 'server.sock')),
    strays: () => strayProcesses(new Set(power.server.pid === undefined ? [] : [power.server.pid])),
    wantFile: join(layout.app, 'desired.json'), ready: () => ready, exit: (code) => { process.exit(code); },
  });

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (ending.signal.aborted) return;
      ending.abort(new Error('要結束了'));
      log('容器要停了');
      void power.end();
    });
  }

  await listenControl(CONTROL_SOCKET, {
    status: () => ({ version: layout.version, ready, want: power.want, server: power.server.state, since: power.server.since ?? null, crashes: power.server.crashes }),
    start: async () => { await power.start(); return { ready }; },
    stop: async () => { await power.stop(); return {}; },
  });
  writeCommand(layout);
  log(`開始，版本 ${layout.version.slice(0, 7)}，上次是${power.want === 'on' ? '開' : '關'}著的`);

  for (let tries = 0; !ready && !ending.signal.aborted; tries++) {
    try {
      await prepareVersion({ dir, commit: layout.version, ask: layout.ask, build: layout.build, log, signal: ending.signal });
      ready = true;
    } catch (error) {
      if (ending.signal.aborted) return;
      const wait = RETRY_PREPARE_MS[tries];
      const { code, message, cause } = error as NodeJS.ErrnoException & { cause?: { code?: string } };
      log(`這一版還沒裝好：${cause?.code ?? code ?? message}。${wait === undefined ? '重開容器，看有沒有更新的版本' : `${wait / 60_000} 分鐘後再試`}`);
      if (wait === undefined) process.exit(1);
      await new Promise<void>((resolve) => { const timer = setTimeout(resolve, wait); ending.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
    }
  }
  if (ending.signal.aborted) return;
  if (parseObject(read(join(layout.app, 'launch.json')))?.current === undefined) writeAtomic(join(layout.app, 'launch.json'), JSON.stringify({ current: layout.version }));
  // 管家平常不結束，等不到 Node 在結束時自己存。
  module.flushCompileCache();
  await power.resume();
}

if (import.meta.main) {
  try { await main(); } catch (error) {
    log(`管家結束：${error instanceof Error ? error.message : '不明的錯誤'}`);
    process.exit(1);
  }
}
