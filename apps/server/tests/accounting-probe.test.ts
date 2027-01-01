// 帳務探針（src/accounting/；docs/tasks/accounting.md 第 0 段）對假的帳務 shioaji（support/fake-accounting.ts，虛構帳務）跑：
// AC-0-1 輸出、log、留下的檔裡找不到任何帳號、代號、金額；AC-0-2 模式與下單鎖不對就停、都帶 unit=Share；AC-0-3 一種失敗其他照查。
// 預期的數字是照虛構帳務手算的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACCOUNTING_SECRETS, accountingDirs, SINOPAC_SECRETS, sinopacPlatform } from '@istock/adapter-sinopac';
import type { ShioajiPin } from '@istock/adapter-sinopac';
import { sha256 } from '../../../adapters/sinopac/src/binary.ts';
import { compareRuns, createAccountingProbe, wait } from '../src/accounting/command.ts';
import type { AccountingProbe, ProbeResult, ProbeStatus } from '../src/accounting/command.ts';
import { costClass, errorLabel, monthRange, PACE_MS, PROBE_MAX_MS, realizedParts, runProbe, unrealizedParts } from '../src/accounting/probe.ts';
import { probeExit, probeLines, verdict } from '../src/accounting/report.ts';
import { classCounts, columnHashes, duplicateGroups, fieldsReport, num, readDate } from '../src/accounting/shape.ts';
import { createAdminChannel } from '../src/admin/channel.ts';
import type { AccountReport } from '../src/accounting/probe.ts';
import type { Logger } from '../src/core/log.ts';
import { currentPlatform } from '../src/platform/index.ts';
import { createSinopacServer } from '../src/sources/sinopac.ts';
import { createMemoryVault } from '../src/vault/vault.ts';
import { FAKE_PERSON, startFakeAccounting } from './support/fake-accounting.ts';

const alive = (c: ChildProcess) => c.exitCode === null && c.signalCode === null;
/** 台北時間換成系統時鐘。 */
const at = (text: string) => Date.parse(`${text}:00+08:00`);

async function setup(t: { after(fn: () => void | Promise<void>): void }, keyStart?: string) {
  const fake = await startFakeAccounting(keyStart);
  const dataDir = mkdtempSync(join(tmpdir(), 'istock-acct-'));
  currentPlatform().preparePrivateDir(dataDir);
  const dirs = accountingDirs(join(dataDir, 'accounting-shioaji'));
  mkdirSync(dirs.bin, { recursive: true });
  const binary = join(dirs.bin, 'shioaji-fake');
  writeFileSync(binary, 'not really a program');
  const pin: ShioajiPin = { url: '', wheelSha256: '', member: '', fileName: 'shioaji-fake', binarySha256: sha256(readFileSync(binary)) };
  const children: ChildProcess[] = [];
  let logouts = 0;
  const logs: string[] = [];
  const write = (event: string, fields?: unknown) => { logs.push(JSON.stringify([event, fields])); };
  const log: Logger = { info: write, warn: write, error: write, flush: async () => {}, close: async () => {} };
  const secrets: Record<string, string> = { [SINOPAC_SECRETS.apiKey]: 'market-key-1', [SINOPAC_SECRETS.secretKey]: 'market-secret-1', [ACCOUNTING_SECRETS.apiKey]: fake.key, [ACCOUNTING_SECRETS.secretKey]: fake.secret };
  const clock = { now: at('2026-12-28T15:00') };
  /** 帳務的 shioaji 跑的程式：和真的一樣，自己的 log 裡寫了帳號與身分證字號。 */
  const script = `const fs = require('fs'); const log = process.env.SJ_LOG_DIR + '/shioaji.log'; fs.writeFileSync(log + '.tmp', 'login ${FAKE_PERSON.person_id} 7654321 ok'); fs.renameSync(log + '.tmp', log); setInterval(() => {}, 1000)`;
  /** 看盤那支問到的連線：自己 1 條，帳務那支開著時多 1 條。 */
  const links: { count: () => number | undefined; asked: number } = { count: () => 1 + children.filter(alive).length, asked: 0 };
  const pauses: number[] = [];
  const options = {
    connections: async () => { links.asked++; return links.count(); },
    dataDir, platform: currentPlatform(), secret: (name: string) => secrets[name], store: async (name: string, value: string) => { secrets[name] = value; }, log, market: () => ({ pid: 4321, connected: true, drops: 0 }), nowMs: () => clock.now,
    session: {
      pin, port: fake.port, pollMs: 20, portFreeMs: 200, readEnv: () => undefined, execArgv: [],
      platform: {
        ...sinopacPlatform(),
        // log 寫好了才算在聽：不然跑得太快時，結束後比對的檔還是空的。
        listeners: async () => (existsSync(dirs.logs) && readdirSync(dirs.logs).some((f) => f.endsWith('.log')) ? children.filter(alive).map((c) => ({ pid: c.pid!, address: '127.0.0.1' })) : []),
      },
      spawn: (_file: string, args: readonly string[], o: object) => {
        if (args[0] === 'utils') { logouts++; return nodeSpawn(process.execPath, ['-e', ''], o); }
        const child = nodeSpawn(process.execPath, ['-e', script], o);
        children.push(child);
        // 真的程序結束，它的連線也跟著斷。
        child.once('exit', () => fake.drop());
        return child;
      },
    },
    probe: { sleep: async (ms: number) => { pauses.push(ms); } },
  };
  const probe = createAccountingProbe(options);
  t.after(async () => {
    await probe.close();
    for (const c of children) if (alive(c)) c.kill('SIGKILL');
    await fake.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    assert.deepEqual(fake.violations, [], '沒有清單外、沒帶認證的請求');
  });
  const finish = async (p: AccountingProbe = probe): Promise<ProbeResult> => {
    for (let i = 0; i < 3000; i++) {
      const s = p.command({ action: 'status' }) as ProbeStatus;
      if (!s.running) { assert.ok(s.result, '跑完有結果'); return s.result; }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('等太久');
  };
  const run = (name: string) => { probe.command({ action: 'start', run: name }); return finish(); };
  /** 資料夾裡所有檔的內容。 */
  const files = (dir = dataDir): string => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).map((e) => (e.isDirectory() ? files(join(dir, e.name)) : `${e.name}\n${readFileSync(join(dir, e.name), 'utf8')}`)).join('\n') : '');
  return { fake, links, pauses, dataDir, dirs, probe, options, run, finish, logs, clock, secrets, children, logouts: () => logouts, files, stateFile: join(dataDir, 'accounting-shioaji', 'probe-state.json') };
}

test('試跑：10 個問題都有答案，數字和手算的一樣；結束後帳務的程序關掉、登出，它的檔刪掉，不留東西', async (t) => {
  const s = await setup(t);
  const r = await s.run('test');
  assert.equal(r.failure, undefined);
  assert.deepEqual([r.opened, r.logout, r.saved, r.blocked, r.day, r.time], [true, 'ok', 'none', undefined, '2026-12-28', '15:00']);
  assert.deepEqual(r.market, { samePid: true, connected: true, drops: 0 });
  assert.deepEqual(r.left, { compared: true, files: 1, unread: 0, account: 1, person: 1, name: 0, key: 0, removed: true });
  assert.ok(![s.dirs.logs, s.dirs.work, s.dirs.home, s.stateFile].some((p) => existsSync(p)));
  assert.ok(!s.children.some(alive));
  assert.equal(s.logouts(), 1);
  const p = r.report!;
  assert.deepEqual(p.accounts, { S: 1, F: 1, H: 1, other: 0 });
  assert.deepEqual(p.detail.map((a) => a.label), ['S1', 'F1', 'H1']);
  assert.deepEqual([p.health, p.connections, p.stopped], [{ start: '正常', end: '正常' }, 2, undefined]);
  const [stock, futures, us] = p.detail as [typeof p.detail[0], typeof p.detail[0], typeof p.detail[0]];
  // 往回多久、長期間：三年那一次被默默截短，看得出來。
  assert.deepEqual([stock.realized!.months, stock.realized!.monthsWithRows, stock.realized!.rows, stock.realized!.end, stock.realized!.firstMonth, stock.realized!.outOfRange], [49, 3, 4, 'emptyMonths', '2024-12', 0]);
  assert.deepEqual(stock.realized!.long, { year: { ok: true, rows: 3, monthly: 3, same: true }, threeYears: { ok: true, rows: 2, monthly: 4, same: false } });
  assert.deepEqual([futures.realized!.months, futures.realized!.rows, futures.realized!.end], [24, 0, 'emptyMonths']);
  // 日期、唯一。
  assert.deepEqual(stock.realized!.date, { forms: { day: 4 }, today: 1, future: 0, weekend: 0, first: '2024-12-31', last: '2026-12-28' });
  assert.deepEqual([stock.realized!.duplicates, stock.realized!.seqAcrossDays], [{ dateCodeSeq: 1, plusPriceQuantity: 1, all: 1 }, 1]);
  assert.deepEqual(stock.recent, { rows: 1, onFirstDay: 1 });
  // 庫存與明細。
  assert.deepEqual(stock.positions, { rows: 4, direction: { Buy: 3, Sell: 1 }, cond: { Cash: 2, MarginTrading: 1, ShortSelling: 1 }, lots: { whole: 3, odd: 1, mixed: 0 }, splitCodes: 1, duplicates: 0, unrealized: { Cash: { 扣估的賣出稅: 1, 對不上: 1 }, MarginTrading: { 扣利息欄: 1 } } });
  const { date, ...lots } = stock.lots!;
  assert.deepEqual(date, { forms: { day: 5 }, today: 0, future: 0, weekend: 0, first: '2026-11-02', last: '2026-12-01' });
  assert.deepEqual(lots, {
    positions: 4, checked: 4, empty: 1, sumEqual: 3, codeMismatch: 0, pnlEqual: 3, rows: 5, direction: { Buy: 5 }, cond: { Cash: 4, MarginTrading: 1 }, zeroPrice: 1, zeroFee: 1, exDividend: 0,
    feeOver: 1, duplicates: { dateSeq: 0, dateSeqPrice: 0, all: 0 }, seqAcrossDays: 0, partial: { rows: 1, feeOver: 1 },
  });
  assert.deepEqual([us.lots!.checked, us.lots!.sumEqual, us.lots!.cond], [1, 1, { Trade: 1, NonTrade: 1 }], '美股的小數股數加得起來');
  // 已實現明細：損益、手續費、稅、當沖。
  const d = stock.realizedLots!;
  assert.deepEqual([d.checked, d.empty, d.rows, d.sumEqual, d.codeMismatch, d.dayTradeRows, d.dayTradeSameDay], [4, 0, 4, 4, 0, 2, 2]);
  assert.deepEqual(d.tradeType, { Common: 2, DayTrade: 2 });
  assert.deepEqual(d.byKind, {
    Cash: { checked: 1, pnl: { '扣手續費欄＋稅欄': 1 }, cost: { 價格乘股數: 1 }, fee: { '超過 0.3%': 1 }, tax: { '約 0.3%': 1 } },
    當沖: { checked: 2, pnl: { '扣手續費欄＋稅欄': 2 }, cost: { 價格乘股數: 2 }, fee: { '0.15～0.3%': 2 }, tax: { '約 0.15%': 2 } },
    ShortSelling: { checked: 1, pnl: { '扣手續費欄＋稅欄＋借券費欄': 1 }, cost: { 價格乘股數: 1 }, fee: { '0.15～0.3%': 1 }, tax: { '約 0.3%': 1 } },
  });
  assert.deepEqual(d.duplicates, { dateSeq: 1, dateSeqPrice: 1, all: 1 });
  // 代號、欄位、交割款。
  assert.deepEqual(p.codes, { listOk: true, listTruncated: false, total: 5, found: { TSE: 1, OTC: 1, OES: 1, 查不到: 2 } });
  for (const a of p.detail) for (const [kind, k] of Object.entries(a.kinds)) {
    assert.deepEqual([k.ok, k.errors], [k.calls, {}], `${a.label} ${kind}`);
    if (k.fields) assert.deepEqual(k.fields.missing, [], `${a.label} ${kind} 的欄位齊`);
  }
  assert.equal(stock.kinds.balance!.fields!.extra, 1, '不認得的欄位只數個數');
  assert.deepEqual(stock.settlements!.t, { 'T+0': 1, 'T+1': 1, 'T+2': 1 });
  assert.equal(us.kinds.dividends!.rows, 1);
  assert.equal(probeExit(r), 0);
  assert.deepEqual(verdict(r), { login: true, market: true, accounting: 'all' });
  assert.deepEqual(r.connections, { before: 1, after: 1, waited: 0 });
});

test('永豐那邊的連線：開始前、查詢時、登出後各幾條；沒退回去就每 5 秒再看，最多等一分鐘；問不到就不等', async (t) => {
  const s = await setup(t);
  // 登出後第三次看才退回去。
  s.links.count = () => [2, 3, 3, 2][s.links.asked - 1];
  const slow = await s.run('test');
  assert.deepEqual(slow.connections, { before: 2, after: 2, waited: 10 });
  assert.deepEqual(s.pauses.filter((ms) => ms === 5000), [5000, 5000]);
  assert.ok(probeLines(slow).includes('永豐那邊的連線（一個人最多 5 條）：開始前 2 條、查詢時 2 條、登出 10 秒後 2 條'));
  s.links.asked = 0;
  s.links.count = () => (s.links.asked === 1 ? 2 : 3);
  assert.deepEqual((await s.run('test')).connections, { before: 2, after: 3, waited: 60 });
  s.links.asked = 0;
  s.links.count = () => undefined;
  assert.deepEqual((await s.run('test')).connections, { waited: 0 });
  assert.equal(s.links.asked, 2);
});

test('等永豐那邊的連線退回去時：它的檔已經刪掉；伺服器停下、問連線的卡住不回，都馬上結束', async (t) => {
  const s = await setup(t);
  for (const stuck of [false, true]) {
    let waiting = () => {};
    const reached = new Promise<void>((resolve) => { waiting = resolve; });
    let asked = 0;
    const probe = createAccountingProbe({
      // 查詢之間不等，只有等連線的那一段用真的等法。
      ...s.options, probe: { sleep: (ms: number, signal?: AbortSignal) => (ms === 5000 ? wait(ms, signal!) : Promise.resolve()) },
      connections: async () => {
        if (++asked === 1) return 0;
        waiting();
        return stuck ? new Promise<never>(() => {}) : 1;
      },
    });
    s.fake.closed = [];
    s.fake.soldOut = true;
    s.fake.accounts = s.fake.accounts.slice(0, 1);
    probe.command({ action: 'start', run: 'test' });
    await reached;
    assert.ok(![s.dirs.logs, s.dirs.work, s.dirs.home].some((p) => existsSync(p)), '等之前就刪掉了');
    if (!stuck) await new Promise((r) => setTimeout(r, 50));
    const began = performance.now();
    await probe.close();
    assert.ok(performance.now() - began < 2000, `${stuck ? '卡住' : '等 5 秒'}時停下`);
    assert.equal((probe.command({ action: 'status' }) as ProbeStatus).running, false);
  }
});

test('某一種的明細一律失敗：試 3 次就不再看那一種，別種照樣抽', async (t) => {
  const s = await setup(t);
  const cash = s.fake.closed[0]!;
  const at0 = (back: number) => monthRange('2026-12-28', back).begin;
  s.fake.closed = Array.from({ length: 10 }, (_, back) => [[{ ...cash[0], date: at0(back) }, cash[1]], ...(back >= 3 ? Array.from({ length: 7 }, () => [{ ...cash[0], date: at0(back), cond: 'ShortSelling' }, cash[1]]) : [])] as typeof s.fake.closed).flat();
  s.fake.failDetails.add('ShortSelling');
  const stock = (await s.run('test')).report!.detail[0]!;
  assert.deepEqual([stock.realizedLots!.checked, stock.kinds.realizedDetail!.calls], [10, 13]);
});

test('已實現明細的抽樣：筆數少、日期舊的種類也看得到；筆數多的夠了就每個月一筆，總數有上限', async (t) => {
  const s = await setup(t);
  const cash = s.fake.closed[0]!;
  const short = s.fake.closed.at(-1)!;
  const month = (back: number) => monthRange('2026-12-28', back).begin;
  s.fake.closed = [
    ...Array.from({ length: 60 }, (_, back) => Array.from({ length: 12 }, () => [{ ...cash[0], code: '8804', date: month(back) }, cash[1]] as typeof cash)).flat(),
    ...Array.from({ length: 3 }, () => [{ ...short[0], date: month(50) }, short[1]] as typeof cash),
    [{ ...cash[0], date: month(55), cond: 'MarginTrading' }, cash[1]],
  ];
  const d = (await s.run('test')).report!.detail[0]!.realizedLots!;
  // 現股：前 3 個月 6＋6＋3 筆就夠 15 筆，之後每個月 1 筆；有別種的那兩個月看別種。
  assert.deepEqual(Object.fromEntries(Object.entries(d.byKind).map(([k, v]) => [k, v.checked])), { Cash: 15 + 57 - 2, ShortSelling: 3, MarginTrading: 1 });
  // 還有庫存的那幾檔（8801）最近兩個月多看 20 筆：第 1 個月 20＋6、第 2 個月 20、第 3 個月 1；總數不超過 160。
  s.fake.closed = Array.from({ length: 3 }, (_, back) => Array.from({ length: 30 }, () => [{ ...cash[0], date: month(back) }, cash[1]] as typeof cash)).flat();
  assert.equal((await s.run('test')).report!.detail[0]!.realizedLots!.checked, 47);
  s.fake.closed = Array.from({ length: 180 }, (_, back) => Array.from({ length: 30 }, () => [{ ...cash[0], date: month(back) }, cash[1]] as typeof cash)).flat();
  assert.equal((await s.run('test')).report!.detail[0]!.realizedLots!.checked, 160);
});

test('AC-0-1：帳號、姓名、代號、金額、書號不在結果、印出來的字、log、進度、留下的檔裡（查得到與查不到都一樣）', async (t) => {
  const s = await setup(t);
  const all = await s.run('test');
  s.fake.fail.set('/api/v1/portfolio/margin', { status: 500, code: 'A7654321' });
  const progress: string[] = [];
  s.probe.command({ action: 'start', run: '1' });
  for (;;) {
    const now = s.probe.command({ action: 'status' }) as ProbeStatus;
    if (!now.running) break;
    progress.push(now.progress ?? '');
    await new Promise((r) => setTimeout(r, 5));
  }
  const r = await s.finish();
  assert.equal(r.blocked, undefined);
  assert.equal(r.saved, 'kept');
  assert.ok(s.fake.sent.size > 100, '假的帳務真的送了東西');
  const printed = [JSON.stringify([all, r]), ...probeLines(all), ...probeLines(r), ...s.logs, ...progress].join('\n');
  const kept = s.files();
  assert.ok(kept.includes('"columns"'), '留下的是雜湊');
  for (const word of [...s.fake.sent, s.fake.key, s.fake.secret, ...Object.values(s.secrets)]) {
    // 前後不是數字或小數點才算同一個數；4 個字以上的在留下的檔裡也找（雜湊是十六進位，太短的會剛好撞到）。
    const whole = new RegExp(`(?<![\\d.A-Za-z])${word.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&')}(?![\\d.A-Za-z])`);
    assert.ok(!whole.test(printed), `印出來的有 ${word}`);
    if (word.length >= 4) assert.ok(!whole.test(kept), `留下的檔有 ${word}`);
  }
});

test('AC-0-1：萬一結果裡看得到帳號（例如欄位名稱、錯誤碼帶出來），整份不給', async (t) => {
  const s = await setup(t);
  // 帳號剛好是我們自己會印的字：最後一關照樣擋。
  s.fake.accounts = [{ ...s.fake.accounts[0], username: '對不上' }];
  const r = await s.run('test');
  assert.equal(r.blocked, true);
  assert.equal(r.report, undefined);
  assert.equal(probeExit(r), 1);
  assert.equal(probeLines(r).length, 2);
  // 帳號、身分證字號、金鑰的開頭各試一次。
  for (const over of [{ account_id: 'emptyMonths' }, { person_id: 'emptyMonths' }, { broker_id: 'emptyMonths' }]) {
    s.fake.accounts = [{ ...s.fake.accounts[0], username: '虛構丙丁', broker_id: '9X9Z', account_id: '7654321', person_id: FAKE_PERSON.person_id, ...over }];
    assert.equal((await s.run('test')).blocked, true, JSON.stringify(over));
  }
  const keyed = await setup(t, 'emptyMonths');
  assert.equal((await keyed.run('test')).blocked, true, '金鑰的開頭');
});

test('AC-0-2：不是正式模式、下單鎖沒開，一種帳務都不查；查的時候庫存、已實現與兩種明細都帶 unit=Share', async (t) => {
  const s = await setup(t);
  s.fake.simulation = true;
  assert.equal((await s.run('test')).failure?.reason, 'simulation');
  s.fake.simulation = false;
  s.fake.locked = false;
  const unlocked = await s.run('test');
  assert.deepEqual([unlocked.failure?.reason, unlocked.report, probeExit(unlocked)], ['unlocked', undefined, 1]);
  assert.equal(s.fake.requests.length, 0, '帶金鑰的請求一個都沒送');
  assert.ok(!s.children.some(alive));
  s.fake.locked = true;
  await s.run('test');
  const units = new Map<string, Set<unknown>>();
  for (const q of s.fake.requests) if (/position|profit_loss/.test(q.path)) units.set(q.path, (units.get(q.path) ?? new Set()).add(q.body.unit));
  assert.equal(units.size, 4);
  for (const [path, seen] of units) assert.deepEqual([...seen], ['Share'], path);
});

test('AC-0-3：某一種失敗，其他照查；寫出哪一種、錯誤的種類，不印原文；同一種連續 3 次就不再查', async (t) => {
  const s = await setup(t);
  s.fake.fail.set('/api/v1/portfolio/position_detail', { status: 500, code: 'SessionNotEstablished' });
  s.fake.fail.set('/api/v1/portfolio/account_balance', { status: 403 });
  const r = await s.run('test');
  const stock = r.report!.detail[0]!;
  assert.deepEqual(stock.kinds.positionDetail, { calls: 3, ok: 0, rows: 0, errors: { 'HTTP 500 other，行情連線沒建立': 3 } });
  assert.deepEqual(stock.kinds.balance!.errors, { 'HTTP 403 other，權限': 1 });
  assert.equal(stock.realized!.rows, 4);
  assert.equal(stock.kinds.settlements!.ok, 1);
  const text = probeLines(r).join('\n');
  assert.match(text, /餘額：查不到，0 筆｜錯誤：HTTP 403 other，權限 1/);
  assert.match(text, /帳務查詢：有的查不到/);
  assert.ok(!text.includes('7654321') && !text.includes('balance'));
  assert.equal(probeExit(r), 1);
});

test('每個帳戶的每一種都查不到就停；行情連線斷了但帳務查得到，兩項分開說；被限流馬上停', async (t) => {
  const s = await setup(t);
  for (const path of ['account_balance', 'settlements', 'position_unit', 'profit_loss', 'margin']) s.fake.fail.set(`/api/v1/portfolio/${path}`, { status: 500, code: 'SessionNotEstablished' });
  s.fake.healthy = false;
  const dead = await s.run('test');
  assert.deepEqual([dead.report!.stopped, dead.report!.requests, verdict(dead)], ['failing', 13, { login: true, market: false, accounting: 'none' }]);
  s.fake.fail.clear();
  const alone = await s.run('test');
  assert.deepEqual([verdict(alone), alone.report!.health.end, probeExit(alone)], [{ login: true, market: false, accounting: 'all' }, '在恢復（HTTP 503）', 0]);
  s.fake.fail.set('/api/v1/portfolio/settlements', { status: 429 });
  s.fake.requests.length = 0;
  const limited = await s.run('test');
  assert.equal(limited.report!.stopped, 'limited');
  assert.deepEqual(limited.report!.detail[0]!.kinds.settlements!.errors, { 'HTTP 429 other': 1 }, '讓它停下來的那一次也寫出來');
  assert.equal(s.fake.requests.at(-1)!.path, '/api/v1/portfolio/settlements');
  assert.ok(!s.children.some(alive));
});

test('三次：第 2、3 次只查會變的，比得出哪個欄位變了；第 3 次跑完就把雜湊刪掉', async (t) => {
  const s = await setup(t);
  assert.equal((await s.run('1')).saved, 'kept');
  s.clock.now = at('2026-12-28T20:30');
  s.fake.requests.length = 0;
  const second = await s.run('2');
  assert.equal(second.saved, 'kept');
  assert.ok(second.compare!.length > 5 && second.compare!.every((c) => c.changed.length === 1 && c.changed[0]!.fields!.length === 0 && c.rows[0] === c.rows[1]));
  assert.ok(!s.fake.requests.some((q) => q.path === '/api/v1/portfolio/profit_loss_detail'), '不重跑往回查的部分');
  assert.equal(second.report!.detail[0]!.realized, undefined);
  s.clock.now = at('2026-12-29T08:10');
  s.fake.changed = true;
  const third = await s.run('3');
  assert.equal(third.saved, 'deleted');
  assert.ok(!existsSync(s.stateFile));
  assert.deepEqual(third.report!.detail[0]!.recent, { rows: 1, onFirstDay: 1 });
  assert.deepEqual([...new Set(s.fake.requests.filter((q) => q.path === '/api/v1/portfolio/profit_loss').map((q) => `${q.body.begin_date as string}～${q.body.end_date as string}`))], ['2026-12-21～2026-12-28', '2026-12-21～2026-12-29'], '三次從同一天查起');
  const row = (key: string) => third.compare!.find((c) => c.key === key)!;
  assert.deepEqual(row('S1.balance'), { key: 'S1.balance', rows: [1, 1, 1], changed: [{ run: 1, fields: ['acc_balance'] }, { run: 2, fields: ['acc_balance'] }] }); // leak-ok: 比對結果的鍵，不是金鑰
  assert.deepEqual(row('S1.settlements').changed[0]!.fields, ['amount']);
  assert.deepEqual(row('S1.positions').changed[0]!.fields, []);
  assert.throws(() => s.probe.command({ action: 'start', run: '3' }), /找不到第 1 次/);
});

test('三次的順序與日子不對就不跑，說原因；同時只跑一個；週末不能當第 1 次', async (t) => {
  const s = await setup(t);
  assert.throws(() => s.probe.command({ action: 'start', run: '2' }), /先跑 accounting-probe 1/);
  assert.throws(() => s.probe.command({ action: 'start', run: '4' }), /test、1、2 或 3/);
  assert.throws(() => s.probe.command({}), /看不懂的指令/);
  s.clock.now = at('2026-12-27T15:00');
  assert.throws(() => s.probe.command({ action: 'start', run: '1' }), /週末/);
  s.clock.now = at('2026-12-28T14:59');
  assert.throws(() => s.probe.command({ action: 'start', run: '1' }), /15:00 以後/);
  s.clock.now = at('2026-12-28T15:00');
  s.probe.command({ action: 'start', run: '1' });
  assert.throws(() => s.probe.command({ action: 'start', run: 'test' }), /還在跑/);
  await s.finish();
  assert.throws(() => s.probe.command({ action: 'start', run: '3' }), /隔天早上/);
  assert.throws(() => s.probe.command({ action: 'start', run: '2' }), /20:30 以後/);
  s.clock.now = at('2026-12-29T08:00');
  assert.throws(() => s.probe.command({ action: 'start', run: '2' }), /同一天/);
  s.clock.now = at('2027-01-04T08:00');
  assert.throws(() => s.probe.command({ action: 'start', run: '3' }), /找不到第 1 次/, '放太久的刪掉了');
  assert.ok(!existsSync(s.stateFile));
});

test('第 3 次有一種沒查到：雜湊留著，可以再跑一次', async (t) => {
  const s = await setup(t);
  await s.run('1');
  s.clock.now = at('2026-12-29T08:00');
  s.fake.fail.set('/api/v1/portfolio/margin', { status: 500, times: 1 });
  const once = await s.run('3');
  assert.equal(once.saved, 'kept');
  assert.equal(once.compare!.find((c) => c.key === 'F1.margin')!.changed[0]!.fields, null);
  assert.equal((await s.run('3')).saved, 'deleted');
});

test('伺服器停下：正在跑的探針停掉、帳務的 shioaji 關掉、登出，不再接新的', async (t) => {
  const s = await setup(t);
  s.options.probe.sleep = () => new Promise((r) => setTimeout(r, 30));
  const probe = createAccountingProbe(s.options);
  probe.command({ action: 'start', run: 'test' });
  while (!s.fake.requests.length) await new Promise((r) => setTimeout(r, 5));
  await probe.close();
  const { result } = probe.command({ action: 'status' }) as ProbeStatus;
  assert.ok(result!.report!.stopped === 'cancelled' || result!.report!.stopped === 'ended');
  assert.equal(result!.logout, 'ok');
  assert.ok(!s.children.some(alive));
  assert.throws(() => probe.command({ action: 'start', run: 'test' }), /正在停/);
});

test('上次當掉時留下的檔與過期的雜湊：伺服器啟動時刪掉；還沒過期的留著', async (t) => {
  const s = await setup(t);
  await s.run('1');
  for (const dir of [s.dirs.logs, s.dirs.home]) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'x.log'), '7654321'); }
  // 上次留下的程序（環境變數帶著金鑰）：編號、啟動時間、路徑都對得上才結束它。
  const left = nodeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  s.children.push(left);
  let info;
  while (!(info = await sinopacPlatform().processInfo(left.pid!))) await new Promise((r) => setTimeout(r, 10));
  writeFileSync(s.dirs.stateFile, JSON.stringify({ pid: left.pid, startedAt: info.startedAt, path: info.path }));
  const ended = new Promise((r) => left.once('exit', r));
  const next = createAccountingProbe(s.options);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(existsSync(s.dirs.logs) && alive(left), '只是建立時不清：可能有另一個伺服器正在用');
  await next.begin();
  await ended;
  assert.ok(!existsSync(s.dirs.logs) && !existsSync(s.dirs.home) && existsSync(s.stateFile));
  await next.close();
  s.clock.now = at('2027-01-05T08:00');
  const later = createAccountingProbe(s.options);
  await later.begin();
  assert.ok(!existsSync(s.stateFile));
  await later.close();
});

test('伺服器一直開著：雜湊過了隔天，每小時看的那一次就刪掉；叫任何一個指令也會先刪', async (t) => {
  const s = await setup(t);
  const probe = createAccountingProbe({ ...s.options, expireEveryMs: 20 });
  t.after(() => probe.close());
  probe.command({ action: 'start', run: '1' });
  assert.equal((await s.finish(probe)).saved, 'kept');
  s.clock.now = at('2026-12-29T23:59');
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(existsSync(s.stateFile), '隔天還要用');
  s.clock.now = at('2026-12-30T00:00');
  for (let i = 0; existsSync(s.stateFile) && i < 200; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(!existsSync(s.stateFile));
  s.clock.now = at('2026-12-30T15:00');
  assert.equal((await s.run('1')).saved, 'kept');
  s.clock.now = at('2027-01-01T09:00');
  s.probe.command({ action: 'status' });
  assert.ok(!existsSync(s.stateFile));
});

test('雜湊和算它用的隨機值分開放：留下的檔裡沒有隨機值；重新跑第 1 次就換一個', async (t) => {
  const s = await setup(t);
  await s.run('test');
  assert.equal(s.secrets['sinopac-accounting.probe-salt'], undefined, '試跑不留東西');
  await s.run('1');
  const salt = s.secrets['sinopac-accounting.probe-salt']!;
  assert.match(salt, /^[0-9a-f]{64}$/);
  assert.ok(!s.files().includes(salt));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(s.stateFile, 'utf8')) as object).sort(), ['runs', 'v']);
  await s.run('1');
  assert.notEqual(s.secrets['sinopac-accounting.probe-salt'], salt);
  s.clock.now = at('2026-12-28T20:30');
  assert.ok((await s.run('2')).compare!.every((c) => c.changed[0]!.fields!.length === 0), '第 2 次用同一個');
  delete s.secrets['sinopac-accounting.probe-salt'];
  assert.throws(() => s.probe.command({ action: 'start', run: '2' }), /找不到第 1 次/);
});

test('第 3 次：庫存賣光了沒有明細，照樣算跑完；沒跑第 2 次、超過 08:30 會說', async (t) => {
  const s = await setup(t);
  await s.run('1');
  s.clock.now = at('2026-12-29T08:30');
  s.fake.soldOut = true;
  const third = await s.run('3');
  assert.deepEqual([third.saved, third.notes], ['deleted', ['noSecond', 'late']]);
  assert.match(probeLines(third).join('\n'), /第 2 次（同一天 20:30 以後）沒跑[\s\S]*08:30 以後才跑/);
});

test('一個帳戶都查不到，不拖累別的帳戶：證券照樣往回查；沒有一種查得到的帳戶不往回查', async (t) => {
  const s = await setup(t);
  // 期貨、複委託排在前面，每一種都查不到。
  s.fake.accounts = [s.fake.accounts[1]!, s.fake.accounts[2]!, s.fake.accounts[0]!];
  s.fake.failAccounts = new Set(['7650987', '7651234']);
  const r = await s.run('test');
  assert.equal(r.report!.stopped, undefined);
  const [futures, us, stock] = r.report!.detail as [AccountReport, AccountReport, AccountReport];
  assert.deepEqual([futures.realized, us.realized, stock.realized!.rows, stock.realized!.end], [undefined, undefined, 4, 'emptyMonths']);
  assert.ok(Object.values(futures.kinds).every((k) => k.ok === 0 && Object.keys(k.errors).length === 1));
});

test('查詢之間至少隔半秒、最多跑 15 分鐘（用假的時鐘量）', async () => {
  let now = 0;
  const sentAt: number[] = [];
  const client = {
    get: async (path: string) => { if (path === '/api/v1/auth/accounts') sentAt.push(now); return { ok: true, value: path === '/api/v1/auth/accounts' ? [{ account_type: 'S', broker_id: '9X9Z', account_id: '7654321', signed: true }] : {} }; },
    post: async () => { sentAt.push(now); now += took; return { ok: true, value: [] }; },
  } as unknown as Parameters<typeof runProbe>[0]['client'];
  let took = 0;
  const run = () => runProbe({ client, mode: 'full', today: '2026-12-28', firstDay: '2026-12-28', salt: 's', alive: () => true, nowMs: () => now, sleep: async (ms) => { now += ms; } });
  const fast = await run();
  assert.equal(fast.report.stopped, undefined);
  assert.equal(PACE_MS, 500);
  assert.ok(sentAt.length > 25 && sentAt.slice(1).every((at, i) => at - sentAt[i]! >= 500));
  took = 60_000;
  const began = now;
  assert.equal((await run()).report.stopped, 'tooLong');
  assert.equal(PROBE_MAX_MS, 900_000);
  assert.ok(now - began <= 900_000 + 61_000, '最多再等正在查的那一次');
});

test('伺服器停下時有一個查詢卡著不回：幾秒內關掉帳務的程序，不等它逾時', async (t) => {
  const s = await setup(t);
  s.fake.hang.add('/api/v1/portfolio/settlements');
  s.probe.command({ action: 'start', run: 'test' });
  while (!s.fake.requests.some((q) => q.path === '/api/v1/portfolio/settlements')) await new Promise((r) => setTimeout(r, 5));
  const began = performance.now();
  await s.probe.close();
  assert.ok(performance.now() - began < 6_000, '比 12 秒的保底早');
  assert.ok(!s.children.some(alive));
  assert.equal((s.probe.command({ action: 'status' }) as ProbeStatus).running, false);
});

test('資料夾第一次建立時就設成只有伺服器的帳號讀得到', async (t) => {
  const s = await setup(t);
  const dir = join(s.dataDir, 'accounting-shioaji');
  rmSync(dir, { recursive: true });
  s.options.session.pin.url = 'x';
  const prepared: string[] = [];
  const probe = createAccountingProbe({ ...s.options, platform: { ...currentPlatform(), preparePrivateDir: (d: string) => { prepared.push(d); currentPlatform().preparePrivateDir(d); } }, session: { ...s.options.session, download: async () => new Uint8Array() } });
  probe.command({ action: 'start', run: 'test' });
  assert.equal((await s.finish(probe)).failure?.reason, 'binary');
  assert.deepEqual(prepared, [dir]);
  assert.equal(currentPlatform().checkPrivate(dir, 'dir').ok, true);
});

test('AC-0-1：登入前就結束、還不知道帳號時，輸出裡長得像錯誤碼的帳號不進結果與 log；沒得比的 0 個不當成沒有', async (t) => {
  const s = await setup(t);
  const spawn = s.options.session.spawn;
  s.options.session.spawn = (file, args, o) => (args[0] === 'utils' ? spawn(file, args, o)
    : nodeSpawn(process.execPath, ['-e', `require('fs').writeFileSync(process.env.SJ_LOG_DIR + '/shioaji.log', 'account 7654321'); console.error('error S_9X9Z_7654321 S_9X99 SESSION_CLOSED'); process.exit(3)`], o));
  const r = await s.run('test');
  assert.deepEqual([r.failure?.reason, r.failure?.exit?.code, r.failure?.exit?.codes], ['exited', 3, ['SESSION_CLOSED']]);
  assert.equal(r.left!.compared, false);
  const lines = probeLines(r).join('\n');
  assert.match(lines, /沒辦法比（沒查到帳戶清單/);
  assert.ok(![lines, JSON.stringify(r), ...s.logs].some((text) => text.includes('7654321') || text.includes('9X99')));
  assert.ok(s.logs.some((l) => l.includes('accounting.exited') && l.includes('SESSION_CLOSED')));
});

test('掃它留下的檔：字剛好切在兩段中間也找得到，UTF-16 的也算；金鑰只比開頭', async (t) => {
  const s = await setup(t);
  const script = `const fs = require('fs'); const d = process.env.SJ_LOG_DIR; const pad = 'x'.repeat(1048576 - 3);
    fs.writeFileSync(d + '/a.log', pad + '7654321'); fs.writeFileSync(d + '/b.log', Buffer.from('${FAKE_PERSON.username}', 'utf16le')); fs.writeFileSync(d + '/c.log', '${s.fake.key.slice(0, 10)}')`;
  const spawn = s.options.session.spawn;
  s.options.session.spawn = (file, args, o) => { if (args[0] === 'utils') return spawn(file, args, o); spawnSync(process.execPath, ['-e', script], o); /* 先寫完：忙的時候，三個檔還沒寫完就查完了 */ const c = nodeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], o); s.children.push(c); return c; };
  assert.deepEqual((await s.run('test')).left, { compared: true, files: 3, unread: 0, account: 1, person: 0, name: 1, key: 1, removed: true });
});

test('寫到一半留下的暫存檔：啟動、每小時、叫指令都會清', async (t) => {
  const s = await setup(t);
  const temp = `${s.stateFile}.tmp`;
  const gone = async () => { for (let i = 0; existsSync(temp) && i < 200; i++) await new Promise((r) => setTimeout(r, 10)); return !existsSync(temp); };
  writeFileSync(temp, '{}');
  const probe = createAccountingProbe({ ...s.options, expireEveryMs: 20 });
  t.after(() => probe.close());
  await probe.begin();
  assert.ok(!existsSync(temp));
  writeFileSync(temp, '{}');
  assert.ok(await gone());
  writeFileSync(temp, '{}');
  s.probe.command({ action: 'status' });
  assert.ok(!existsSync(temp));
});

test('第 1 次重跑到一半伺服器停下：前面完整的那一份還在，隨機值也沒換', async (t) => {
  const s = await setup(t);
  await s.run('1');
  const [kept, salt] = [readFileSync(s.stateFile, 'utf8'), s.secrets['sinopac-accounting.probe-salt']];
  s.fake.requests.length = 0;
  s.fake.hang.add('/api/v1/portfolio/settlements');
  s.probe.command({ action: 'start', run: '1' });
  while (!s.fake.requests.some((q) => q.path === '/api/v1/portfolio/settlements')) await new Promise((r) => setTimeout(r, 5));
  await s.probe.close();
  assert.equal((s.probe.command({ action: 'status' }) as ProbeStatus).result!.saved, 'earlier');
  assert.deepEqual([readFileSync(s.stateFile, 'utf8'), s.secrets['sinopac-accounting.probe-salt']], [kept, salt]);
});

test('沒開成的那一次：說前面幾次的還在，可以再跑；隨機值存不進保管處就說，舊的雜湊不會配到新的值', async (t) => {
  const s = await setup(t);
  await s.run('1');
  s.clock.now = at('2026-12-28T20:30');
  s.fake.simulation = true;
  const failed = await s.run('2');
  assert.equal(failed.saved, 'earlier');
  assert.match(probeLines(failed).at(-1)!, /前面幾次的雜湊還在/);
  s.fake.simulation = false;
  assert.equal((await s.run('2')).saved, 'kept');
  s.options.store = async () => { throw new Error('壞了'); };
  const probe = createAccountingProbe(s.options);
  t.after(() => probe.close());
  probe.command({ action: 'start', run: '1' });
  const r = await s.finish(probe);
  assert.deepEqual([r.failure, r.saved, existsSync(s.stateFile)], [{ reason: 'error', detail: 'vault' }, 'none', false]);
  assert.match(probeLines(r).join('\n'), /存不進保管處/);
});

test('正在跑的時候再叫一次啟動時的清理：不結束正在跑的，也不刪它的檔', async (t) => {
  const s = await setup(t);
  s.fake.hang.add('/api/v1/portfolio/settlements');
  s.probe.command({ action: 'start', run: 'test' });
  while (!s.fake.requests.some((q) => q.path === '/api/v1/portfolio/settlements')) await new Promise((r) => setTimeout(r, 5));
  // 假的券商不等那支程式開好就回答：機器忙的時候，它的 log 可能還沒寫。
  while (!existsSync(join(s.dirs.logs, 'shioaji.log'))) await new Promise((r) => setTimeout(r, 5));
  await s.probe.begin();
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(existsSync(join(s.dirs.logs, 'shioaji.log')) && s.children.some(alive));
});

test('接上永豐的來源：accounting-probe 是它的指令；沒有帳務的金鑰就說怎麼存，不啟動', async (t) => {
  const s = await setup(t);
  const vault = createMemoryVault();
  const server = createSinopacServer({ dataDir: s.dataDir, platform: currentPlatform(), production: true, accounting: { session: s.options.session, probe: s.options.probe, nowMs: s.options.nowMs } });
  const stops: (() => Promise<void> | void)[] = [];
  const commands = server.commands({ core: {} as never, vault: () => vault, log: s.options.log, connections: () => 0, storage: {} as never, dataDir: s.dataDir, dailyHistory() {}, holdings() {}, analysis() {}, onStop: (fn) => { stops.push(fn); }, onStopped() {} });
  // 上次留下的檔：建立來源時不碰，來源真的啟動（管理通道已經開好）才清。
  mkdirSync(s.dirs.logs, { recursive: true });
  const adapter = server.createAdapter(() => {}, { secret: () => undefined, log: s.options.log });
  t.after(async () => { adapter.stop(); await server.source?.close(); });
  assert.ok(existsSync(s.dirs.logs));
  adapter.start();
  for (let i = 0; existsSync(s.dirs.logs) && i < 300; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(!existsSync(s.dirs.logs));
  await commands['accounting-probe']!({ action: 'start', run: 'test' });
  let status: ProbeStatus;
  do { await new Promise((r) => setTimeout(r, 10)); status = await commands['accounting-probe']!({ action: 'status' }) as ProbeStatus; } while (status.running);
  assert.equal(status.result!.failure!.reason, 'noKey');
  assert.match(probeLines(status.result!).join('\n'), /set-secret 存 sinopac-accounting\.api-key/);
  assert.equal(s.children.length, 0);
  // 比對用的隨機值真的存進伺服器的保管處。
  for (const name of Object.values(ACCOUNTING_SECRETS)) await vault.set(name, s.secrets[name]!);
  // 連線數是看盤那支問到的；丟錯就當成不知道，照樣跑完。
  const usage = { bytes: 0, limitBytes: 1, remainingBytes: 1 };
  server.source!.usage = async () => ({ ok: true, value: { ...usage, connections: 3 } });
  await commands['accounting-probe']!({ action: 'start', run: '1' });
  do { await new Promise((r) => setTimeout(r, 10)); status = await commands['accounting-probe']!({ action: 'status' }) as ProbeStatus; } while (status.running);
  assert.equal(status.result!.saved, 'kept');
  assert.deepEqual(status.result!.connections, { before: 3, after: 3, waited: 0 });
  server.source!.usage = async () => { throw new Error('x'); };
  await commands['accounting-probe']!({ action: 'start', run: 'test' });
  do { await new Promise((r) => setTimeout(r, 10)); status = await commands['accounting-probe']!({ action: 'status' }) as ProbeStatus; } while (status.running);
  assert.deepEqual([status.result!.opened, status.result!.connections], [true, { waited: 0 }]);
  assert.match(vault.get('sinopac-accounting.probe-salt')!, /^[0-9a-f]{64}$/);
  for (const stop of stops) await stop();
  assert.throws(() => commands['accounting-probe']!({ action: 'start', run: 'test' }), /正在停/);
});

test('損益扣了哪幾項：明細沒有給的賣出稅與平倉手續費用估的；一筆可能不只一種，猜不出來就不猜', () => {
  // 1,000 股、100 買、110 賣：毛利 10,000，買進手續費 142（整數）、賣出 156.75，稅 330。
  const lots = (over: object = {}) => [{ quantity: 1000, price: 100, fee: 142, tax: 0, cost: 100_000, trade_type: 'Common', ...over }];
  const sold = (pnl: number, over: object = {}, parent: object = {}) => realizedParts({ code: '8801', quantity: 1000, price: 110, pnl, cond: 'Cash', ...parent }, lots(over));
  assert.deepEqual([10_000, 9858, 9670, 10_000 - 142 - 330, 10_000 - 142 - 330 - 157, 5000].map((pnl) => sold(pnl)), [
    ['沒扣'], ['扣手續費欄'], ['扣估的賣出稅'], ['扣手續費欄＋估的賣出稅'], ['扣手續費欄＋估的賣出稅＋估的平倉手續費（沒打折）'], ['對不上'],
  ]);
  // 買進手續費打六折（85）：賣出的也打六折（93.5），或沒打折（156.75），分得開。
  assert.deepEqual(sold(10_000 - 85 - 330 - 94, { fee: 85 }), ['扣手續費欄＋估的賣出稅＋估的平倉手續費（照建立時的折扣）']);
  assert.deepEqual(sold(10_000 - 85 - 330 - 157, { fee: 85 }), ['扣手續費欄＋估的賣出稅＋估的平倉手續費（沒打折）']);
  // 兩種賣出手續費不會一起扣。
  assert.deepEqual(sold(10_000 - 85 - 330 - 94 - 157, { fee: 85 }), ['對不上']);
  // 明細有稅就不估；手續費欄已經是買賣兩邊的，也不估賣出的。
  assert.deepEqual(sold(10_000 - 299 - 330, { fee: 299, tax: 330 }), ['扣手續費欄＋稅欄']);
  assert.deepEqual(sold(10_000 - 299 - 330 - 157, { fee: 299, tax: 330 }), ['對不上']);
  // ETF 的稅 0.1%；當沖減半，先賣後買的方向反過來。
  assert.deepEqual(sold(9890, {}, { code: '0099' }), ['扣估的賣出稅']);
  assert.deepEqual(sold(10_000 - 142 - 165, { trade_type: 'DayTrade' }), ['扣手續費欄＋估的賣出稅']);
  assert.deepEqual(sold(-10_000 - 142 - 150, { trade_type: 'DayTrade' }), ['先賣後買：扣手續費欄＋估的賣出稅']);
  assert.deepEqual(sold(5000, { trade_type: 'DayTrade' }), ['對不上']);
  // 資券當沖（種類是融資或融券）的稅不減半。
  assert.deepEqual(sold(10_000 - 142 - 330, { trade_type: 'DayTrade' }, { cond: 'MarginTrading' }), ['扣手續費欄＋估的賣出稅']);
  // 上市、上櫃的權證、ETN、存託憑證 0.1%；債券 ETF 沒有稅。
  for (const code of ['030001', '700001', '020001', '9199', '919999']) assert.deepEqual(sold(10_000 - 142 - 110, {}, { code }), ['扣手續費欄＋估的賣出稅'], code);
  assert.deepEqual(sold(10_000 - 142 - 157, {}, { code: '00999B' }), ['扣手續費欄＋估的平倉手續費（沒打折）']);
  assert.deepEqual(sold(10_000 - 142 - 110, {}, { code: '00999B' }), ['對不上']);
  // 5 批零股每批 8,000 元、手續費各 20 元：不會當成已經含了賣出的。
  const small = Array.from({ length: 5 }, () => ({ quantity: 100, price: 80, fee: 20, tax: 0 }));
  assert.deepEqual(realizedParts({ code: '8801', quantity: 500, price: 100, pnl: 10_000 - 100 - 150 - 71, cond: 'Cash' }, small.map((l) => ({ ...l }))), ['扣手續費欄＋估的賣出稅＋估的平倉手續費（沒打折）']);
  // 融券的上一層如果是賣出價、明細是買回價：110 賣、100 買回。
  assert.deepEqual(sold(10_000 - 142 - 80, { shortselling_fee: 80 }, { cond: 'ShortSelling' }), ['上一層是賣出價：扣手續費欄＋借券費欄']);
  assert.deepEqual(sold(10_000 - 142 - 80 + 40, { interest: 40, shortselling_fee: 80 }, { cond: 'ShortSelling' }), ['上一層是賣出價：扣手續費欄＋利息欄＋借券費欄'], '利息照樣是收進來的');
  // 融資扣利息；融券是賣的時候先賣，利息是收進來的，另有借券費。
  assert.deepEqual(sold(10_000 - 142 - 777, { interest: 777 }, { cond: 'MarginTrading' }), ['扣手續費欄＋利息欄']);
  assert.deepEqual(sold(-10_000 - 142 - 80 + 25, { interest: 25, shortselling_fee: 80 }, { cond: 'ShortSelling' }), ['扣手續費欄＋利息欄＋借券費欄']);
  // 金額太小分不出來；好幾種都對得上就都寫，超過 3 種就不寫。
  assert.deepEqual(realizedParts({ code: '8801', quantity: 1, price: 11, pnl: 1, cond: 'Cash' }, [{ quantity: 1, price: 10, fee: 1, tax: 0 }]), ['分不出來']);
  assert.deepEqual(sold(10_000 - 142 - 330, { interest: 4 }), ['分不出來'], '4 元的利息有沒有扣看不出來');
  assert.deepEqual(sold(10_000 - 142, { interest: 142 }), ['扣手續費欄', '扣利息欄']);
  assert.deepEqual(sold(10_000 - 142, { interest: 142, shortselling_fee: 142, tax: 142 }), ['分不出來']);
  assert.deepEqual(realizedParts({ code: '8801', quantity: 1000, cond: 'Cash' }, lots()), ['缺欄位']);
  // 庫存：照現價算，融券反過來。
  // 庫存的每一批寫的是整批的付出成本。
  const paid = (rows: ReturnType<typeof lots>) => rows.map((row) => ({ ...row, price: row.price * row.quantity }));
  const held = (pnl: number, over: object = {}) => unrealizedParts({ code: '8801', quantity: 1000, price: 100, last_price: 110, pnl, cond: 'Cash', direction: 'Buy', ...over }, paid(lots()));
  assert.deepEqual([10_000, 9670, 10_000 - 142 - 330 - 157].map((pnl) => held(pnl)), [['沒扣'], ['扣估的賣出稅'], ['扣手續費欄＋估的賣出稅＋估的平倉手續費（沒打折）']]);
  assert.deepEqual(held(-10_000 - 300, { cond: 'ShortSelling', direction: 'Sell' }), ['扣估的賣出稅', '扣手續費欄＋估的平倉手續費（沒打折）'], '賣出稅照賣出的金額；兩種剛好差不多就都寫');
  assert.deepEqual(held(1, { quantity: 0 }), ['缺欄位']);
  // 融資只寫自備款的，加上融資金額才是買進的金額；寫全部的不加。
  const own = (price: number) => unrealizedParts({ code: '8801', quantity: 1000, price: 100, last_price: 110, pnl: 10_000 - 142, cond: 'MarginTrading', direction: 'Buy' }, [{ quantity: 1000, price, margintrading_amt: 60_000, fee: 142 }]);
  assert.deepEqual([own(40_000), own(100_000)], [['扣手續費欄'], ['扣手續費欄']]);
  const lent = (pnl: number) => unrealizedParts({ code: '8801', quantity: 1000, price: 100, last_price: 90, pnl, cond: 'ShortSelling', direction: 'Sell' }, paid(lots({ interest: 40 })));
  assert.deepEqual(lent(10_000 - 142 + 40), ['扣手續費欄＋利息欄'], '融券的利息是收進來的');
  // 賣出 6,000 元：手續費不到 20 元算 20 元。
  assert.deepEqual(realizedParts({ code: '8801', quantity: 100, price: 60, pnl: 1000 - 20 - 18 - 20, cond: 'Cash' }, [{ quantity: 100, price: 50, fee: 20, tax: 0 }]), ['扣手續費欄＋估的賣出稅＋估的平倉手續費（沒打折）']);
  assert.deepEqual([{}, { cost: 100_142 }, { cost: 40_000 }, { cost: 0 }].map((o) => costClass(lots(o))), ['價格乘股數', '價格乘股數加手續費', '別的', '0']);
});

test('零件：月份的範圍、日期的寫法、數字、重複、欄位、雜湊、錯誤的說法', () => {
  assert.deepEqual([0, 1, 12].map((n) => monthRange('2026-01-15', n)), [{ begin: '2026-01-01', end: '2026-01-15' }, { begin: '2025-12-01', end: '2025-12-31' }, { begin: '2025-01-01', end: '2025-01-31' }]);
  assert.deepEqual(monthRange('2024-03-31', 1), { begin: '2024-02-01', end: '2024-02-29' });
  assert.deepEqual(['2026-12-28', '20261228', 20261228, '2026-12-28T13:30:00', '2026-12-28 09:00', '2026-13-01', '7654321', '', null].map(readDate), [
    { form: 'day', day: '2026-12-28' }, { form: 'compact', day: '2026-12-28' }, { form: 'compact', day: '2026-12-28' }, { form: 'withTime', day: '2026-12-28' }, { form: 'withTime', day: '2026-12-28' },
    { form: 'other' }, { form: 'other' }, { form: 'empty' }, { form: 'empty' },
  ]);
  assert.deepEqual([num('12.50'), num(3), num('x'), num(''), num(null)], [12.5, 3, undefined, undefined, undefined]);
  assert.equal(duplicateGroups([{ a: 1, b: 1 }, { a: 1, b: 2 }, { a: 1, b: 1 }, { a: 2 }], ['a', 'b']), 1);
  assert.deepEqual(classCounts([{ cond: 'Cash' }, { cond: 'A7654321' }, {}, { cond: '' }], 'cond'), { Cash: 1, 其他: 1, 沒有: 1, 空的: 1 }, '不認得的值不印');
  assert.deepEqual(fieldsReport([{ a: 1, x7654321: 1 }, { a: '1' }], ['a', 'b']), { missing: ['b'], extra: 1, types: { a: 'number|string' } });
  const rows = [{ id: 0, code: '8801', price: 1 }, { id: 1, code: '8802', price: 2 }];
  const base = columnHashes(rows, ['id', 'code', 'price'], 's');
  assert.deepEqual(columnHashes([{ ...rows[1], id: 0 }, { ...rows[0], id: 1 }], ['id', 'code', 'price'], 's'), base, '順序與暫時的編號不影響');
  const moved = columnHashes([rows[0]!, { ...rows[1], price: 3 }], ['id', 'code', 'price'], 's');
  assert.deepEqual([moved.code === base.code, moved.price === base.price], [true, false]);
  assert.notDeepEqual(columnHashes(rows, ['id', 'code', 'price'], 'other'), base, '鹽不一樣就對不起來');
  assert.equal(errorLabel({ kind: 'http', status: 401, code: 'Z299999999' }), 'HTTP 401 other，權限');
  assert.equal(errorLabel({ kind: 'timeout' }), 'timeout');
  assert.deepEqual(compareRuns([{ run: 1, day: '', time: '', print: {} }, { run: 2, day: '', time: '', print: { 'S1.margin': { rows: 1, columns: {} } } }]), [{ key: 'S1.margin', rows: [null, 1], changed: [{ run: 1, fields: null }] }]); // leak-ok: 比對結果的鍵，不是金鑰
});

test('istock-admin accounting-probe：開始後每幾秒問一次、印做到哪裡，跑完印結果與結束代碼；result 再印一次；參數不對印用法', async (t) => {
  const s = await setup(t);
  const dir = mkdtempSync(join(tmpdir(), 'istock-acct-cli-'));
  const platform = currentPlatform();
  platform.preparePrivateDir(dir);
  const channel = createAdminChannel({ dataDir: dir, platform, commands: { 'accounting-probe': s.probe.command } });
  await channel.listen();
  t.after(async () => { await channel.close(); rmSync(dir, { recursive: true, force: true }); });
  const cli = (...args: string[]) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = nodeSpawn(process.execPath, [fileURLToPath(new URL('../src/admin-cli.ts', import.meta.url)), 'accounting-probe', ...args, '--data-dir', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let [out, err] = ['', ''];
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    child.once('close', (code) => resolve({ code, out, err }));
  });
  const [none, bad, missing] = await Promise.all([cli('result'), cli('4'), cli()]);
  assert.deepEqual([none.code, bad.code, missing.code], [1, 2, 2]);
  assert.match(none.err, /還沒跑過/);
  const done = await cli('1');
  assert.equal(done.code, 0, done.err);
  assert.match(done.out, /^開始了[\s\S]*帳務探針 第 1 次｜2026-12-28 15:00\n登入：成功\n行情連線：還在\n帳務查詢：每一種都查得到/);
  const again = await cli('result');
  assert.equal(again.code, 0);
  assert.ok(done.out.endsWith(again.out));
  const order = await cli('3');
  assert.deepEqual([order.code, order.err.trim()], [1, '第 3 次要在第 1 次的隔天早上（08:30 之前）跑']);
});
