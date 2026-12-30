// 接好線的管家（manager/wiring.ts）：開關用真的子程序，資料夾是真的，更新是假的。
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { askManager, listenControl } from '../src/platform/linux/manager/control.ts';
import type { Launch } from '../src/platform/linux/manager/launch.ts';
import type { Layout } from '../src/platform/linux/manager/layout.ts';
import { createSwitch } from '../src/platform/linux/manager/switch.ts';
import type { SwitchOptions } from '../src/platform/linux/manager/switch.ts';
import { wire } from '../src/platform/linux/manager/wiring.ts';
import type { WiringOptions } from '../src/platform/linux/manager/wiring.ts';
import { SERVE_STATUS_FILE } from '../src/platform/shared.ts';
import { openStorage } from '../src/storage/storage.ts';
import { tempDir } from './harness.ts';
import { until } from './server-harness.ts';

export const linux = { skip: process.platform === 'linux' ? false : '只在 Linux 跑', timeout: 60_000 };
export const HOST = 'example-host.example.ts.net'; // leak-ok: 自編的測試主機名稱

export async function wired(t: TestContext, change: Partial<SwitchOptions> = {}) {
  const make = (mode: number) => { const dir = tempDir(t); fs.chmodSync(dir, mode); return dir; };
  const [app, data, sockets, serveStatus, keys] = [make(0o700), make(0o700), make(0o750), make(0o755), make(0o700)];
  const layout = { app, data, sockets, serveStatus, keys, ask: '/none', build: '/none', version: 'a'.repeat(40) };
  // 這一版的程式就是現在這一份：管家開的 istock-admin 是真的。
  fs.mkdirSync(join(app, 'versions'));
  fs.symlinkSync(fileURLToPath(new URL('../../..', import.meta.url)), join(app, 'versions', layout.version));
  fs.writeFileSync(join(serveStatus, SERVE_STATUS_FILE), JSON.stringify({ Web: { [`${HOST}:443`]: {}, [`${HOST}:8443`]: {} } }));
  const log: string[] = [];
  const exits: number[] = [];
  const options: SwitchOptions = {
    file: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: app, healthy: () => Promise.resolve(true), strays: () => [], log() {}, stopMs: 3000, strayMs: 20, backoffMs: [20], steadyMs: 60_000, pollMs: 5,
    watchMs: 60_000, silentMax: 5, wantFile: join(app, 'desired.json'), ready: () => true, exit: (code) => { exits.push(code); }, ...change,
  };
  const power = createSwitch(options);
  t.after(async () => { await power.server.stop(); });
  const updates: boolean[] = [];
  const at = { open: true, launch: undefined as Launch | undefined, usable: false };
  const wires: WiringOptions = {
    layout, power, source: 'sinopac', log: (text) => { log.push(text); }, marketOpen: async () => at.open, summary: async () => ['一行'],
    updater: { doing: '下載', last: { at: 5, to: null }, refusal: () => undefined, update: async (anytime) => { updates.push(anytime); return { to: null }; } },
    state: () => ({ ready: true, usable: at.usable, problem: '有問題', launch: at.launch }),
  };
  const wiring = wire(wires);
  const run = async (name: string, args: Record<string, unknown> = {}, body = Readable.from([]), allowed = () => true) => { try { return { ok: await wiring.panel[name]!.run(args, body, allowed) as any }; } catch (error) { return { code: (error as { code?: string }).code, error: (error as Error).message }; } };
  const control = join(app, 'control.sock');
  const server = await listenControl(control, wiring.control);
  t.after(() => { server.close(); });
  return { layout, app, data, log, exits, power, updates, at, options, wires, wiring, run, term: (name: string) => askManager(control, name) as Promise<any> };
}
export const running = (w: { power: { server: { state: string } } }) => until(() => w.power.server.state === 'running');

/** 轉送的狀態：兩個網址各轉到自己的 socket。 */
export function forwarded(layout: Layout): void {
  fs.writeFileSync(join(layout.serveStatus, SERVE_STATUS_FILE), JSON.stringify({
    TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } },
    Web: Object.fromEntries([['443', 'server.sock'], ['8443', 'manager.sock']].map(([port, name]) => [`${HOST}:${port}`, { Handlers: { '/': { Proxy: `unix:${join(layout.sockets, name!)}` } } }])),
  }));
}

/** 在這一台建一組自選股，回傳所有的組名。 */
export async function group(dir: string, name?: string): Promise<string[]> {
  const storage = await openStorage({ dir });
  try {
    const id = `g${name?.length}`;
    if (name) assert.equal((await storage.applyWatchlist({ opId: id, deviceId: 'dev', command: { op: 'createGroup', groupId: id, name } }, 1000)).applied.result.ok, true);
    return (await storage.getWatchlist()).groups.map((g) => g.name).sort();
  } finally { await storage.close(); }
}
