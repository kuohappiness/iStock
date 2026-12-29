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
import { createSupervisor } from './supervisor.ts';

const RETRY_PREPARE_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000];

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
  const wantFile = join(layout.app, 'desired.json');
  let want: 'on' | 'off' = parseObject(read(wantFile))?.want === 'off' ? 'off' : 'on';
  const setWant = (value: 'on' | 'off') => { want = value; writeAtomic(wantFile, JSON.stringify({ want })); };
  let ready = isReady(dir);
  const ending = new AbortController();

  mkdirSync(serverCache(layout), { recursive: true });

  const supervisor = createSupervisor({
    // 管家自己那一份轉好的程式（pid1.sh 設的）不給伺服器：它只收參數給的位置。
    file: process.execPath, args, cwd: dir, env: { ...process.env, NODE_COMPILE_CACHE: undefined }, log,
    healthy: () => answering(join(layout.sockets, 'server.sock')),
    strays: () => strayProcesses(new Set(supervisor.pid === undefined ? [] : [supervisor.pid])),
    onStuck() { log('有程序清不掉，重開整個容器'); process.exit(1); },
  });
  /** 開和關一次做一件，不互相打斷。 */
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const turn = queue.then(work);
    queue = turn.catch(() => undefined);
    return turn;
  };
  const stopServer = async () => {
    if ((await supervisor.stop()) === 'stopped') return;
    // 先記好要開還是關（呼叫的人記的），重開之後照那個做。
    log('有程序清不掉，重開整個容器');
    process.exit(1);
  };

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (ending.signal.aborted) return;
      ending.abort(new Error('要結束了'));
      log('容器要停了');
      void inTurn(stopServer).then(() => process.exit(0));
    });
  }

  await listenControl(CONTROL_SOCKET, {
    status: () => ({ version: layout.version, ready, want, server: supervisor.state, since: supervisor.since ?? null, crashes: supervisor.crashes }),
    start: () => inTurn(async () => {
      setWant('on');
      if (ready && !ending.signal.aborted) supervisor.start();
      return { ready };
    }),
    stop: () => inTurn(async () => {
      setWant('off');
      await stopServer();
      return {};
    }),
  });
  writeCommand(layout);
  log(`開始，版本 ${layout.version.slice(0, 7)}，上次是${want === 'on' ? '開' : '關'}著的`);

  for (let tries = 0; !ready && !ending.signal.aborted; tries++) {
    try {
      await prepareVersion({ dir, commit: layout.version, ask: layout.ask, build: layout.build, log, signal: ending.signal });
      ready = true;
    } catch (error) {
      if (ending.signal.aborted) return;
      const wait = RETRY_PREPARE_MS[Math.min(tries, RETRY_PREPARE_MS.length - 1)]!;
      const { code, message, cause } = error as NodeJS.ErrnoException & { cause?: { code?: string } };
      log(`這一版還沒裝好：${cause?.code ?? code ?? message}。${wait / 60_000} 分鐘後再試`);
      await new Promise<void>((resolve) => { const timer = setTimeout(resolve, wait); ending.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
    }
  }
  if (ending.signal.aborted) return;
  if (parseObject(read(join(layout.app, 'launch.json')))?.current === undefined) writeAtomic(join(layout.app, 'launch.json'), JSON.stringify({ current: layout.version }));
  // 管家平常不結束，等不到 Node 在結束時自己存。
  module.flushCompileCache();
  await inTurn(async () => {
    if (want === 'on' && !ending.signal.aborted) supervisor.start();
    else if (want === 'off') log('上次是關著的，先不開伺服器');
  });
}

if (import.meta.main) {
  try { await main(); } catch (error) {
    log(`管家結束：${error instanceof Error ? error.message : '不明的錯誤'}`);
    process.exit(1);
  }
}
