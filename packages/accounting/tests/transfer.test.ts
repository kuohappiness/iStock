// 匯出、CSV、Python 照 FORMAT.md 讀（AC-1-6）；一邊寫一邊讀、合併（AC-1-9）；格式的新舊與升級（AC-1-8）；FORMAT.md 寫齊了。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AccountingFormatError, exportCsv, exportDatabase, FORMAT_VERSION, importDatabase, ImportError, openAccounting, openReadOnly, rebuild, recordSymbol, setCheckState, VIEW_NAMES, writeFeePlans, writeMark, writeReceived } from '../src/index.ts';
import { DERIVED_TABLES, MIGRATIONS, RAW_TABLES, USER_TABLES } from '../src/schema.ts';
import { hashRows } from '../src/raw.ts';
import { loadSample, makeSample, playSample } from '../src/sample.ts';
import type { SampleTrade } from '../src/sample.ts';
import { all, at, closedLot, dumpDerived, dumpRaw, NOW, open, openLot, position, positionsRound, realizedRound, record, sale, tempDir } from './support/kit.ts';

const FORMAT = readFileSync(fileURLToPath(new URL('../FORMAT.md', import.meta.url)), 'utf8');
const TRADES: SampleTrade[] = [
  { day: '2026-01-05', act: 'open', symbol: '9101', quantity: 3000, price: 5000 }, { day: '2026-01-20', act: 'close', symbol: '9101', quantity: 1000, price: 5200 },
  { day: '2026-02-03', act: 'close', symbol: '9101', quantity: 1000, price: 4900 }, { day: '2026-02-04', act: 'open', symbol: '9102', cond: 'ShortSelling', quantity: 1000, price: 3000 },
  { day: '2026-03-04', act: 'close', symbol: '9102', cond: 'ShortSelling', quantity: 1000, price: 2800 },
];
const small = () => playSample({ trades: TRADES, until: '2026-03-10', collectFrom: '2026-02-10' });

/** 這台機器上的 Python 3：macOS、Linux 是 python3，Windows 的執行機是 python。 */
function python(args: string[]): string {
  for (const name of ['python3', 'python']) {
    try { return execFileSync(name, args, { encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } }); } catch (error) { if ((error as { code?: string }).code !== 'ENOENT') throw error; }
  }
  throw new Error('這台機器沒有 Python 3：AC-1-6 要用它讀匯出的檔');
}

describe('AC-1-6 匯出給別的軟體讀', async () => {
  const sample = makeSample(2);
  const db = await open();
  loadSample(db, sample);
  rebuild(db);
  setCheckState(db, 'x', { handled: true, note: '備註', at: 1 });
  writeMark(db, 'TWSE:000011', 'long', { at: 1 });
  writeReceived(db, { account: 'sample-1', instrument: 'TWSE:000011', exDay: '2026-01-15' }, 1234.5, { at: 1 });
  writeFeePlans(db, 'sample-1', [{ from: '2026-01-01', discount: 0.6, minFee: 20, basis: 'auto' }], { at: 1 });
  const dir = tempDir();
  const path = join(dir, 'accounting.sqlite');
  exportDatabase(db, path);
  exportCsv(db, dir);

  test('Python 只照 FORMAT.md 的例子讀，每個月的已實現和券商記的帳一樣', () => {
    const code = /```python\n([\s\S]*?)```/.exec(FORMAT)![1]!.replace('file:accounting.sqlite?mode=ro', '" + __import__("pathlib").Path(__import__("sys").argv[1]).as_uri() + "?mode=ro');
    const script = join(dir, 'read.py');
    writeFileSync(script, code);
    const months = new Map<string, number>();
    for (const s of sample.answers.sales) months.set(s.closeDay.slice(0, 7), (months.get(s.closeDay.slice(0, 7)) ?? 0) + s.pnl);
    assert.ok(months.size > 20);
    assert.deepEqual(python([script, path]).trim().split(/\r?\n/), [...months].sort().map(([month, pnl]) => `${month} TWD ${pnl}`));
  });
  test('CSV 和檢視表的內容一樣（Python 的 csv 讀回來逐格比）', () => {
    const script = join(dir, 'compare.py');
    writeFileSync(script, `import csv, pathlib, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
for path in sorted(pathlib.Path(sys.argv[2]).glob("v_*.csv")):
    with open(path, encoding="utf-8-sig", newline="") as f:
        head, *rows = list(csv.reader(f))
    cursor = db.execute(f"SELECT * FROM {path.stem}")
    assert head == [c[0] for c in cursor.description], path.stem
    want = cursor.fetchall()
    assert len(rows) == len(want), path.stem
    for got, row in zip(rows, want):
        for text, value in zip(got, row):
            assert (text == "" if value is None else float(text) == value if isinstance(value, (int, float)) else text == value), (path.stem, text)
    print(path.stem, len(rows) > 0)
`);
    assert.deepEqual(python([script, path, dir]).trim().split(/\r?\n/), [...VIEW_NAMES].sort().map((v) => `${v} ${v === 'v_check_item' ? 'False' : 'True'}`));
  });
  test('副本是完整的：原始層、整理層、使用者標過的都在；不用 WAL；沒有留下暫存檔；已經有的檔不蓋掉', () => {
    const copy = new DatabaseSync(path, { readOnly: true });
    assert.equal(dumpRaw(copy), dumpRaw(db));
    assert.equal(dumpDerived(copy), dumpDerived(db));
    assert.deepEqual(all(copy, 'SELECT item_id, note FROM check_state'), [{ item_id: 'x', note: '備註' }]);
    assert.equal(all(copy, 'PRAGMA journal_mode')[0]!.journal_mode, 'delete');
    copy.close();
    assert.deepEqual(readdirSync(dir).filter((n) => !/^(v_\w+\.csv|accounting\.sqlite|\w+\.py)$/.test(n)), []);
    assert.throws(() => exportDatabase(db, path), /不蓋掉/);
    assert.throws(() => exportCsv(db, dir), /不蓋掉/);
  });
  test('CSV 的逗號、引號與換行', async () => {
    const other = await open();
    positionsRound(other, '2026-03-02', [position()]);
    rebuild(other);
    setCheckState(other, String(all(other, 'SELECT item_id FROM check_item')[0]!.item_id), { handled: true, note: '甲,"乙"\n丙', at: 1 });
    const out = tempDir();
    exportCsv(other, out);
    const csv = readFileSync(join(out, 'v_check_item.csv'), 'utf8');
    assert.ok(csv.startsWith('\uFEFFitem_id,what,day,'));
    assert.ok(csv.endsWith(',1,"甲,""乙""\n丙"\r\n'));
  });
  test('CSV 寫到一半失敗：前面寫好的也拿掉，修好之後可以再匯出', async () => {
    const other = await open();
    other.exec('DROP VIEW v_check_item');
    const out = tempDir();
    assert.throws(() => exportCsv(other, out), /v_check_item/);
    assert.deepEqual(readdirSync(out), []);
  });
});

describe('AC-1-9 一邊寫一邊讀、合併', () => {
  test('寫到一半與重算到一半，唯讀的連線查得到檢視表、不報鎖住，看到的是上一版', async () => {
    const path = join(tempDir(), 'a.sqlite');
    const db = await open(path);
    loadSample(db, small());
    rebuild(db);
    const reader = openReadOnly(path);
    const read = () => VIEW_NAMES.map((v) => all(reader, `SELECT COUNT(*) AS n FROM ${v}`)[0]!.n);
    const before = read();
    assert.ok(Number(before[0]) > 0);
    db.exec('BEGIN IMMEDIATE');
    for (const t of DERIVED_TABLES) db.exec(`DELETE FROM ${t}`);
    assert.deepEqual(read(), before);
    db.exec('ROLLBACK');
    positionsRound(db, '2026-03-11', [position()], [[openLot()]]);
    rebuild(db);
    assert.ok(Number(read()[4]) > Number(before[4]));
    // 讀的人停在一個交易裡，寫的人照樣寫得進去
    reader.exec('BEGIN');
    const held = read();
    positionsRound(db, '2026-03-12', [position()], [[openLot()]]);
    rebuild(db);
    assert.deepEqual(read(), held);
    reader.exec('COMMIT');
    assert.ok(Number(read()[4]) > Number(held[4]));
    reader.close();
  });
  const work = () => ({ workDir: tempDir(), now: NOW });
  test('同一份檔匯入兩次：第二次什麼都沒加；匯進全新的檔，整理層一個位元都不差；原本的檔沒有動', async () => {
    const source = await open();
    loadSample(source, small());
    rebuild(source);
    const path = join(tempDir(), 'export.sqlite');
    exportDatabase(source, path);
    const bytes = readFileSync(path);
    const db = await open();
    const options = work();
    const first = await importDatabase(db, path, options);
    assert.deepEqual(first, { fetches: Number(all(source, 'SELECT COUNT(*) AS n FROM fetch')[0]!.n), rows: Number(all(source, 'SELECT COUNT(*) AS n FROM raw_row')[0]!.n), symbols: 2, marks: 0 });
    assert.ok(first.rows > 30);
    assert.equal(dumpDerived(db), dumpDerived(source));
    assert.deepEqual(await importDatabase(db, path, options), { fetches: 0, rows: 0, symbols: 0, marks: 0 });
    assert.equal(dumpRaw(db), dumpRaw(source));
    assert.ok(readFileSync(path).equals(bytes));
    assert.deepEqual(readdirSync(options.workDir), []);
  });
  test('兩份各有幾天、有一天重複：合併之後每天都在，誰合併誰都一樣；標過的以比較晚的為準', async () => {
    const make = async (days: string[], note: string, noteAt: number) => {
      const db = await open();
      for (const day of days) { positionsRound(db, day, [position()], [[openLot()]]); realizedRound(db, [day, day], day === '2026-03-04' ? [sale({ pnl: 1300 })] : [], [[closedLot({ date: '2026-03-04' })]].slice(day === '2026-03-04' ? 0 : 1)); }
      rebuild(db);
      setCheckState(db, 'item', { handled: true, note, at: noteAt });
      const path = join(tempDir(), 'x.sqlite');
      exportDatabase(db, path);
      return { db, path };
    };
    const a = await make(['2026-03-02', '2026-03-03', '2026-03-04'], '舊', 1);
    const b = await make(['2026-03-04', '2026-03-05'], '新', 2);
    // 各自開始收集的兩份：同一個代稱是不是同一個帳戶，程式看不出來。說了是才匯入。
    const before = dumpRaw(a.db);
    await assert.rejects(importDatabase(a.db, b.path, work()), (e: unknown) => e instanceof ImportError && e.code === 'unrelated' && JSON.stringify(e.accounts) === JSON.stringify([{ account: 'acct-1', same: 1, differ: 0 }]));
    assert.equal(dumpRaw(a.db), before);
    await importDatabase(a.db, b.path, { ...work(), sure: ['acct-1'] });
    // 有共同的查詢了：不用再問。
    assert.equal((await importDatabase(a.db, b.path, work())).fetches, 0);
    await importDatabase(b.db, a.path, { ...work(), sure: ['acct-1'] });
    assert.deepEqual(all(a.db, 'SELECT trading_day, quantity FROM v_position_day').map((r) => r.trading_day), ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05']);
    assert.deepEqual(all(a.db, 'SELECT close_day FROM v_realized'), [{ close_day: '2026-03-04' }]);
    assert.deepEqual(all(a.db, 'SELECT * FROM v_check_item'), []);
    assert.deepEqual(all(a.db, 'SELECT * FROM v_position_day'), all(b.db, 'SELECT * FROM v_position_day'));
    for (const { db } of [a, b]) assert.deepEqual(all(db, 'SELECT note FROM check_state'), [{ note: '新' }]);
  });
  test('同一個代稱、同樣的日子，已實現一筆都不一樣：是別的帳戶，說是同一個也不匯入；匯入前先備份的那一步在檢查之後', async () => {
    const make = async (sales: Parameters<typeof sale>[0][], from = '2026-03-01', calculated = true) => {
      const db = await open();
      realizedRound(db, [from, '2026-03-10'], sales.map((s) => sale(s)), sales.map(() => [closedLot()]));
      if (calculated) rebuild(db);
      const path = join(tempDir(), 'x.sqlite');
      exportDatabase(db, path);
      return { db, path };
    };
    const [mine, theirs, mostly] = [await make([{ pnl: 1300 }]), await make([{ pnl: 999 }, { pnl: 998 }]), await make([{ pnl: 1300 }, { pnl: 1300 }], undefined, false)];
    // 只有一邊知道市場的，照樣算同一筆。
    recordSymbol(mine.db, { source: 'sinopac', symbol: '9101', venue: 'TEST', name: '虛構', currency: 'TWD', priceDecimals: 2, quantityDecimals: 0, multiplier: 1, observedDay: '2026-03-10', observedAt: at('2026-03-10') });
    rebuild(mine.db);
    assert.equal(all(mine.db, 'SELECT instrument FROM realized')[0]!.instrument, 'TEST:9101');
    // 一邊的歷史長、那一檔有過四位小數的均價：底下存的整數放大的倍數不同，同一筆照樣算一樣。
    const longer = await open();
    realizedRound(longer, ['2026-02-01', '2026-02-28'], [sale({ date: '2026-02-05', price: 52.3333 })], [[closedLot({ date: '2026-02-02' })]]);
    realizedRound(longer, ['2026-03-01', '2026-03-10'], [sale({ pnl: 1300 })], [[closedLot()]]);
    const longerPath = join(tempDir(), 'x.sqlite');
    exportDatabase(longer, longerPath);
    await assert.rejects(importDatabase(mine.db, longerPath, work()), (e: unknown) => e instanceof ImportError && JSON.stringify(e.accounts) === JSON.stringify([{ account: 'acct-1', same: 1, differ: 0 }]));
    let backups = 0;
    // 沒有一起查過的日子：沒得比，不能說是不同的帳戶。
    const later = await make([], '2026-03-05');
    await assert.rejects(importDatabase(mine.db, later.path, work()), (e: unknown) => e instanceof ImportError && JSON.stringify(e.accounts) === JSON.stringify([{ account: 'acct-1', same: 0, differ: 0 }]));
    const options = () => ({ ...work(), sure: ['acct-1'], beforeWrite: () => { backups++; } });
    await assert.rejects(importDatabase(mine.db, theirs.path, options()), (e: unknown) => e instanceof ImportError && e.code === 'different' && e.accounts[0]!.differ === 3);
    await assert.rejects(importDatabase(mine.db, mostly.path, { ...options(), sure: ['acct-2'] }), (e: unknown) => e instanceof ImportError && JSON.stringify(e.accounts) === JSON.stringify([{ account: 'acct-1', same: 1, differ: 1 }]));
    assert.deepEqual([backups, all(mine.db, 'SELECT COUNT(*) AS n FROM fetch WHERE parent_fetch IS NULL')[0]!.n], [0, 1]);
    await importDatabase(mine.db, mostly.path, options());
    assert.deepEqual([backups, all(mine.db, 'SELECT COUNT(*) AS n FROM fetch WHERE parent_fetch IS NULL')[0]!.n], [1, 2]);
    await importDatabase(mine.db, mostly.path, options());
    assert.equal(backups, 1, '沒有東西要加就不叫');
  });
  test('內容被改過、少了幾筆、同一個編號內容不一樣、同一個代稱是別的帳戶：整份不匯入，原本的不變', async () => {
    const source = await open();
    realizedRound(source, ['2026-03-04', '2026-03-04'], [sale()], [[closedLot()]]);
    const good = join(tempDir(), 'good.sqlite');
    exportDatabase(source, good);
    const db = await open();
    await importDatabase(db, good, work());
    const [raw, derived] = [dumpRaw(db), dumpDerived(db)];
    const broken = (sql: string): string => {
      const path = join(tempDir(), 'bad.sqlite');
      copyFileSync(good, path);
      const bad = new DatabaseSync(path);
      for (const t of RAW_TABLES) bad.exec(`DROP TRIGGER ${t}_no_update; DROP TRIGGER ${t}_no_delete;`);
      bad.exec(`PRAGMA foreign_keys = OFF; ${sql}`);
      bad.close();
      return path;
    };
    const fresh = await open();
    for (const [sql, target, code] of [
      ["UPDATE raw_row SET json = replace(json, '1000', '9000')", fresh, 'damaged'], ['DELETE FROM raw_row WHERE rowid = 1', fresh, 'damaged'], ["DELETE FROM fetch WHERE query = 'realized'", fresh, 'damaged'],
      ["UPDATE fetch SET client_version = '9'", db, 'conflict'], ["UPDATE fetch SET row_count = 9 WHERE query = 'realized'", fresh, 'damaged'], ["UPDATE fetch SET account_type = 'futures', id = id || 'x', parent_fetch = parent_fetch || 'x'; UPDATE raw_row SET fetch_id = fetch_id || 'x'", db, 'different'],
      [`UPDATE raw_row SET json = '虛構人'; UPDATE fetch SET content_hash = '${hashRows(['虛構人'])}'`, fresh, 'damaged'], // 雜湊對，但不是 JSON
    ] as [string, DatabaseSync, string][]) {
      await assert.rejects(importDatabase(target, broken(sql), work()), (e: unknown) => e instanceof ImportError && e.code === code, sql);
    }
    // 沒有已實現可以比、使用者說是同一個，種類卻不一樣。
    const balances = await Promise.all([1, 2].map(async (n) => {
      const one = await open();
      record(one, { query: 'balance', fetchedAt: at(`2026-03-0${n}`), rows: [{ a: 1 }], ...(n === 2 ? { accountType: 'futures' as const } : {}) });
      const path = join(tempDir(), 'one.sqlite');
      exportDatabase(one, path);
      return { one, path };
    }));
    await assert.rejects(importDatabase(balances[0]!.one, balances[1]!.path, { ...work(), sure: ['acct-1'] }), (e: unknown) => e instanceof ImportError && e.code === 'conflict');
    assert.equal(all(fresh, 'SELECT COUNT(*) AS n FROM fetch')[0]!.n, 0);
    assert.equal(dumpRaw(db), raw);
    assert.equal(dumpDerived(db), derived);
  });
});

describe('AC-1-8 格式的新舊', () => {
  const stored = async () => {
    const path = join(tempDir(), 'accounting.sqlite');
    const db = await open(path);
    record(db, { query: 'balance', fetchedAt: at('2026-03-02'), rows: [{ a: 1 }] });
    db.close();
    return path;
  };
  const refuses = (path: string, code: string) => assert.rejects(openAccounting(path, { now: NOW }), (e: unknown) => e instanceof AccountingFormatError && e.code === code);
  test('比程式新的拒絕打開、一個位元都不動；匯入也拒絕', async () => {
    const path = await stored();
    const db = new DatabaseSync(path);
    db.exec(`UPDATE meta SET value = '${FORMAT_VERSION + 1}' WHERE key = 'formatVersion'; PRAGMA journal_mode = DELETE`);
    db.close();
    const bytes = readFileSync(path);
    await refuses(path, 'tooNew');
    assert.throws(() => openReadOnly(path), AccountingFormatError);
    const target = await open();
    await assert.rejects(importDatabase(target, path, { workDir: tempDir(), now: NOW }), AccountingFormatError);
    assert.ok(readFileSync(path).equals(bytes));
  });
  test('別的資料庫、版本看不懂的拒絕打開、不動它', async () => {
    for (const sql of ['CREATE TABLE t (a)', "CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('format', 'other'), ('formatVersion', '1')", "CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('format', '1')", `CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('format', 'istock-accounting'), ('formatVersion', '')`]) {
      const path = join(tempDir(), 'x.sqlite');
      const db = new DatabaseSync(path);
      db.exec(sql);
      db.close();
      const bytes = readFileSync(path);
      await refuses(path, 'foreign');
      assert.ok(readFileSync(path).equals(bytes));
    }
  });
  test('升級之前先備份；升到一半失敗，回到原本的檔，之後照樣打得開', async () => {
    const path = await stored();
    await assert.rejects(openAccounting(path, { now: NOW, migrations: [...MIGRATIONS, (db) => { db.exec('CREATE TABLE extra (a)'); db.exec("INSERT INTO meta VALUES ('half', '1')"); throw new Error('壞掉'); }] }), /壞掉/);
    assert.deepEqual(readdirSync(join(path, '..', 'backups')), [], '沒升成，剛抄的那一份不留');
    const { db } = await openAccounting(path, { now: NOW });
    assert.deepEqual(all(db, 'SELECT key, value FROM meta ORDER BY key'), [{ key: 'format', value: 'istock-accounting' }, { key: 'formatVersion', value: String(FORMAT_VERSION) }]);
    assert.deepEqual(all(db, "SELECT name FROM sqlite_master WHERE name = 'extra'"), []);
    assert.equal(all(db, 'SELECT json FROM raw_row')[0]!.json, '{"a":1}');
    db.close();
    const upgraded = await openAccounting(path, { now: () => NOW() + 1000, migrations: [...MIGRATIONS, (d) => d.exec('CREATE TABLE extra (a)')] });
    assert.equal(all(upgraded.db, "SELECT value FROM meta WHERE key = 'formatVersion'")[0]!.value, String(FORMAT_VERSION + 1));
    upgraded.db.close();
    assert.ok(existsSync(upgraded.backupPath!));
    const backup = openReadOnly(upgraded.backupPath!);
    assert.equal(all(backup, 'SELECT json FROM raw_row')[0]!.json, '{"a":1}');
    backup.close();
    await refuses(path, 'tooNew');
  });
  test('兩邊同時打開、同時升級：同一步只做一次；同時新建也都打得開', async () => {
    const path = await stored();
    const first = await open(path);
    setCheckState(first, 'x', { handled: true, at: 100 });
    first.close();
    const migrations = [...MIGRATIONS, (d: DatabaseSync) => d.exec('UPDATE check_state SET updated_at = updated_at * 1000')];
    const both = await Promise.all([1, 2].map(() => openAccounting(path, { now: NOW, migrations })));
    assert.deepEqual(all(both[0]!.db, 'SELECT updated_at FROM check_state'), [{ updated_at: 100_000 }]);
    for (const { db } of both) db.close();
    const fresh = join(tempDir(), 'new.sqlite');
    for (const { db } of await Promise.all([1, 2].map(() => openAccounting(fresh, { now: NOW })))) { assert.equal(all(db, 'SELECT COUNT(*) AS n FROM fetch')[0]!.n, 0); db.close(); }
  });
  test('已經是這一版的再開一次：不備份、不動內容', async () => {
    const path = await stored();
    const { db, backupPath } = await openAccounting(path, { now: NOW });
    assert.equal(backupPath, undefined);
    assert.equal(all(db, 'SELECT COUNT(*) AS n FROM raw_row')[0]!.n, 1);
    db.close();
    mkdirSync(join(path, '..', 'backups')); // 沒有建過才建得起來
  });
});

test('FORMAT.md 寫了每一張表、每一個檢視表與它們的每一個欄位', async () => {
  const db = await open();
  const names = all(db, "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'").map((r) => String(r.name));
  assert.equal(names.length, RAW_TABLES.length + DERIVED_TABLES.length + USER_TABLES.length + VIEW_NAMES.length + 2);
  const section = (from: string) => { const start = FORMAT.indexOf(from); return start < 0 ? '' : FORMAT.slice(start, FORMAT.indexOf('\n### ', start + 1) < 0 ? undefined : FORMAT.indexOf('\n### ', start + 1)); };
  const common = section('## 共同的欄位');
  const missing: string[] = [];
  for (const name of names) {
    if (!FORMAT.includes(`\`${name}\``)) missing.push(name);
    const columns = all(db, `SELECT name FROM pragma_table_info('${name}')`).map((r) => String(r.name));
    const text = name.startsWith('v_') ? section(`### \`${name}\``) + common : name === 'meta' ? '' : FORMAT;
    if (name !== 'meta') for (const column of columns) if (!text.includes(`\`${column}\``)) missing.push(`${name}.${column}`);
  }
  assert.deepEqual(missing, []);
});
