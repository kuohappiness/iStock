// 帳務收集的測試台：假的帳務 shioaji（fake-accounting.ts）、假時鐘、真的資料庫與真的子程序。一次收集照真的流程跑：開、登入、查、存、關、刪檔。
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isSealed, openAccounting, openReadOnly } from '@istock/accounting';
import type { TradingFacts } from '@istock/accounting';
import { ACCOUNTING_SECRETS, accountingDirs, SINOPAC_SECRETS, sinopacPlatform } from '@istock/adapter-sinopac';
import type { ShioajiPin } from '@istock/adapter-sinopac';
import { marketDays } from '@istock/model';
import '../../src/markets.ts';
import { sha256 } from '../../../../adapters/sinopac/src/binary.ts';
import { FILE_KEY } from '../../src/accounting/file-key.ts';
import { createAccountingCollector } from '../../src/accounting/collector.ts';
import type { AccountingCollector, CollectorServerOptions, CollectStatus, ConfirmStatus } from '../../src/accounting/collector.ts';
import type { AccountingGate } from '../../src/accounting/command.ts';
import type { Logger } from '../../src/core/log.ts';
import { currentPlatform } from '../../src/platform/index.ts';
import { createMemoryVault } from '../../src/vault/vault.ts';
import { FAKE_PERSON, startFakeAccounting } from './fake-accounting.ts';

export const alive = (c: ChildProcess) => c.exitCode === null && c.signalCode === null;
/** 台北時間換成系統時鐘。 */
export const at = (text: string) => Date.parse(`${text}:00+08:00`);
const MINUTE = 60_000;

export async function collectKit(t: { after(fn: () => void | Promise<void>): void }, over: Partial<CollectorServerOptions> = {}, /** 用已經有的資料夾：上一個程序被硬殺掉之後接著跑。 */ old?: string, /** 先放一份沒加密的空帳務檔：Windows 上原本就有的那種。 */ plain = false) {
  const fake = await startFakeAccounting();
  t.after(() => fake.close());
  fake.clean = true;
  const dataDir = old ?? mkdtempSync(join(tmpdir(), 'istock-collect-'));
  currentPlatform().preparePrivateDir(dataDir);
  const shioajiDir = join(dataDir, 'accounting-shioaji');
  const dirs = accountingDirs(shioajiDir);
  /** 刪掉全部帳務之後，程式也沒了：放回去。 */
  const install = () => { mkdirSync(dirs.bin, { recursive: true }); writeFileSync(join(dirs.bin, 'shioaji-fake'), 'not really a program'); };
  install();
  const pin: ShioajiPin = { url: '', wheelSha256: '', member: '', fileName: 'shioaji-fake', binarySha256: sha256(readFileSync(join(dirs.bin, 'shioaji-fake'))) };
  const children: ChildProcess[] = [];
  const logs: string[] = [];
  const write = (event: string, fields?: unknown) => { logs.push(JSON.stringify([event, fields])); };
  const log: Logger = { info: write, warn: write, error: write, flush: async () => {}, close: async () => {} };
  const vault = createMemoryVault();
  for (const [name, value] of [[SINOPAC_SECRETS.apiKey, 'market-key-1'], [SINOPAC_SECRETS.secretKey, 'market-secret-1'], [ACCOUNTING_SECRETS.apiKey, fake.key], [ACCOUNTING_SECRETS.secretKey, fake.secret]] as const) await vault.set(name, value);
  // 假的保管處換了程序就沒了：接著跑的要用同一把鑰匙。
  if (old) await vault.set(FILE_KEY, Buffer.alloc(32, 5).toString('base64'));
  const clock = { now: at('2026-12-28T20:00') };
  const sleeps: number[] = [];
  fake.today = () => new Date(clock.now + 8 * 3_600_000).toISOString().slice(0, 10);
  const links = { count: (): number | undefined => 1, /** 看盤那支斷過幾次。 */ drops: 0, connected: true };
  const gate: AccountingGate = {};
  const script = `const fs = require('fs'); const log = process.env.SJ_LOG_DIR + '/shioaji.log'; fs.writeFileSync(log + '.tmp', 'login ${FAKE_PERSON.person_id} 7654321 ok'); fs.renameSync(log + '.tmp', log); setInterval(() => {}, 1000)`;
  /** 每一支的 log 寫好了沒。 */
  const logged = new Map<ChildProcess, string>();
  const options: CollectorServerOptions = {
    dataDir, platform: currentPlatform(), supported: true, vault: () => vault, log, gate, ready: async () => {}, market: () => ({ connected: links.connected, drops: links.drops }), connections: async () => links.count(), marketLimited: () => false,
    days: { tw: marketDays('TWSE'), futures: marketDays('TAIFEX'), us: marketDays('US') },
    instruments: () => [{ symbol: '8801', venue: 'TWSE', name: '虛構一', currency: 'TWD', priceDecimals: 2 }, { symbol: '8802', venue: 'TPEX', name: '虛構二', currency: 'TWD', priceDecimals: 2 }],
    nowMs: () => clock.now, sleep: async (ms) => { sleeps.push(ms); }, tickMs: 3_600_000,
    // 查滿 15 年是一百多個月、每個月都真的送請求，慢的機器會逾時；要測查多遠的再換回預設（undefined）。
    backfillYears: 2,
    session: {
      pin, port: fake.port, pollMs: 10, portFreeMs: 200, readEnv: () => undefined, execArgv: [], requestTimeoutMs: 1_000,
      // log 寫好了才算在聽：不然它開得慢時，整輪查完了 log 還沒有，查「帳號寫在哪裡」就會落空。
      platform: { ...sinopacPlatform(), listeners: async () => children.filter((c) => alive(c) && existsSync(logged.get(c)!)).map((c) => ({ pid: c.pid!, address: '127.0.0.1' })) },
      spawn: (_file, args, o) => {
        if (args[0] === 'utils') return nodeSpawn(process.execPath, ['-e', ''], o);
        const child = nodeSpawn(process.execPath, ['-e', script], o);
        logged.set(child, join(o.env!.SJ_LOG_DIR!, 'shioaji.log'));
        children.push(child);
        kit.onSpawn?.(child);
        // 真的程序結束：連線斷掉，它記得的清單也沒了。
        child.once('exit', () => { fake.drop(); fake.forget(); });
        return child;
      },
    },
    ...over,
  };
  const dbFile = join(dataDir, 'accounting', 'accounting.sqlite');
  if (plain) { mkdirSync(join(dataDir, 'accounting')); currentPlatform().preparePrivateDir(join(dataDir, 'accounting')); (await openAccounting(dbFile, { now: Date.now })).db.close(); }
  let collector: AccountingCollector = createAccountingCollector(options);
  t.after(async () => {
    await collector.close();
    for (const c of children) if (alive(c)) c.kill('SIGKILL');
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    assert.deepEqual(fake.violations, [], '沒有清單外、沒帶認證的請求');
  });
  const kit = {
    onSpawn: undefined as ((child: ChildProcess) => void) | undefined,
    fake, vault, clock, links, sleeps, gate, logs, children, dataDir, shioajiDir, dbFile, options, install, stateFile: join(dataDir, 'accounting', 'state.json'),
    call: <T = CollectStatus>(name: string, args: Record<string, unknown> = {}) => Promise.resolve(collector.commands[name]!(args)) as Promise<T>,
    commands: () => collector.commands,
    begin: () => collector.begin(),
    holdings: () => collector.holdings,
    books: () => collector.books,
    /** 給交易分析的帳務：現在就讀一次。 */
    async facts() { await collector.books.read(); const { books } = collector.books.view()!; return books && JSON.parse(new TextDecoder().decode(books.bytes)) as TradingFacts; },
    status: () => kit.call('accounting-status'),
    /** 換電腦的確認：登入、等帳戶清單出來。 */
    async confirming() {
      const call = (args: Record<string, unknown>) => kit.call<ConfirmStatus>('accounting-confirm', args);
      let c = await call({ action: 'start' });
      while (c.running) { await new Promise((r) => setTimeout(r, 20)); c = await call({ action: 'status' }); }
      return { c, accept: (choose: Record<string, number>) => call({ action: 'accept', choose }) };
    },
    /** 打開開關，不等馬上跑的那一次：時間先放在不用跑的時候。 */
    async on() { const { now } = clock; clock.now = at('2026-12-11T12:00'); await kit.call('accounting-auto', { on: true }); clock.now = now; },
    tick: () => collector.tick(),
    /** 等指令順手開始的那一次跑完。 */
    async idle() { while ((await kit.status()).running) await new Promise((r) => setTimeout(r, 10)); },
    /** 時間走到 to，每隔幾分鐘看一次。 */
    async until(to: string, step = 5) { for (; clock.now < at(to); clock.now += step * MINUTE) await collector.tick(); clock.now = at(to); },
    /** 伺服器重開：記憶體裡的都沒了，檔案還在。 */
    async restart(more: Partial<CollectorServerOptions> = {}) { await collector.close(); Object.assign(options, more); collector = createAccountingCollector(options); },
    /** 唯讀打開一份帳務檔（沒給就是正在用的那一份）；加密的用保管處的鑰匙。 */
    openDb(path = dbFile) { return openReadOnly(path, undefined, isSealed(path) ? Buffer.from(vault.get(FILE_KEY)!, 'base64') : undefined); },
    query(sql: string): string[] {
      const db = kit.openDb();
      try { return db.prepare(sql).all().map((r) => Object.values(r as object).map((v) => v ?? '-').join(' ')); } finally { db.close(); }
    },
    /** 保管處記得的「對照是給哪一份資料庫的」：假的保管處換了程序就沒了，照現在的檔放回去。 */
    async rememberDatabase() { const [first] = existsSync(dbFile) ? kit.query('SELECT id FROM fetch ORDER BY fetched_at, rowid LIMIT 1') : []; if (first) await vault.set('sinopac-accounting.database', first); },
    /** 送出去的請求：路徑的最後一段（從 from 起）。 */
    asked: (from = 0) => fake.requests.slice(from).filter((r) => r.path.startsWith('/api/v1/portfolio/')).map((r) => ({ what: r.path.split('/').at(-1)!, ...r.body })) as ({ what: string } & Record<string, unknown>)[],
    /** 資料夾裡所有檔的內容。 */
    files(dir = dataDir): string { return existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).map((e) => (e.isDirectory() ? kit.files(join(dir, e.name)) : `${e.name}\n${readFileSync(join(dir, e.name), 'utf8')}`)).join('\n') : ''; },
  };
  return kit;
}

/** 原本就有一份沒加密的（Windows）：照舊不加密，檔案搬到別台也打得開。 */
export const plainKit = (t: Parameters<typeof collectKit>[0]) => collectKit(t, {}, undefined, true);
