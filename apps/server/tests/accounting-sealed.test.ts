// 伺服器用加密的帳務檔（docs/tasks/accounting.md〈加密段〉）：鑰匙放哪裡、不見了怎麼辦、檔壞了或存不進去、刪除、退回時換下來的合併回來。
// 檔本身的格式與斷電在 packages/accounting 的 sealed.test.ts；收集到一半被硬殺在 accounting-crash.test.ts。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isSealed, openAccounting, openReadOnly, SealError } from '@istock/accounting';
import { importedLines, statusLines } from '../src/accounting/collect-report.ts';
import { FILE_KEY } from '../src/accounting/file-key.ts';
import type { ImportStatus } from '../src/accounting/transfer.ts';
import { currentPlatform } from '../src/platform/index.ts';
import { at, collectKit, plainKit } from './support/collect-kit.ts';

const ANCHOR = 'sinopac-accounting.database';
type Kit = Awaited<ReturnType<typeof collectKit>>;
const DAYS = "SELECT DISTINCT trading_day FROM fetch WHERE query = 'balance' AND status = 'ok' ORDER BY 1";
/** 收集一天。 */
async function collect(s: Kit, day = '2026-12-28') {
  s.fake.accounts = s.fake.accounts.filter((a) => a.account_type === 'S');
  s.clock.now = at(`${day}T20:00`);
  await s.on();
  await s.tick();
}
const folder = (s: Kit) => join(s.dataDir, 'accounting');
/** 帳務檔（設定以外的）的內容，拿來比有沒有被動過。 */
const snapshot = (s: Kit) => readdirSync(folder(s), { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && !f.name.startsWith('state.json'))
  .map((f) => join(f.parentPath, f.name)).sort().map((p) => `${p.slice(s.dataDir.length)} ${createHash('sha256').update(readFileSync(p)).digest('hex')}`);
const text = async (s: Kit) => statusLines(await s.status()).join('\n');
const flip = (path: string) => { const bytes = readFileSync(path); bytes[bytes.length - 1]! ^= 1; writeFileSync(path, bytes); };
const keyOf = (s: Kit) => Buffer.from(s.vault.get(FILE_KEY)!, 'base64');
/** 一台 Linux 部署：shioaji 自己寫的檔放 scratch。 */
async function hostKit(t: Parameters<typeof collectKit>[0]) {
  const scratch = mkdtempSync(join(tmpdir(), 'istock-scratch-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const s = await collectKit(t, { platform: { ...currentPlatform(), accountingHost: { scratchDir: scratch } } });
  return { s, scratch };
}

test('AC-E-2 新建的一律加密：鑰匙在保管處、每次都一樣；資料夾裡沒有明文，狀態與 log 裡沒有鑰匙', async (t) => {
  const s = await collectKit(t);
  assert.equal(s.vault.get(FILE_KEY), undefined);
  await collect(s);
  const saved = s.vault.get(FILE_KEY)!;
  assert.equal(keyOf(s).length, 32);
  assert.ok(isSealed(s.dbFile));
  const files = s.files(folder(s));
  for (const word of ['SQLite format', '8801', 'CREATE TABLE', 'sinopac-S1"']) assert.ok(!files.includes(word), word);
  // 只剩正在用的那一份（還沒有前一晚的），一樣認得出是加密的。
  rmSync(`${s.dbFile}.last-good`);
  await s.restart();
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  assert.deepEqual([s.query(DAYS), s.vault.get(FILE_KEY)], [['2026-12-28', '2026-12-29'], saved]);
  assert.match(await text(s), /帳務檔：0\.\d MB，有加密/);
  const said = [s.logs.join('\n'), JSON.stringify(await s.status()), s.files()].join('\n');
  for (const form of [saved, keyOf(s).toString('hex')]) assert.ok(!said.includes(form));
});

test('AC-E-4 鑰匙不見、換成別把、看不懂、存不進去：各說各的原因，不產生新的、不動檔；放回去就接著收集', async (t) => {
  const s = await collectKit(t);
  await collect(s);
  const saved = s.vault.get(FILE_KEY)!;
  const before = snapshot(s);
  s.clock.now = at('2026-12-29T20:00');
  for (const [bad, why] of [['-', /保管處裡卻沒有它的鑰匙/], [Buffer.alloc(32, 9).toString('base64'), /不是這個帳務檔的鑰匙/], ['abc', /鑰匙看不懂/], [Buffer.alloc(31, 9).toString('base64'), /鑰匙看不懂/], [`${saved}=`, /鑰匙看不懂/]] as const) {
    await s.vault.set(FILE_KEY, bad);
    await s.restart();
    const requests = s.fake.requests.length;
    await s.tick();
    assert.match(await text(s), why);
    assert.deepEqual([snapshot(s), s.vault.get(FILE_KEY), s.fake.requests.length], [before, bad, requests], '沒有登入、沒有動檔');
  }
  // 只剩備份是加密的也一樣：不當成全新的。
  await s.vault.set(FILE_KEY, '-');
  mkdirSync(join(folder(s), 'update-backups', 'x'), { recursive: true });
  renameSync(s.dbFile, join(folder(s), 'update-backups', 'x', 'accounting.sqlite'));
  renameSync(`${s.dbFile}.last-good`, join(s.dataDir, 'kept'));
  await s.restart();
  await s.tick();
  assert.equal(existsSync(s.dbFile), false);
  assert.equal(s.vault.get(FILE_KEY), '-');
  renameSync(join(folder(s), 'update-backups', 'x', 'accounting.sqlite'), s.dbFile);
  renameSync(join(s.dataDir, 'kept'), `${s.dbFile}.last-good`);
  await s.vault.set(FILE_KEY, saved);
  await s.restart();
  s.clock.now += 10 * 60_000;
  await s.tick();
  assert.deepEqual(s.query(DAYS), ['2026-12-28', '2026-12-29']);

  const fresh = await collectKit(t);
  const { vault } = fresh;
  for (const set of [() => Promise.reject(new Error('存不進去')), async () => { /* 說好了，其實沒存 */ }]) {
    await fresh.restart({ vault: () => ({ ...vault, set: (name, value) => (name === FILE_KEY ? set() : vault.set(name, value)) }) });
    fresh.clock.now += 86_400_000;
    await collect(fresh, new Date(fresh.clock.now).toISOString().slice(0, 10));
    assert.match(await text(fresh), /帳務檔的鑰匙存不進保管處/);
    assert.equal(existsSync(fresh.dbFile), false);
  }
});

test('AC-E-5 檔壞了：改用前一晚的、狀態寫出來、壞的留著，接著收集；兩份都壞就停下來', async (t) => {
  const s = await collectKit(t);
  await collect(s);
  await s.restart();
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  await s.restart();
  flip(s.dbFile);
  s.clock.now = at('2026-12-30T20:00');
  await s.tick();
  assert.match(await text(s), /2026-12-30 20:00 發現帳務檔壞了（壞的那一份還留著），改用前一晚的接著收集/);
  assert.ok(existsSync(`${s.dbFile}.damaged`));
  assert.deepEqual(s.query(DAYS), ['2026-12-28', '2026-12-30'], '少掉的那一天的餘額補不回來');
  await s.restart();
  assert.match(await text(s), /發現帳務檔壞了/, '重開之後還看得到');
  // 收起來的其實是好的（那時硬碟一時讀不到）：說得出來，也合併得回來。
  flip(`${s.dbFile}.damaged`);
  await s.restart();
  assert.match(await text(s), /之前當成壞掉收起來的帳務檔 accounting\.sqlite\.damaged 有 \d+ 次查詢是現在沒有的（[^）]*2026-12-29）/);
  await s.call('accounting-import', { replaced: true });
  assert.deepEqual(s.query(DAYS), ['2026-12-28', '2026-12-29', '2026-12-30']);
  flip(`${s.dbFile}.damaged`);
  await s.restart();
  assert.doesNotMatch(await text(s), /收起來的/, '讀不了的不用說');
  flip(s.dbFile);
  flip(`${s.dbFile}.last-good`);
  const before = snapshot(s);
  await s.restart();
  assert.match(await text(s), /帳務檔壞了，前一晚的那一份也不能用/);
  assert.deepEqual(snapshot(s), before);

  // 設定檔剛好寫不進去：照樣改用前一晚的，不留著沒關的資料庫。
  flip(`${s.dbFile}.last-good`);
  mkdirSync(join(folder(s), 'state.json.tmp'));
  await s.restart();
  assert.match(await text(s), /發現帳務檔壞了/);
  assert.deepEqual([(await s.status()).dbError, s.logs.join('\n').includes('accounting.restored-unsaved')], [undefined, true]);
  rmSync(join(folder(s), 'state.json.tmp'), { recursive: true });
  flip(`${s.dbFile}.last-good`);

  // 壞到認不出是加密的、整個不見：只是看狀態也馬上換回前一晚的，重開之後還說得出來。
  for (const [damage, why] of [[() => writeFileSync(s.dbFile, 'x'.repeat(100)), /發現帳務檔壞了/], [() => rmSync(s.dbFile), /發現帳務檔不見了/]] as const) {
    flip(`${s.dbFile}.last-good`);
    copyFileSync(`${s.dbFile}.last-good`, s.dbFile);
    damage();
    await s.restart();
    assert.match(await text(s), why);
    assert.ok(isSealed(s.dbFile));
    await s.restart();
    assert.match(await text(s), why);
    flip(`${s.dbFile}.last-good`);
  }
});

test('AC-E-6 收集到一半檔被換成別的、或存不進去：不蓋掉，這次算失敗；下次從硬碟上的接著收集', async (t) => {
  const s = await collectKit(t);
  await collect(s);
  await s.restart();
  const good = join(s.dataDir, 'good');
  copyFileSync(s.dbFile, good);
  const other = join(s.dataDir, 'other');
  (await openAccounting(other, { now: Date.now, key: keyOf(s) })).db.close();
  const run = async (day: string, during: () => void) => {
    let done = false;
    s.fake.override = () => { if (!done) { done = true; during(); } return undefined; };
    s.clock.now = at(`${day}T20:00`);
    await s.tick();
    s.fake.override = undefined;
  };
  await run('2026-12-29', () => copyFileSync(other, s.dbFile));
  let last = (await s.status()).last!;
  assert.deepEqual([last.reason, last.detail, readFileSync(s.dbFile).equals(readFileSync(other))], ['db', 'changed', true]);
  copyFileSync(good, s.dbFile);
  await s.restart();
  // 暫存檔的位置被一個資料夾佔住：寫不進去。
  await run('2026-12-30', () => mkdirSync(`${s.dbFile}.tmp`));
  last = (await s.status()).last!;
  assert.equal(last.reason, 'db');
  assert.match(last.detail!, /^E[A-Z]+$/, '原本的原因，不是後面跟著的');
  assert.ok(readFileSync(s.dbFile).equals(readFileSync(good)));
  rmSync(`${s.dbFile}.tmp`, { recursive: true });
  s.clock.now = at('2026-12-30T21:00');
  await s.tick();
  assert.deepEqual([(await s.status()).last!.reason, s.query(DAYS)], ['ok', ['2026-12-28', '2026-12-30']]);
});

test('AC-E-9b、AC-E-10 原本就有的沒加密的檔照舊；全部刪掉之後新建的才加密，而且換了鑰匙，以前的複本解不開', async (t) => {
  const s = await plainKit(t);
  await collect(s);
  assert.deepEqual([isSealed(s.dbFile), s.vault.get(FILE_KEY), existsSync(`${s.dbFile}.last-good`)], [false, undefined, false]);
  assert.match(await text(s), /MB，沒有加密/);
  await s.call('accounting-delete', { sure: true });
  assert.equal(s.vault.get(FILE_KEY), undefined);
  s.install();
  await collect(s, '2026-12-29');
  assert.ok(isSealed(s.dbFile));
  const [old, copy] = [keyOf(s), join(s.dataDir, 'copy')];
  copyFileSync(s.dbFile, copy);
  await s.call('accounting-delete', { sure: true });
  assert.deepEqual([existsSync(folder(s)), s.vault.get(FILE_KEY)], [false, '-']);
  s.install();
  await collect(s, '2026-12-30');
  assert.ok(!keyOf(s).equals(old));
  assert.throws(() => openReadOnly(copy, undefined, keyOf(s)), (e: unknown) => e instanceof SealError && e.code === 'wrongKey');
});

test('AC-E-2 Linux 部署：沒加密的檔不收、不匯出；shioaji 自己寫的檔不放伺服器的資料夾，查完就刪', async (t) => {
  const { s, scratch } = await hostKit(t);
  const seen: string[] = [];
  s.fake.override = () => { seen.push(s.files(scratch), s.files(s.shioajiDir)); assert.ok(currentPlatform().checkPrivate(join(scratch, readdirSync(scratch)[0]!), 'dir').ok); return undefined; };
  await collect(s);
  assert.ok(isSealed(s.dbFile));
  assert.ok(seen.some((f) => f.includes('7654321')), '假的 shioaji 寫的 log 有帳號');
  assert.ok(seen.every((f, i) => i % 2 === 0 || !f.includes('7654321')), '伺服器的資料夾裡沒有');
  assert.ok(!s.files(scratch).includes('7654321'));
  const out = mkdtempSync(join(tmpdir(), 'istock-export-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  await assert.rejects(s.call('accounting-export', { dir: out }), /主機上不匯出/);
  await s.call('accounting-delete', { sure: true });
  assert.deepEqual([existsSync(folder(s)), readdirSync(scratch)], [false, []]);

  mkdirSync(folder(s));
  (await openAccounting(s.dbFile, { now: Date.now })).db.close();
  const before = snapshot(s);
  s.install();
  await collect(s, '2026-12-29');
  assert.match(await text(s), /主機上的帳務檔沒有加密，不收/);
  assert.deepEqual(snapshot(s), before);
});

test('匯入：沒加密的來源只在記憶體裡讀，硬碟上不留明文；存不進去時整份退回去、剛留的那一份也拿掉', async (t) => {
  const from = await plainKit(t);
  await collect(from, '2026-12-29');
  const s = await collectKit(t);
  await collect(s);
  const names = new Set<string>();
  const watcher = watch(folder(s), (_event, name) => { if (name) names.add(name); });
  t.after(() => watcher.close());
  const args = { path: from.dbFile, sure: ['sinopac-S1'] };
  mkdirSync(`${s.dbFile}.tmp`);
  const before = snapshot(s);
  await assert.rejects(s.call('accounting-import', args), /整份退回去了/);
  assert.deepEqual(snapshot(s), before);
  rmSync(`${s.dbFile}.tmp`, { recursive: true });
  const got = await s.call<ImportStatus>('accounting-import', args);
  assert.ok(!('ask' in got) && got.fetches > 0);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(names.size > 0);
  assert.deepEqual([...names].filter((n) => !/^(accounting\.sqlite(\.tmp|\.last-good(\.tmp)?)?|backups|state\.json(\.tmp)?)$/.test(n)), []);
});

test('加密的檔壞到認不出來、又還沒有前一晚的：有鑰匙就不當成沒加密的，停下來、不建新的', async (t) => {
  const s = await collectKit(t);
  await collect(s);
  rmSync(`${s.dbFile}.last-good`);
  for (const bytes of ['', 'x'.repeat(100)]) {
    writeFileSync(s.dbFile, bytes);
    await s.restart();
    assert.match(await text(s), /帳務檔壞了/);
    assert.equal(readFileSync(s.dbFile, 'latin1'), bytes);
  }
  // 鑰匙也不見了：旁邊還有加密的檔，就不是沒加密的那一種。
  mkdirSync(join(folder(s), 'backups'), { recursive: true });
  writeFileSync(join(folder(s), 'backups', 'x.sqlite'), 'iStock-acct-seal');
  await s.vault.set(FILE_KEY, '-');
  await s.restart();
  assert.match(await text(s), /保管處裡卻沒有它的鑰匙/);
  // 原本就沒加密的壞了：照舊，不產生鑰匙。
  const plain = await plainKit(t);
  await collect(plain);
  // 有鑰匙，檔卻是沒加密的（自己放回來的舊檔）：照沒加密的開。
  await plain.vault.set(FILE_KEY, Buffer.alloc(32, 7).toString('base64'));
  await plain.restart();
  await text(plain);
  assert.equal((await plain.status()).dbError, undefined);
  await plain.vault.set(FILE_KEY, '-');
  writeFileSync(plain.dbFile, 'x'.repeat(100));
  await plain.restart();
  await text(plain);
  assert.equal(plain.vault.get(FILE_KEY), '-');
});

test('退回上一版時換下來的帳務檔：狀態寫出有哪幾天是現在沒有的；合併回來之後不用重新確認帳戶、也不再提', async (t) => {
  const s = await collectKit(t);
  await collect(s);
  await s.restart();
  copyFileSync(s.dbFile, join(s.dataDir, 'older'));
  for (const [day, name] of [['2026-12-29', 'replaced'], ['2026-12-30', 'replaced.2']] as const) {
    s.clock.now = at(`${day}T20:00`);
    await s.tick();
    await s.restart();
    renameSync(s.dbFile, `${s.dbFile}.${name}`);
    copyFileSync(join(s.dataDir, 'older'), s.dbFile);
  }
  let status = await text(s);
  assert.match(status, /accounting\.sqlite\.replaced 有 \d+ 次查詢是現在沒有的（2026-12-29）：不要刪，跑 accounting-import --replaced/);
  assert.match(status, /accounting\.sqlite\.replaced\.2 有 \d+ 次查詢是現在沒有的（2026-12-30）/);
  // 沒加密的旁邊會有 SQLite 自己的檔：不當成另一份。
  writeFileSync(`${s.dbFile}.replaced-wal`, '');
  const anchor = s.vault.get(ANCHOR)!;
  await s.vault.set(ANCHOR, '-');
  await s.restart();
  assert.doesNotMatch(await text(s), /replaced-wal/);
  const unsure = await s.call<ImportStatus>('accounting-import', { replaced: true });
  assert.deepEqual('ask' in unsure ? [] : unsure.confirm, ['sinopac-S1'], '本來就還沒確認的，合併之後還是要確認');
  await s.vault.set(ANCHOR, anchor);
  copyFileSync(join(s.dataDir, 'older'), s.dbFile);
  await s.restart();
  await text(s);
  // 每一份之間都有人按「更新」：不插進來，兩份都合併
  const seen: unknown[] = [];
  let pressing = false;
  s.holdings().onChange(() => { if (pressing) return; pressing = true; s.holdings().refresh(); seen.push(s.holdings().view()!.refresh.state); pressing = false; });
  const logins = s.children.length;
  const got = await s.call<ImportStatus>('accounting-import', { replaced: true });
  assert.deepEqual([[...new Set(seen.slice(0, -1))], s.children.length], [['idle'], logins]);
  await s.idle();
  assert.ok(!('ask' in got) && got.fetches > 0);
  assert.deepEqual([got.confirm, s.query(DAYS)], [[], ['2026-12-28', '2026-12-29', '2026-12-30']]);
  assert.doesNotMatch(importedLines(got).join('\n'), /accounting-confirm/);
  status = await text(s);
  assert.doesNotMatch(status, /replaced/);
  assert.equal(isSealed(join(folder(s), 'backups', readdirSync(join(folder(s), 'backups'))[0]!)), true, '匯入以前留的那一份也是加密的');
  // 讀不了的說原因，也不擋別份。
  flip(`${s.dbFile}.replaced`);
  copyFileSync(join(s.dataDir, 'older'), s.dbFile);
  await s.restart();
  assert.match(await text(s), /accounting\.sqlite\.replaced 現在讀不了（damaged）：不要刪/);
  assert.ok(!('ask' in await s.call<ImportStatus>('accounting-import', { replaced: true })));
  assert.deepEqual(s.query(DAYS), ['2026-12-28', '2026-12-30']);
  await s.call('accounting-delete', { sure: true });
  assert.doesNotMatch(await text(s), /replaced/);
  await assert.rejects((await collectKit(t)).call('accounting-import', { replaced: true }), /沒有換下來的/);
});
