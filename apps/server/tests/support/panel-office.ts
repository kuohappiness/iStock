// 控制面板連主機那一半的測試台：接上真的管家、真的 HTTPS（自己的 CA）與兩邊真的資料夾。
// 這台電腦的 Windows 服務是假的（只記開著沒）；要系統管理員身分的那一步直接在這裡跑（tools/panel-host/elevated.mjs）。
// 帳務（books）：主機那邊是真的 istock-admin 程序，電腦這邊也是，經過真的管理通道問 books 那一台。
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:https';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAdminChannel } from '../../src/admin/channel.ts';
import { saveBackupKey } from '../../src/admin/backup-key.ts';
import { currentPlatform } from '../../src/platform/index.ts';
import type { SwitchOptions } from '../../src/platform/linux/manager/switch.ts';
import type { WiringOptions } from '../../src/platform/linux/manager/wiring.ts';
import { USERDATA_FILE } from '../../src/storage/generation.ts';
import { STANDBY_SETTING } from '../../src/storage/standby.ts';
import { createMemoryVault } from '../../src/vault/vault.ts';
import { tempDir } from '../harness.ts';
import { forwarded, group, HOST, running, wired } from '../manager-harness.ts';
import { KEY } from './books-kit.ts';
import type { Books } from './books-kit.ts';

export const load = (name: string) => import(new URL(`../../../../tools/${name}`, import.meta.url).href) as Promise<any>;
export const { createClient } = await load('panel-host/client.mjs');
export const { perform } = await load('panel-host/elevated.mjs');
export const { createHelper } = await load('panel-host/helper.mjs');
export const { openStore } = await load('panel-host/store.mjs');
export const { capture, createLocal } = await load('panel-host/local.mjs');

const standbyRow = (dir: string, sql: string) => { const db = new DatabaseSync(join(dir, USERDATA_FILE)); try { return db.prepare(sql).get(STANDBY_SETTING); } finally { db.close(); } };
/** 這個資料夾記了「是主機的備援」沒有（storage/standby.ts）。 */
export const isStandby = (dir: string) => fs.existsSync(join(dir, USERDATA_FILE)) && standbyRow(dir, 'SELECT value FROM setting WHERE key = ?') !== undefined;

export const ADDRESS = `https://${HOST}:8443`;
export const DAY = 24 * 3_600_000;

/** 自己簽的憑證，只給這一次測試。 */
export function certificate(dir: string, name: string) {
  const [key, cert] = [join(dir, `${name}.key`), join(dir, `${name}.crt`)];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-keyout', key, '-out', cert, '-subj', `/CN=${name}`, '-addext', `subjectAltName=DNS:${name}`], { stdio: 'ignore' });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

export async function office(t: TestContext, { source = 'sinopac', power = {}, connected = true, books, booksMs }: { source?: WiringOptions['source']; power?: Partial<SwitchOptions>; connected?: boolean; /** 這台電腦上收集帳務的那一份。 */ books?: Books; /** 換的途中帳務最多做多久。 */ booksMs?: number } = {}) {
  const w = await wired(t, power);
  w.wires.source = source;

  const { wire } = await import('../../src/platform/linux/manager/wiring.ts');
  const wiring = wire(w.wires);
  forwarded(w.layout);
  w.at.usable = true;
  const inner = await wiring.openPanel();
  const tls = certificate(tempDir(t), HOST);
  /** 中間的網路：up 照轉、down 連不上、lost 做了但回答沒送到。每個動作都記下來。 */
  const net = { mode: 'up' as 'up' | 'down' | string, asked: [] as string[], before: undefined as undefined | ((name: string) => void | Promise<void>), fake: undefined as undefined | ((name: string, res: ServerResponse) => boolean) };
  const outer = createServer(tls, (req, res) => {
    void (async () => {
      const name = req.url!.slice(1);
      await net.before?.(name);
      if (net.mode === 'down') { req.socket.destroy(); return; }
      net.asked.push(name);
      // 假的回答等整個請求收完才送完：沒收完就回，連線可能先被切斷，電腦看到的就變成「連不到主機」。
      const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
      if (net.fake) res.end = ((...args: unknown[]) => { if (req.readableEnded) return end(...args); req.once('end', () => { end(...args); }); return res; }) as typeof res.end;
      if (net.fake?.(name, res)) { req.resume(); return; }
      res.end = end as typeof res.end;
      const pass = request({ socketPath: join(w.layout.sockets, 'manager.sock'), path: req.url, method: req.method, agent: false, headers: { ...req.headers, host: 'localhost', 'x-forwarded-host': `${HOST}:8443`, 'x-forwarded-for': 'device-a' } }, (answer) => {
        if (name === 'start') watch('開主機');
        if (net.mode === name) { net.mode = 'up'; req.socket.destroy(); answer.resume(); return; }
        res.writeHead(answer.statusCode!, answer.headers);
        answer.pipe(res);
      });
      pass.on('error', () => { req.socket.destroy(); });
      // 面板不等了：和真的轉送一樣，往裡面的那一條也切斷。
      res.on('close', () => { pass.destroy(); });
      req.pipe(pass);
    })();
  });
  await new Promise<void>((resolve) => { outer.listen(0, '127.0.0.1', resolve); });
  t.after(() => { outer.close(); outer.closeAllConnections(); inner?.close(); });
  const { port } = outer.address() as AddressInfo;
  const reach = { hostname: '127.0.0.1', port, servername: HOST, ca: tls.cert };

  // 這台電腦。
  const home = tempDir(t);
  const laptop = tempDir(t);
  const pc = { state: 'off', /** 服務是手動啟動；stuck 是改不成。 */ manual: false, stuck: false, declined: false, jobs: [] as string[], revoked: [] as string[], fails: false, deaf: false, /** 管理通道不回話。 */ deafAdmin: false, instead: undefined as undefined | ((job: any) => unknown), /** 帳務的指令改成這樣回答。 */ command: undefined as undefined | ((name: string) => { code: number; stdout: string } | undefined) };
  /** 兩台同時開著的那些時候：每一個測試結束都要是空的（試跑的主機、連不到而使用者說確定關了的除外）。 */
  const together: string[] = [];
  t.after(() => { assert.deepEqual(together, [], '兩台同時開著'); });
  const watch = (when: string) => { if (source === 'sinopac' && net.mode !== 'down' && w.power.server.state !== 'off' && pc.state === 'running') together.push(when); };
  const move = (action: string) => { if (action === 'Manual') return pc.manual = !pc.stuck; if (pc.fails) return false; if (action === 'Start' && pc.state !== 'running') { pc.state = 'running'; watch('開電腦'); } pc.state = action === 'Start' ? 'running' : 'off'; return true; };
  const vault = createMemoryVault();
  const commands: string[][] = [];
  if (books) {
    const channel = createAdminChannel({ dataDir: books.dataDir, platform: currentPlatform(), commands: books.commands() });
    await channel.listen();
    t.after(() => channel.close());
  }
  const real = createLocal({ service: 'istock', folder: home, env: { ProgramData: 'X:' }, vault: async () => vault, run: async (file: string, args: string[], more: { input?: string }) => {
    const [, command] = args;
    commands.push(args);
    const off = !books || (pc.state !== 'running' && command !== 'accounting-check');
    if (off) return command === 'accounting-status' && pc.state === 'running' ? { code: 0, stdout: '{}' } : { code: 1, stdout: '{"ok":false,"code":"not-running","error":"連不上伺服器"}' };
    return pc.command?.(command!) ?? capture(file, args.map((arg) => (arg.startsWith('X:') ? books.dataDir : arg)), more);
  } });
  const local = {
    state: async () => pc.state,
    start: async () => move('Start') && !pc.deaf,
    stop: async () => move('Stop'),
    elevate: async (job: { do: string }) => {
      if (pc.declined) return { ok: false, code: 'declined', error: '沒有做' };
      pc.jobs.push(job.do);
      const other = pc.instead?.(job);
      if (other) return other;
      return perform({ ...job, service: 'istock', dataDir: laptop }, { power: move });
    },
    standby: async () => (pc.state === 'running' ? isStandby(laptop) : undefined),
    notStandby: async () => { if (pc.deafAdmin) return false; if (isStandby(laptop)) standbyRow(laptop, 'DELETE FROM setting WHERE key = ?'); return true; },
    devices: async () => undefined as unknown,
    revoke: async (id: string) => { pc.revoked.push(id); return true; },
    backupKey: real.backupKey, books: real.books, sealBooks: real.sealBooks, checkBooks: real.checkBooks, mergeBooks: real.mergeBooks, adminLine: real.adminLine,
  };
  const file = join(home, 'host-istock.json');
  const protection = { protect: async (text: string) => Buffer.from(text).toString('hex'), unprotect: async (text: string) => Buffer.from(text, 'hex').toString() };
  /** now 是牆上的鐘；jump 是它被往後（負的是往回）撥了多少，真的過去的時間不算這些。 */
  const clock = { now: Date.now(), began: Date.now(), jumped: 0, jump(ms: number) { clock.now += ms; clock.jumped += ms; } };
  const events: any[] = [];
  const git = { code: 1, stdout: '' };
  const open = async () => {
    const store = openStore({ file, protection });
    const helper = createHelper({ store, local, folder: join(home, 'folder'), repo: home, capture: async () => git, env: { APPDATA: home }, emit: (event: unknown) => { events.push(event); }, connect: (options: object) => createClient({ ...options, tls: reach }), now: () => clock.now, elapsed: () => clock.now - clock.began - clock.jumped, wait: async () => {}, booksMs });
    await helper.load();
    return { store, helper };
  };
  const { store, helper } = await open();
  const pair = async () => { const { code } = await wiring.control['pair-panel']!('') as { code: string }; return helper.run('connect', { address: ADDRESS, code }); };
  if (connected) {
    assert.deepEqual(await pair(), { ok: true, result: { forgot: 0 } });
    // 剛連上時主機還沒有資料：過一小時才會再試著備份。
    clock.now += 3_600_000;
  }
  /** 使用者看過、說收好了復原碼；鑰匙先放好測試的那一把。 */
  const keepCode = async () => { await saveBackupKey(vault, KEY); const { result } = await helper.run('books-code'); assert.deepEqual(await helper.run('books-kept', { id: result.id }), { ok: true, result: null }); return result.code as string; };
  /** 這台電腦上帳務的備份。 */
  const sealed = () => { try { return fs.readdirSync(join(home, 'folder', 'accounting')).sort(); } catch { return []; } };
  const backups = () => { const dir = join(home, 'folder', fs.readdirSync(join(home, 'folder')).find((name) => name.startsWith('backups-'))!); return fs.readdirSync(dir).sort().map((name) => join(dir, name)); };
  const names = () => backups().map((path) => /(left-)?(host|pc)-g\d+/.exec(path)![0]);
  return { ...w, protection, wiring, net, reach, tls, home, laptop, pc, local, file, clock, events, git, open, store, helper, pair, backups, names, vault, commands, keepCode, sealed, sealedFile: (name: string) => join(home, 'folder', 'accounting', name), run: (name: string, args = {}) => helper.run(name, args) as Promise<any>, state: () => helper.state() };
}
export type Office = Awaited<ReturnType<typeof office>>;
/** 資料夾裡的備份檔有哪幾組自選股。 */
export const packed = async (t: TestContext, path: string) => { const dir = tempDir(t); fs.copyFileSync(path, join(dir, 'userdata.sqlite')); return group(dir); };
export const hostOn = async (o: Office) => { await o.power.start(); assert.ok(await running(o)); await o.helper.tick(); };
export const both = (o: Office) => [o.power.want, o.pc.state];
