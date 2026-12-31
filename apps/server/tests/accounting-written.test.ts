// 使用者自己寫的（docs/tasks/trade-analysis.md 3.7、AC-T-10）在伺服器這一層：只多了一個標記也備份、也存得住、不用重新確認帳戶；換下來的會提醒、合併得回來；刪得乾淨。
// 表本身的規則在 packages/accounting 的 user.test.ts、upgrade.test.ts；面板的備份在 panel-books-rough.test.ts。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AccountingFormatError, countWritten, openAccounting, openReadOnly, recordSymbol, sealedFormat, setCheckState, writeFeePlans, writeMark, writeReceived } from '@istock/accounting';
import { makeVersion1, VERSION_1 } from '../../../packages/accounting/tests/support/kit.ts';
import { importedLines, statusLines, summaryLines } from '../src/accounting/collect-report.ts';
import { openAccountingDb } from '../src/accounting/db.ts';
import type { ImportStatus } from '../src/accounting/transfer.ts';
import { backupUserData, restoreUserData, sameFormats } from '../src/platform/linux/manager/backup.ts';
import { currentPlatform } from '../src/platform/index.ts';
import { powershellExe } from '../src/platform/windows/system.ts';
import { openTestStorage, tempDir } from './harness.ts';
import { allSealed, change, collected, confirmed, KEY, ownKey, pc } from './support/books-kit.ts';
import type { Books } from './support/books-kit.ts';
import { at, collectKit } from './support/collect-kit.ts';

const D28 = '2026-12-28';
const T = at('2026-12-28T21:00') * 1000;
const MARK = 'TWSE:000011';
const text = async (s: Books) => statusLines(await s.status()).join('\n');
const written = (s: Books) => [s.query('SELECT instrument, mark FROM v_holding_mark'), s.query('SELECT instrument, amount FROM v_dividend_received'), s.query('SELECT from_day, discount FROM v_fee_plan')];
const backups = (s: Books) => { const dir = join(s.dataDir, 'accounting', 'backups'); return existsSync(dir) ? readdirSync(dir) : []; };
const done = (got: ImportStatus) => { assert.ok(!('ask' in got)); return got; };

test('從另一台匯入、只多了使用者寫的一筆：匯入前留一份、關掉再開還在、核對一模一樣、說得出加了幾筆、不用重新確認帳戶；只多了代號的也存得住', async (t) => {
  const from = await collected(await collectKit(t), D28);
  const s = await collectKit(t);
  const file = join(tempDir(t), 'sent');
  let given: { bytes: ArrayBuffer } | undefined;
  const send = async () => { rmSync(file, { force: true }); await from.restart(); await pc(from).backup(file, KEY); const got = done(await pc(s).import(file, KEY, async () => true)); given = s.books().view()?.books; await from.restart(); await s.restart(); return got; };
  await send();
  await confirmed(s);
  await s.restart();
  assert.deepEqual([(await s.status()).confirm, backups(s)], [[], []]);
  await s.restart();
  await change(from, (db) => writeMark(db, MARK, 'long', { at: T }));
  const got = await send();
  assert.deepEqual([got.fetches, got.rows, got.marks, got.confirm, got.checked!.missing, got.checked!.same], [0, 0, 1, [], 0, true]);
  assert.equal(got.checked!.summary.marks, 1);
  assert.match(new TextDecoder().decode(given!.bytes), /"mark":"long"/, '給交易分析的也換成新的');
  const said = importedLines(got).join('\n');
  assert.match(said, /^匯入好了：加了 1 筆你自己寫的，整理層重算過了\n核對：檔裡的每一筆這裡都找得到，兩份內容完全一樣\n/);
  assert.doesNotMatch(said, /沒有加東西|accounting-confirm|只能有一台/);
  assert.match(summaryLines(got.checked!.summary).join('\n'), /自己寫的 1 筆[^]*格式第 2 版/);
  // 存到硬碟了，不是只在記憶體裡；匯入前的那一份沒有它。
  assert.deepEqual(written(s)[0], [`${MARK} long`]);
  assert.equal(backups(s).length, 1);
  const before = s.openDb(join(s.dataDir, 'accounting', 'backups', backups(s)[0]!));
  assert.equal(countWritten(before), 0);
  before.close();
  assert.deepEqual((await s.status()).confirm, []);
  await s.restart();
  await change(from, (db) => recordSymbol(db, { source: 'sinopac', symbol: '8803', venue: 'TWSE', name: '虛構三', currency: 'TWD', priceDecimals: 2, quantityDecimals: 0, multiplier: 1, observedDay: D28, observedAt: T }));
  const facts = await send();
  assert.deepEqual([facts.checked!.same, facts.symbols, facts.confirm], [true, 1, []]);
  assert.match(importedLines(facts)[0]!, /加了 1 個代號，/);
  assert.deepEqual(s.query("SELECT name FROM symbol_fact WHERE symbol = '8803'"), ['虛構三']);
  // 再傳一次同樣的：真的沒有加。
  assert.match(importedLines(await send()).join('\n'), /沒有加東西/);
  allSealed(s);
});

test('加密的檔從第 1 版更新、新版開不好由管家換回：舊程式開得了；更新回來會提醒寫過的東西還沒合併，只寫了一個標記也一樣；硬碟上從頭到尾沒有沒加密的', { skip: process.platform === 'linux' ? false : '管家只在 Linux', timeout: 60_000 }, async (t) => {
  const NEW = 'b'.repeat(40);
  const s = await collected(await collectKit(t), D28);
  (await openTestStorage({ dir: s.dataDir })).close();
  await s.restart();
  // 換成舊程式寫的樣子。
  const now = s.openDb();
  await makeVersion1(`${s.dbFile}.v1`, now, ownKey(s));
  now.close();
  rmSync(`${s.dbFile}.last-good`);
  renameSync(`${s.dbFile}.v1`, s.dbFile);
  const fetches = () => s.query('SELECT COUNT(*) FROM fetch')[0];
  backupUserData(s.dataDir, NEW);
  // 每一輪：新版打開（升級）、使用者寫了東西，然後被判定開不好。第一輪只寫一個標記，第二輪什麼都寫。
  const writes = [
    (db: Parameters<typeof writeMark>[0]) => writeMark(db, MARK, 'long', { at: T }),
    (db: Parameters<typeof writeMark>[0]) => { writeReceived(db, { account: 'sinopac-S1', instrument: MARK, exDay: '2026-07-15' }, 1234, { at: T }); writeFeePlans(db, 'sinopac-S1', [{ from: '2026-01-01', discount: 0.6, minFee: 20, basis: 'auto' }], { at: T }); setCheckState(db, 'x', { handled: true, at: T }); },
  ];
  for (const [i, write] of writes.entries()) {
    assert.equal(sealedFormat(s.dbFile), 1);
    assert.doesNotMatch(await text(s), /打不開/);
    await s.restart();
    assert.equal(sealedFormat(s.dbFile), 2);
    await change(s, write);
    assert.ok(!sameFormats(s.dataDir, NEW));
    assert.deepEqual(restoreUserData(s.dataDir, NEW), ['accounting.sqlite']);
    allSealed(s);
    const aside = `${s.dbFile}.replaced${i ? `.${i + 1}` : ''}`;
    assert.deepEqual([sealedFormat(s.dbFile), sealedFormat(aside)], [1, 2]);
    // 舊程式：自己的開得了，換下來的說太新、不動它。
    const old = await openAccounting(s.dbFile, { now: Date.now, key: ownKey(s), migrations: VERSION_1 });
    assert.equal(old.db.prepare('SELECT COUNT(*) AS n FROM fetch').get()!.n, Number(fetches()));
    old.db.close();
    assert.throws(() => openReadOnly(aside, 1, ownKey(s)), (e: unknown) => e instanceof AccountingFormatError && e.code === 'tooNew');
  }
  // 更新回來。
  const status = await text(s);
  assert.match(status, /退回上一版時換下來的帳務檔 accounting\.sqlite\.replaced 有 1 筆你自己寫的是現在沒有的：不要刪，跑 accounting-import --replaced/);
  assert.match(status, /accounting\.sqlite\.replaced\.2 有 3 筆你自己寫的是現在沒有的：/);
  assert.doesNotMatch(status, /000011|1234/, '只說幾筆');
  const got = done(await s.call<ImportStatus>('accounting-import', { replaced: true }));
  assert.deepEqual([got.fetches, got.marks, got.confirm], [0, 4, []]);
  assert.match(importedLines(got).join('\n'), /加了 4 筆你自己寫的/);
  assert.doesNotMatch(await text(s), /replaced/);
  await s.restart();
  assert.deepEqual([written(s), s.query('SELECT item_id FROM check_state')], [[[`${MARK} long`], [`${MARK} 1234`], ['2026-01-01 0.6']], ['x']]);
  allSealed(s);
  // 全部刪掉：寫過的也找不到了。
  await s.call('accounting-delete', { sure: true });
  assert.equal(existsSync(join(s.dataDir, 'accounting')), false);
});

/** 安裝說明第 12 步「退回更新前」第 4 步要貼的那一段，原樣拿來跑；只把查服務換成假的。 */
const ROLLBACK = /更新之後開不好，要退回更新前[^]*?```powershell\n([^]*?)\n *```/.exec(readFileSync(new URL('../../../installer/README.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n'))?.[1];
const shell = process.platform === 'win32' ? powershellExe() : process.env.ISTOCK_PWSH ?? 'pwsh';
const noShell = spawnSync(shell, ['-NoProfile', '-Command', 'exit 0']).status !== 0;

test('Windows 電腦更新後照安裝說明退回：沒加密的檔換回升級前的那一份，舊程式開得了；伺服器沒停、已經換過都不動；更新回來合併得回', { skip: noShell && !process.env.CI ? '這台沒有 PowerShell' : false, timeout: 120_000 }, async (t) => {
  assert.ok(ROLLBACK, '安裝說明裡找不到那一段');
  const s = await collected(await collectKit(t), D28);
  await s.restart();
  const now = s.openDb();
  await makeVersion1(`${s.dbFile}.v1`, now);
  now.close();
  rmSync(`${s.dbFile}.last-good`, { force: true });
  renameSync(`${s.dbFile}.v1`, s.dbFile);
  // 更新：新版一打開就升級、先留一份；使用者又寫了一筆。開著不關，讓 -wal 留在旁邊，像是當掉的。
  await change(s, (db) => writeMark(db, MARK, 'long', { at: T }));
  assert.equal(backups(s).length, 1);
  const live = new DatabaseSync(s.dbFile);
  live.exec('PRAGMA wal_autocheckpoint = 0');
  writeReceived(live, { account: 'sinopac-S1', instrument: MARK, exDay: '2026-07-15' }, 1234, { at: T });
  const crashed = ['', '-wal', '-shm'].map((part) => [part, readFileSync(s.dbFile + part)] as const);
  live.close();
  for (const [part, bytes] of crashed) writeFileSync(s.dbFile + part, bytes);

  const programData = tempDir(t);
  mkdirSync(join(programData, 'iStock', 'data'), { recursive: true });
  symlinkSync(s.dataDir, join(programData, 'iStock', 'data', 'istock'), 'junction');
  const dir = dirname(s.dbFile);
  const files = () => readdirSync(dir).sort();
  const paste = (service: string) => {
    const script = `[Console]::OutputEncoding = [Text.Encoding]::UTF8\nfunction Get-Service { [pscustomobject]@{ Status = '${service}' } }\n${ROLLBACK}`;
    const got = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', env: { ...process.env, ProgramData: programData } });
    return { ok: got.status === 0, said: got.stdout };
  };
  const before = files();
  assert.equal(paste('Running').ok, false);
  assert.deepEqual(files(), before);
  const { ok, said } = paste('Stopped');
  assert.deepEqual([ok, said.trim()], [true, `換回來了：${backups(s)[0]}`]);
  assert.equal(paste('Stopped').ok, false, '第二次不再換');
  for (const part of ['', '-wal', '-shm']) assert.ok(existsSync(`${s.dbFile}.replaced${part}`), part);
  assert.deepEqual(files().filter((name) => /restoring|sqlite-/.test(name)), []);

  // 舊程式：換回來的開得了，換下來的說太新。
  const old = await openAccounting(s.dbFile, { now: Date.now, migrations: VERSION_1 });
  assert.ok(Number(old.db.prepare('SELECT COUNT(*) AS n FROM fetch').get()!.n) > 0);
  old.db.close();
  assert.throws(() => openReadOnly(`${s.dbFile}.replaced`, 1), (e: unknown) => e instanceof AccountingFormatError && e.code === 'tooNew');
  // 更新回來：提醒，再照說明合併；當掉前最後寫的那一筆也在。
  assert.match(await text(s), /accounting\.sqlite\.replaced 有 2 筆你自己寫的是現在沒有的：/);
  assert.equal(done(await s.call<ImportStatus>('accounting-import', { replaced: true })).marks, 2);
  assert.doesNotMatch(await text(s), /replaced/);
  await s.restart();
  assert.deepEqual(written(s).slice(0, 2), [[`${MARK} long`], [`${MARK} 1234`]]);
});

test('換下來的是第 1 版的檔：升級了再比，那個檔不動', async (t) => {
  const s = await collected(await collectKit(t), D28);
  await s.restart();
  const older = join(s.dataDir, 'older');
  copyFileSync(s.dbFile, older);
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  await s.restart();
  const now = s.openDb();
  await makeVersion1(`${s.dbFile}.replaced`, now, ownKey(s));
  now.close();
  rmSync(`${s.dbFile}.replaced.last-good`, { force: true });
  copyFileSync(older, s.dbFile);
  assert.match(await text(s), /accounting\.sqlite\.replaced 有 \d+ 次查詢是現在沒有的（2026-12-29）/);
  assert.equal(sealedFormat(`${s.dbFile}.replaced`), 1);
  assert.ok(done(await s.call<ImportStatus>('accounting-import', { replaced: true })).fetches > 0);
  assert.doesNotMatch(await text(s), /replaced/);
  assert.equal(sealedFormat(`${s.dbFile}.replaced`), 1);
});

test('核對時少了使用者寫的、少了代號都數得出來；現在這一份只有使用者寫的，匯入前也留一份', async (t) => {
  const dir = tempDir(t);
  const make = async (name: string, fill: (db: Parameters<typeof writeMark>[0]) => unknown) => { const file = join(dir, name); mkdirSync(dirname(file), { recursive: true }); const { db, save } = await openAccounting(file, { now: Date.now, key: KEY }); fill(db); save(); db.close(); return file; };
  const mine = await make('mine/accounting.sqlite', (db) => writeMark(db, MARK, 'trade', { at: T }));
  const other = await make('other', (db) => { writeMark(db, MARK, 'long', { at: T + 1 }); setCheckState(db, 'x', { handled: true, at: T }); recordSymbol(db, { source: 'sinopac', symbol: '8803', venue: 'TWSE', name: '虛構三', currency: 'TWD', priceDecimals: 2, quantityDecimals: 0, multiplier: 1, observedDay: D28, observedAt: T }); });
  const db = await openAccountingDb(mine, currentPlatform().preparePrivateDir, KEY);
  try {
    const before = await db.call('check', { path: other, key: KEY });
    assert.deepEqual([before.missing, before.same], [3, false]);
    await db.call('import', { path: other, sure: [], own: false, key: KEY });
    assert.equal((await db.call('check', { path: other, key: KEY })).missing, 0);
  } finally { await db.close(); }
  const [kept] = readdirSync(join(dir, 'mine', 'backups'));
  const old = openReadOnly(join(dir, 'mine', 'backups', kept!), undefined, KEY);
  assert.deepEqual(old.prepare('SELECT mark FROM v_holding_mark').all().map((r) => r.mark), ['trade']);
  old.close();
});
