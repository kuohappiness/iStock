// 容器裡的資料夾在哪裡（docs/tasks/linux-host.md 3.1）：由 compose 檔裡寫死的啟動程式給，管家不自己猜。
// compose 檔不跟著更新，管家會：之後要多一個參數時，要能接受舊的 compose 檔沒有給。
import { join } from 'node:path';
import { parseArgs } from 'node:util';

export interface Layout {
  /** 程式（versions/<提交>/）與管家自己記的事。 */
  app: string;
  data: string;
  keys: string;
  sockets: string;
  serveStatus: string;
  ask: string;
  build: string;
  /** 正在跑的是哪一版（提交的代號）。 */
  version: string;
}

/** 讀不懂就丟出錯誤。`--` 後面的（給 cli.ts 的指令）放在 rest。 */
export function parseLayout(argv: string[]): { layout: Layout; rest: string[] } {
  const cut = argv.indexOf('--');
  const own = cut < 0 ? argv : argv.slice(0, cut);
  const { values } = parseArgs({ args: own, options: { app: { type: 'string' }, data: { type: 'string' }, keys: { type: 'string' }, sockets: { type: 'string' }, 'serve-status': { type: 'string' }, ask: { type: 'string' }, build: { type: 'string' }, version: { type: 'string' } } });
  const need = (name: keyof typeof values) => {
    const value = values[name];
    if (!value) throw new Error(`少了 --${name}`);
    return value;
  };
  const layout = { app: need('app'), data: need('data'), keys: need('keys'), sockets: need('sockets'), serveStatus: need('serve-status'), ask: need('ask'), build: need('build'), version: need('version') };
  if (!/^[0-9a-f]{40}$/.test(layout.version)) throw new Error('--version 要是提交的完整代號');
  return { layout, rest: cut < 0 ? [] : argv.slice(cut + 1) };
}

export const layoutArgs = (layout: Layout): string[] => [
  '--app', layout.app, '--data', layout.data, '--keys', layout.keys, '--sockets', layout.sockets, '--serve-status', layout.serveStatus, '--ask', layout.ask, '--build', layout.build, '--version', layout.version,
];

export const versionDir = (layout: Layout, version = layout.version) => join(layout.app, 'versions', version);
