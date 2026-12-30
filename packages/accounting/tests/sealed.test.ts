import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs, { copyFileSync, existsSync, linkSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AccountingFormatError, exportDatabase, exportSealed, importDatabase, ImportError, isSealed, openAccounting, openReadOnly, rebuild, reseal, sealedFormat, SealError, setCheckState, summarize } from '../src/index.ts';
import type { OpenOptions } from '../src/index.ts';
import { MIGRATIONS } from '../src/schema.ts';
import { damagedOf, lastGoodOf, openSealed as openFile, readSealed, writeSealed } from '../src/sealed.ts';
import type { SaveStep, SealCode } from '../src/sealed.ts';
import { loadSample, playSample } from '../src/sample.ts';
import { all, at, dumpDerived, dumpRaw, NOW, open, openLot, position, positionsRound, record, tempDir } from './support/kit.ts';

const KEY = createHash('sha256').update('測試用的鑰匙').digest();
const OTHER = createHash('sha256').update('另一把').digest();
const STEPS: SaveStep[] = ['writing', 'written', 'checked', 'linked', 'kept', 'renamed'];
/** 檔頭每一段從第幾個位元組開始。 */
const OFFSET = { magic: 0, version: 16, format: 20, keyId: 24, nonce: 32, text: 44 };

const openSealed = (path: string, more: Partial<OpenOptions> = {}) => openAccounting(path, { now: NOW, key: KEY, ...more });
const sealError = (code: SealCode) => (e: unknown) => e instanceof SealError && e.code === code;
const newPath = () => join(tempDir(), 'accounting.sqlite');
/** 加 n 筆、各存一次，關掉。 */
async function grow(path: string, count: number, more?: Partial<OpenOptions>): Promise<void> {
  const { db, save } = await openSealed(path, more);
  const from = rowsIn(db);
  for (let n = from; n < from + count; n++) { record(db, { query: 'balance', fetchedAt: at('2026-03-02') + n * 86_400_000_000, rows: [{ n }] }); save(); }
  db.close();
}
const rowsIn = (db: DatabaseSync) => Number(all(db, 'SELECT COUNT(*) AS n FROM fetch')[0]!.n);
const rowsAt = (path: string, key = KEY) => { const db = openReadOnly(path, undefined, key); try { return rowsIn(db); } finally { db.close(); } };
/** 資料夾裡每個檔的內容，拿來比有沒有被動過。 */
const snapshot = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => { const p = join(f.parentPath, f.name); return `${p} ${createHash('sha256').update(readFileSync(p)).digest('hex')}`; }).sort();
const flip = (path: string, offset: number) => { const bytes = readFileSync(path); const i = offset < 0 ? bytes.length + offset : offset; bytes[i]! ^= 1; writeFileSync(path, bytes); };
const small = () => playSample({ until: '2026-03-10', collectFrom: '2026-03-02', trades: [
  { day: '2026-03-02', act: 'open', symbol: '9101', quantity: 2000, price: 5000 }, { day: '2026-03-03', act: 'close', symbol: '9101', quantity: 1000, price: 5200 }, { day: '2026-03-04', act: 'open', symbol: '9102', quantity: 1000, price: 3000 },
] });

describe('開檔與存檔', () => {
  test('存了再打開，內容一樣；寫到硬碟的每一個檔都沒有明文與 SQLite 的檔頭', async () => {
    const path = newPath();
    const { db, save, recovered } = await openSealed(path);
    assert.equal(recovered, undefined);
    assert.ok(isSealed(path), '新的馬上存一次');
    loadSample(db, small());
    rebuild(db);
    save();
    save();
    const [raw, derived] = [dumpRaw(db), dumpDerived(db)];
    assert.equal(all(db, 'PRAGMA temp_store')[0]!.temp_store, 2);
    db.close();
    const again = await openSealed(path);
    assert.deepEqual([dumpRaw(again.db), dumpDerived(again.db)], [raw, derived]);
    again.db.close();
    assert.deepEqual(readdirSync(dirname(path)).sort(), ['accounting.sqlite', 'accounting.sqlite.last-good']);
    for (const name of readdirSync(dirname(path))) for (const word of ['SQLite format', '9101', 'sample-1', '"code"', 'CREATE TABLE']) assert.ok(!readFileSync(join(dirname(path), name)).includes(word), `${name}：${word}`);
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
  });
  test('沒存的不算；交易還開著不能存', async () => {
    const path = newPath();
    await grow(path, 1);
    const { db, save } = await openSealed(path);
    db.exec('BEGIN');
    record(db, { query: 'balance', fetchedAt: at('2026-04-02'), rows: [{ a: 1 }] });
    assert.throws(save, TypeError);
    db.exec('COMMIT');
    db.close();
    assert.equal(rowsAt(path), 1);
  });
  test('有沒有給鑰匙和檔對不上：拒絕、不動它', async () => {
    const [sealed, plain] = [newPath(), newPath()];
    await grow(sealed, 1);
    (await open(plain)).close();
    const before = [snapshot(dirname(sealed)), snapshot(dirname(plain))];
    await assert.rejects(openAccounting(sealed, { now: NOW }), sealError('needKey'));
    assert.throws(() => openReadOnly(sealed), sealError('needKey'));
    await assert.rejects(openSealed(plain), sealError('plain'));
    assert.throws(() => openReadOnly(plain, undefined, KEY), sealError('plain'));
    assert.throws(() => openReadOnly(newPath(), undefined, KEY), AccountingFormatError);
    await assert.rejects(openSealed(sealed, { key: KEY.subarray(1) }), TypeError);
    assert.deepEqual([snapshot(dirname(sealed)), snapshot(dirname(plain))], before);
    assert.deepEqual([isSealed(sealed), isSealed(plain), isSealed(newPath()), sealedFormat(sealed), sealedFormat(plain)], [true, false, false, MIGRATIONS.length, undefined]);
  });
  test('唯讀的改不了', async () => {
    const path = newPath();
    await grow(path, 1);
    const file = openFile(path, KEY, { supported: MIGRATIONS.length, readOnly: true });
    assert.throws(() => file.save(file.content!), TypeError);
    const db = openReadOnly(path, undefined, KEY);
    assert.throws(() => db.exec('DELETE FROM meta'), /readonly/);
    db.close();
  });
  test('AC-E-4 換成別把鑰匙：拒絕，資料夾一個位元都沒變；換回來照常', async () => {
    const path = newPath();
    await grow(path, 2);
    await grow(path, 1);
    const before = snapshot(dirname(path));
    await assert.rejects(openSealed(path, { key: OTHER }), sealError('wrongKey'));
    assert.deepEqual(snapshot(dirname(path)), before);
    assert.equal(rowsAt(path), 3);
  });
  test('升級：先照抄一份加密的，升到一半失敗硬碟上的不變；比程式新的不打開', async () => {
    const path = newPath();
    await grow(path, 1);
    const before = readFileSync(path);
    await assert.rejects(openSealed(path, { migrations: [...MIGRATIONS, () => { throw new Error('壞掉'); }] }), /壞掉/);
    assert.ok(readFileSync(path).equals(before));
    // 存不進去的：每次都把剛抄的刪掉，不會一直疊；換好名才出錯的，硬碟上已經是新的，那一份要留著。
    const more = [...MIGRATIONS, () => {}];
    const stopAt = (step: SaveStep) => openSealed(path, { migrations: more, onStep: (s) => { if (s === step) throw new Error('存不進去'); } });
    for (const step of ['writing', 'written', 'kept'] as const) await assert.rejects(stopAt(step), /存不進去/);
    assert.deepEqual([readdirSync(join(dirname(path), 'backups')), sealedFormat(path)], [[], MIGRATIONS.length]);
    const other = newPath();
    copyFileSync(path, other);
    await assert.rejects(openSealed(other, { migrations: more, onStep: (s) => { if (s === 'renamed') throw new Error('存不進去'); } }), /存不進去/);
    assert.deepEqual([readdirSync(join(dirname(other), 'backups')).length, sealedFormat(other)], [1, MIGRATIONS.length + 1]);
    const up = await openSealed(path, { migrations: [...MIGRATIONS, (d) => d.exec('CREATE TABLE extra (a)')] });
    up.db.close();
    assert.equal(sealedFormat(path), MIGRATIONS.length + 1);
    assert.ok(readFileSync(up.backupPath!).equals(before));
    const now = snapshot(dirname(path));
    await assert.rejects(openSealed(path), (e: unknown) => e instanceof AccountingFormatError && e.code === 'tooNew');
    assert.deepEqual(snapshot(dirname(path)), now);
  });
});

describe('AC-E-5 檔壞了、前一晚的', () => {
  test('每一段改一個位元、截短、空的：改用前一晚的，壞的留著；之後照常存', async () => {
    const good = newPath();
    await grow(good, 2);
    await grow(good, 1);
    const size = statSync(good).size;
    const cases: [string, (path: string) => void][] = [
      ...(['magic', 'format', 'keyId', 'nonce', 'text'] as const).map((part): [string, (p: string) => void] => [part, (p) => flip(p, OFFSET[part])]),
      ['密文的中間', (p) => flip(p, Math.floor(size / 2))], ['驗證碼', (p) => flip(p, -1)], ['少一個位元組', (p) => truncateSync(p, size - 1)], ['只剩一半', (p) => truncateSync(p, Math.floor(size / 2))],
      ['只剩檔頭', (p) => truncateSync(p, OFFSET.text)], ['空的', (p) => truncateSync(p, 0)], ['後面多一個', (p) => writeFileSync(p, Buffer.concat([readFileSync(p), Buffer.from([0])]))],
    ];
    for (const [name, damage] of cases) {
      const path = newPath();
      copyFileSync(good, path);
      copyFileSync(lastGoodOf(good), lastGoodOf(path));
      damage(path);
      const bytes = readFileSync(path);
      const files = snapshot(dirname(path));
      assert.equal(rowsAt(path), 2, name);
      assert.deepEqual(snapshot(dirname(path)), files, '唯讀的不動檔');
      const got = await openSealed(path);
      assert.deepEqual([got.recovered, rowsIn(got.db)], ['damaged', 2], name);
      assert.ok(readFileSync(`${path}.damaged`).equals(bytes), name);
      assert.equal(damagedOf(path), `${path}.damaged.2`, '再壞一次不蓋掉它');
      record(got.db, { query: 'balance', fetchedAt: at('2026-05-02'), rows: [{ a: 1 }] });
      got.save();
      got.db.close();
      assert.deepEqual([rowsAt(path), rowsAt(lastGoodOf(path))], [3, 2], '存了之後，前一晚的還是原來那一份');
    }
  });
  test('硬碟剛好壞在檔的開頭（讀取錯誤）：也算壞了，改用前一晚的', { skip: process.platform !== 'linux' }, async () => {
    const path = newPath();
    await grow(path, 2);
    await grow(path, 1);
    unlinkSync(path);
    symlinkSync('/proc/self/mem', path); // 讀開頭就是 EIO
    assert.equal(isSealed(path), false);
    const got = await openSealed(path);
    assert.deepEqual([got.recovered, rowsIn(got.db)], ['damaged', 2]);
    got.db.close();
  });
  test('換名一時被別的程式擋住（Windows 的防毒）：等一下再試；一直不行才算失敗，硬碟上還是原本的', async (t) => {
    const path = newPath();
    await grow(path, 1);
    const real = fs.renameSync;
    let refuse = 0;
    let calls = 0;
    t.mock.method(fs, 'renameSync', (from: string, to: string) => { calls++; if (refuse-- > 0) throw Object.assign(new Error('占住'), { code: 'EPERM' }); real(from, to); });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    refuse = 2;
    await grow(path, 1);
    assert.deepEqual([calls, rowsAt(path)], [4, 2], '前一晚的與正式的各換一次，多試兩次');
    refuse = Infinity;
    await assert.rejects(grow(path, 1), (e: { code?: string }) => e.code === 'EPERM');
    assert.equal(rowsAt(path), 2);
  });
  test('匯入完再存一次：前一晚的也換成匯入以後的，和正在用的不是同一份；平常的存檔不換', async () => {
    const path = newPath();
    const { db, save } = await openSealed(path);
    record(db, { query: 'balance', fetchedAt: at('2026-05-02'), rows: [{ a: 1 }] });
    save();
    save();
    assert.equal(existsSync(lastGoodOf(path)) && rowsAt(lastGoodOf(path)), 0);
    save(true);
    db.close();
    assert.deepEqual([rowsAt(path), rowsAt(lastGoodOf(path))], [1, 1]);
    assert.notEqual(statSync(path).ino, statSync(lastGoodOf(path)).ino);
  });
  test('原本的檔沒有加密：不拿前一晚的來用、不動它', async () => {
    const path = newPath();
    await grow(path, 1);
    unlinkSync(path);
    (await open(path)).close();
    const before = snapshot(dirname(path));
    await assert.rejects(openSealed(path), sealError('plain'));
    assert.deepEqual(snapshot(dirname(path)), before);
  });
  test('用前一晚的時候剛好要升級：留的是前一晚的那一份；前一晚的已經是新格式也打得開', async () => {
    const path = newPath();
    await grow(path, 2);
    await grow(path, 1);
    const kept = readFileSync(lastGoodOf(path));
    flip(path, -1);
    const migrations = [...MIGRATIONS, (d: DatabaseSync) => d.exec('CREATE TABLE extra (a)')];
    const up = await openSealed(path, { migrations });
    assert.deepEqual([up.recovered, rowsIn(up.db)], ['damaged', 2]);
    assert.ok(readFileSync(up.backupPath!).equals(kept));
    up.save();
    up.db.close();
    renameSync(path, lastGoodOf(path));
    const again = await openSealed(path, { migrations });
    assert.deepEqual([again.recovered, rowsIn(again.db)], ['missing', 2]);
    again.db.close();
  });
  test('兩份都壞、只有一份：停下來，什麼都不動、不建空的', async () => {
    const path = newPath();
    await grow(path, 2);
    await grow(path, 1);
    flip(path, -1);
    flip(lastGoodOf(path), OFFSET.keyId);
    const both = snapshot(dirname(path));
    await assert.rejects(openSealed(path), sealError('damaged'));
    assert.deepEqual(snapshot(dirname(path)), both);
    unlinkSync(lastGoodOf(path));
    const one = snapshot(dirname(path));
    await assert.rejects(openSealed(path), sealError('damaged'));
    assert.deepEqual(snapshot(dirname(path)), one);
  });
  test('檔不見、前一晚的在：接著用，不當成新的；前一晚的鑰匙不對就停下來', async () => {
    const path = newPath();
    await grow(path, 2);
    await grow(path, 1);
    unlinkSync(path);
    const got = await openSealed(path);
    assert.deepEqual([got.recovered, rowsIn(got.db)], ['missing', 2]);
    got.db.close();
    assert.deepEqual([rowsAt(path), readdirSync(dirname(path)).length], [2, 2], '打開就先存回去：硬碟上又有兩份');
    unlinkSync(path);
    await assert.rejects(openSealed(path, { key: OTHER }), sealError('wrongKey'));
    assert.deepEqual(readdirSync(dirname(path)), ['accounting.sqlite.last-good']);
  });
  test('加密格式的版本比程式新：不拿前一晚的來用、不動它', async () => {
    const path = newPath();
    await grow(path, 1);
    await grow(path, 1);
    const bytes = readFileSync(path);
    bytes.writeUInt32BE(2, OFFSET.version);
    writeFileSync(path, bytes);
    const before = snapshot(dirname(path));
    await assert.rejects(openSealed(path), sealError('tooNew'));
    assert.deepEqual(snapshot(dirname(path)), before);
  });
  test('AC-E-5b 沒存就關掉，前一晚的不變；存好幾次，前一晚的是打開時的那一份，和正在用的不是同一個檔', async () => {
    const path = newPath();
    await grow(path, 2);
    const id = (p: string) => statSync(p, { bigint: true }).ino;
    assert.equal(rowsAt(lastGoodOf(path)), 0, '新建時存的那一份');
    const before = snapshot(dirname(path));
    (await openSealed(path)).db.close();
    assert.deepEqual(snapshot(dirname(path)), before);
    await grow(path, 3);
    assert.deepEqual([rowsAt(path), rowsAt(lastGoodOf(path))], [5, 2]);
    assert.notEqual(id(path), id(lastGoodOf(path)));
    // 上次剛好死在「留好了、還沒換名」：兩個名稱是同一份。下一次存完就分開，沒有多的檔。
    unlinkSync(lastGoodOf(path));
    linkSync(path, lastGoodOf(path));
    await grow(path, 1);
    assert.deepEqual([rowsAt(path), rowsAt(lastGoodOf(path)), readdirSync(dirname(path)).length], [6, 5, 2]);
  });
  test('AC-E-5b 前一晚的格式比程式新：不用它', async () => {
    const path = newPath();
    (await openSealed(path, { migrations: [...MIGRATIONS, () => {}] })).db.close();
    renameSync(path, lastGoodOf(path));
    const before = snapshot(dirname(path));
    await assert.rejects(openSealed(path), sealError('tooNew'));
    assert.deepEqual(snapshot(dirname(path)), before);
    writeFileSync(path, 'x');
    await assert.rejects(openSealed(path), sealError('damaged'));
    assert.ok(!existsSync(damagedOf(path)));
  });
});

describe('AC-E-6 打開之後檔被換過', () => {
  const swaps: [string, (path: string) => void][] = [
    ['換成別的一份', (p) => writeSealed(`${p}.x`, KEY, readSealed(p, KEY))], ['不見了', () => {}],
  ];
  for (const [name, swap] of swaps) test(name, async () => {
    const path = newPath();
    await grow(path, 1);
    const { db, save } = await openSealed(path);
    swap(path);
    if (existsSync(`${path}.x`)) renameSync(`${path}.x`, path); else unlinkSync(path);
    const before = snapshot(dirname(path));
    assert.throws(save, sealError('changed'));
    assert.throws(save, sealError('broken'));
    assert.deepEqual(snapshot(dirname(path)), before);
    db.close();
  });
  test('原本沒有、打開之後多了一個', async () => {
    const path = newPath();
    await assert.rejects(openSealed(path, { migrations: [() => { writeFileSync(path, '別人的'); }, ...MIGRATIONS] }), sealError('changed'));
    assert.equal(readFileSync(path, 'utf8'), '別人的');
  });
});

describe('AC-E-3 存到一半', () => {
  for (const step of STEPS) test(`${step} 那一步失敗：這次不算，之後不再存；重新打開是上一份或新的一份`, async () => {
    const path = newPath();
    await grow(path, 2);
    let fail = false;
    const { db, save } = await openSealed(path, { onStep: (s) => { if (fail && s === step) throw Object.assign(new Error('磁碟滿了'), { code: 'ENOSPC' }); } });
    record(db, { query: 'balance', fetchedAt: at('2026-05-01'), rows: [{ a: 1 }] });
    fail = true;
    assert.throws(save, { code: 'ENOSPC' });
    fail = false;
    assert.throws(save, sealError('broken'));
    db.close();
    assert.equal(rowsAt(path), step === 'renamed' ? 3 : 2);
    assert.ok(!existsSync(`${path}.tmp`));
    await grow(path, 1);
    assert.equal(rowsAt(path), step === 'renamed' ? 4 : 3);
  });
  test('寫進去的和手上的不一樣：不換上去，暫存檔拿掉', async () => {
    const path = newPath();
    await grow(path, 1);
    const before = readFileSync(path);
    for (const tamper of [(p: string) => flip(p, 5_000), (p: string) => { unlinkSync(p); writeSealed(p, KEY, readSealed(path, KEY)); }]) {
      const { db, save } = await openSealed(path, { onStep: (s) => { if (s === 'written') tamper(`${path}.tmp`); } });
      assert.throws(save, sealError('damaged'));
      db.close();
      assert.ok(readFileSync(path).equals(before));
      assert.ok(!existsSync(`${path}.tmp`));
    }
  });
  test('在每一步硬殺：已經說存好的都在，接著跑完和一次跑完的一樣', async () => {
    const child = fileURLToPath(new URL('./support/sealed-child.ts', import.meta.url));
    const run = (path: string, nth: number, step: string) => new Promise<{ said: number; killed: boolean }>((resolve, reject) => {
      const p = spawn(process.execPath, [child, path, KEY.toString('hex'), String(nth), step, '4'], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      p.stdout.on('data', (d: Buffer) => { out += d.toString(); });
      p.on('error', reject);
      p.on('close', (code, signal) => resolve({ said: Number(out.trim().split('\n').at(-1)), killed: signal !== null || code !== 0 }));
    });
    const content = (path: string) => { const db = openReadOnly(path, undefined, KEY); try { return all(db, 'SELECT f.fetched_at, r.json FROM raw_row r JOIN fetch f ON f.id = r.fetch_id ORDER BY 1'); } finally { db.close(); } };
    const whole = newPath();
    assert.deepEqual(await run(whole, 9, 'none'), { said: 4, killed: false });
    await Promise.all(STEPS.flatMap((step) => [0, 1, 3].map(async (nth) => {
      // 第 0 次是新建時的那一次；linked、kept 只有每次打開之後、原本已經有檔的第一次才走得到，新建的沒有原本的檔。
      const path = newPath();
      const name = `第 ${nth} 次的 ${step}`;
      const { said, killed } = await run(path, nth, step);
      const reached = !['linked', 'kept'].includes(step) || nth === 1;
      assert.equal(killed, reached, name);
      if (nth === 0 && killed && step !== 'renamed') assert.ok(!existsSync(path), name);
      else assert.ok(rowsAt(path) >= said, name);
      assert.equal((await run(path, 9, 'none')).killed, false, name);
      assert.deepEqual(content(path), content(whole), name);
      assert.ok(!readdirSync(dirname(path)).some((f) => f.endsWith('.tmp')), name);
    })));
  });
});

describe('在兩台之間傳', () => {
  const filled = async (path?: string) => { const db = await open(path); loadSample(db, small()); rebuild(db); setCheckState(db, 'item', { handled: true, at: 1 }); return db; };
  test('AC-E-7 整份搬進空的：核對的那一張一樣；少一筆、改一筆、標記不同都不一樣；暫存不寫硬碟', async () => {
    const plain = newPath();
    const source = await filled(plain); // 一般的檔，開著、WAL 還沒併進去
    const sent = join(tempDir(), 'sent');
    exportSealed(source, sent, OTHER);
    assert.throws(() => exportSealed(source, sent, OTHER), { code: 'EEXIST' });
    assert.ok(isSealed(sent));
    const path = newPath();
    const { db, save } = await openSealed(path);
    const got = await importDatabase(db, sent, { key: OTHER, now: NOW });
    assert.equal(got.fetches, rowsIn(source));
    save();
    db.close();
    assert.deepEqual(readdirSync(dirname(path)).sort(), ['accounting.sqlite', 'accounting.sqlite.last-good']);
    const after = openReadOnly(path, undefined, KEY);
    const summary = summarize(after);
    after.close();
    assert.deepEqual(summary, summarize(source));
    assert.deepEqual([summary.fetches, summary.symbols, summary.marks], [rowsIn(source), 2, 1]);
    assert.deepEqual(summary.days.map((d) => [d.account, d.what, d.days, d.first, d.last]), [['sample-1', 'balance', 7, '2026-03-02', '2026-03-10'], ['sample-1', 'positions', 7, '2026-03-02', '2026-03-10'], ['sample-1', 'realized', 9, '2026-03-02', '2026-03-10']]);
    assert.doesNotMatch(JSON.stringify(summary), /910[12]/);
    setCheckState(source, 'item', { handled: false, at: 2 });
    assert.notEqual(summarize(source).digest, summary.digest);
    setCheckState(source, 'item', { handled: true, at: 1 });
    assert.equal(summarize(source).digest, summary.digest);
    record(source, { query: 'balance', account: 'acct-2', fetchedAt: at('2026-03-11'), rows: [{ a: 1 }] });
    assert.notEqual(summarize(source).digest, summary.digest);
    record(source, { query: 'balance', account: 'acct-3', fetchedAt: at('2026-03-11'), error: 'timeout' });
    assert.ok(!summarize(source).days.some((d) => d.account === 'acct-3'), '沒查到的不算查過');
  });
  test('AC-E-7 兩邊各有幾天：合併之後都在；一般的檔不給暫存資料夾時也只放記憶體', async () => {
    const [a, b] = [await open(), await open()];
    positionsRound(a, '2026-03-02', [position()], [[openLot()]]);
    positionsRound(b, '2026-03-03', [position()], [[openLot()]]);
    const [sealed, plain] = [join(tempDir(), 'b'), join(tempDir(), 'b.sqlite')];
    exportSealed(b, sealed, KEY);
    exportDatabase(b, plain);
    await assert.rejects(importDatabase(a, sealed, { key: KEY, now: NOW }), (e: unknown) => e instanceof ImportError && e.code === 'unrelated');
    await importDatabase(a, sealed, { key: KEY, now: NOW, sure: ['acct-1'] });
    assert.deepEqual(all(a, 'SELECT trading_day FROM v_position_day'), [{ trading_day: '2026-03-02' }, { trading_day: '2026-03-03' }]);
    assert.deepEqual(await importDatabase(a, plain, { now: NOW }), { fetches: 0, rows: 0, symbols: 0, marks: 0 });
    positionsRound(b, '2026-03-04', [position()], [[openLot()]]);
    await importDatabase(b, (exportDatabase(a, `${plain}.a`), `${plain}.a`), { now: NOW, sure: ['acct-1'] });
    exportDatabase(b, `${plain}.b`);
    await importDatabase(a, `${plain}.b`, { now: NOW });
    assert.equal(summarize(a).digest, summarize(b).digest, '兩邊先後不同、內容一樣');
    a.exec('DELETE FROM position_day');
    assert.notEqual(summarize(a).digest, summarize(b).digest, '算出來的不一樣也看得出來');
    assert.deepEqual(readdirSync(dirname(plain)).sort(), ['b.sqlite', 'b.sqlite.a', 'b.sqlite.b']);
  });
  test('匯入的檔是空的資料庫、比較新的格式、改過內容的：不匯入', async () => {
    const target = await open();
    const empty = new DatabaseSync(':memory:');
    empty.exec('CREATE TABLE t (a)');
    const blank = new DatabaseSync(':memory:');
    blank.exec('PRAGMA user_version = 1');
    const bad = await open();
    record(bad, { query: 'balance', fetchedAt: at('2026-03-02'), rows: [{ a: 1 }] });
    bad.exec('DROP TRIGGER raw_row_no_update; UPDATE raw_row SET json = \'{"a":2}\'');
    const image = (db: DatabaseSync) => Buffer.from(db.serialize());
    const newer = await open();
    newer.exec("UPDATE meta SET value = '9' WHERE key = 'formatVersion'");
    for (const [content, check] of [
      [image(empty), (e: unknown) => e instanceof AccountingFormatError && e.code === 'foreign'], [image(blank), (e: unknown) => e instanceof AccountingFormatError && e.code === 'foreign'], [image(newer), (e: unknown) => e instanceof AccountingFormatError && e.code === 'tooNew'],
      [image(bad), (e: unknown) => e instanceof ImportError && e.code === 'damaged'],
    ] as const) {
      const path = join(tempDir(), 'x');
      writeSealed(path, KEY, { image: content, format: 1 });
      await assert.rejects(importDatabase(target, path, { key: KEY, now: NOW }), check);
    }
    empty.close();
    blank.close();
    assert.equal(rowsIn(target), 0);
  });
  test('AC-E-8 換一把鑰匙：只有新的那把打得開，原本的檔不動；鑰匙不對、壞了、不是加密的，都不留半份；太大的不讀', async () => {
    const path = newPath();
    await grow(path, 3);
    const before = readFileSync(path);
    const out = join(tempDir(), 'backup');
    reseal(path, KEY, out, OTHER);
    assert.ok(readFileSync(path).equals(before));
    assert.equal(rowsAt(out, OTHER), 3);
    if (process.platform !== 'win32') assert.equal(statSync(out).mode & 0o777, 0o600);
    assert.throws(() => rowsAt(out), sealError('wrongKey'));
    assert.equal(sealedFormat(out), MIGRATIONS.length);
    assert.throws(() => reseal(path, KEY, out, OTHER), { code: 'EEXIST' });
    assert.equal(rowsAt(out, OTHER), 3);
    const target = await open();
    await assert.rejects(importDatabase(target, out, { key: OTHER, now: NOW, maxBytes: before.length - 1 }), sealError('tooBig'));
    assert.equal((await importDatabase(target, out, { key: OTHER, now: NOW, maxBytes: before.length })).fetches, 3);
    const dir = tempDir();
    const plain = newPath();
    (await open(plain)).close();
    assert.throws(() => reseal(path, OTHER, join(dir, 'x'), KEY), sealError('wrongKey'));
    assert.throws(() => reseal(plain, KEY, join(dir, 'x'), OTHER), sealError('plain'));
    assert.throws(() => reseal(newPath(), KEY, join(dir, 'x'), OTHER), sealError('damaged'));
    flip(path, -1);
    assert.throws(() => reseal(path, KEY, join(dir, 'x'), OTHER), sealError('damaged'));
    assert.deepEqual(readdirSync(dir), []);
  });
  test('比一塊還大的、剛好一塊的：照樣一樣', () => {
    for (const size of [1024 * 1024, 1024 * 1024 + 1, 2_500_000]) {
      const [a, b] = [join(tempDir(), 'a'), join(tempDir(), 'b')];
      const image = randomBytes(size);
      writeSealed(a, KEY, { image, format: 7 });
      reseal(a, KEY, b, OTHER);
      const got = readSealed(b, OTHER);
      assert.ok(got.image.equals(image) && got.format === 7);
    }
  });
});
