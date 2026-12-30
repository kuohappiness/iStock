// 第 1 版的檔升到第 2 版（docs/tasks/trade-analysis.md 3.7、AC-T-10）：什麼都沒少；停在哪一步都回得來；兩台各升一次一模一樣；只認得第 1 版的程式不動第 2 版的檔。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AccountingFormatError, exportDatabase, exportSealed, importDatabase, isSealed, openAccounting, openCopy, openReadOnly, rebuild, sealedFormat, setCheckState, summarize, writeMark } from '../src/index.ts';
import { loadSample, makeSample, playSample } from '../src/sample.ts';
import { DERIVED_TABLES, RAW_TABLES } from '../src/schema.ts';
import type { SaveStep } from '../src/sealed.ts';
import { all, closedLot, dumpTables, makeVersion1, NOW, open, realizedRound, sale, tempDir, VERSION_1 } from './support/kit.ts';

const KEY = Buffer.alloc(32, 7);
const newPath = () => join(tempDir(), 'accounting.sqlite');
const small = () => playSample({ until: '2026-03-10', collectFrom: '2026-03-02', trades: [
  { day: '2026-03-02', act: 'open', symbol: '9101', quantity: 2000, price: 5000 }, { day: '2026-03-04', act: 'close', symbol: '9101', quantity: 1000, price: 5200 },
] });
const VIEWS_1 = ['v_trade', 'v_realized', 'v_closed_lot', 'v_open_lot', 'v_position_day', 'v_covered_day', 'v_check_item'];
const tooNew = (e: unknown) => e instanceof AccountingFormatError && e.code === 'tooNew';
/** 每個舊的檢視表，只看原本就有的欄位。 */
const oldViews = (db: DatabaseSync, columns: Map<string, string[]>) => VIEWS_1.map((v) => `${v}\n${all(db, `SELECT ${columns.get(v)!.join(', ')} FROM ${v}`).map((r) => JSON.stringify(r)).sort().join('\n')}`).join('\n');
const columnsOf = (db: DatabaseSync) => new Map(VIEWS_1.map((v) => [v, all(db, `SELECT name FROM pragma_table_info('${v}')`).map((c) => String(c.name))]));

test('原始層、標過處理的、每個舊檢視表的每個舊欄位一筆不差；多的欄位只加在最後', async () => {
  const source = await open(':memory:');
  loadSample(source, makeSample(3));
  rebuild(source);
  const [item] = all(source, 'SELECT item_id FROM check_item LIMIT 1');
  setCheckState(source, String(item?.item_id ?? 'x'), { handled: true, note: '看過了', at: 5 });
  const path = newPath();
  await makeVersion1(path, source);
  const before = openReadOnly(path);
  const columns = columnsOf(before);
  const [raw, derived, views] = [dumpTables(before, [...RAW_TABLES, 'check_state']), dumpTables(before, DERIVED_TABLES.filter((t) => t !== 'closed_lot')), oldViews(before, columns)];
  before.close();
  const { db, backupPath } = await openAccounting(path, { now: NOW });
  for (const [view, names] of columnsOf(db)) assert.deepEqual(names.slice(0, columns.get(view)!.length), columns.get(view), view);
  for (const recalculated of [false, true]) {
    if (recalculated) rebuild(db);
    assert.equal(dumpTables(db, [...RAW_TABLES, 'check_state']), raw);
    assert.equal(dumpTables(db, DERIVED_TABLES.filter((t) => t !== 'closed_lot')), derived);
    assert.equal(oldViews(db, columns), views);
  }
  db.close();
  const backup = openReadOnly(backupPath!, 1);
  assert.equal(dumpTables(backup, [...RAW_TABLES, 'check_state']), raw);
  backup.close();
});

test('每一批含多少除權息：升級重算之後就有，和券商給的一樣；融資融券是空的，不是 0', async () => {
  const source = await open();
  realizedRound(source, ['2026-03-04', '2026-03-04'], [sale({ quantity: 3000, pnl: 5000 }), sale({ code: '9102', cond: 'MarginTrading' })], [
    [closedLot({ ex_dividend_amt: 1500 }), closedLot({ date: '2026-03-03', ex_dividend_amt: 0 }), closedLot({ date: '2026-03-03', price: 51, ex_dividend_amt: -20 })],
    [closedLot({ code: '9102', cond: 'MarginTrading', ex_dividend_amt: 700 })],
  ]);
  rebuild(source);
  const path = newPath();
  await makeVersion1(path, source);
  const { db } = await openAccounting(path, { now: NOW });
  rebuild(db);
  assert.deepEqual(all(db, 'SELECT symbol, lot_no, ex_dividend FROM v_closed_lot ORDER BY symbol, lot_no').map((r) => Object.values(r)), [['9101', 1, 1500], ['9101', 2, 0], ['9101', 3, -20], ['9102', 1, null]]);
  db.close();
});

test('同一份檔在兩台各升一次：一模一樣（第一次整份搬要兩邊相同才算）', async () => {
  const source = await open();
  loadSample(source, small());
  setCheckState(source, 'x', { handled: true, at: 5 });
  rebuild(source);
  const [one, two] = [newPath(), newPath()];
  await makeVersion1(one, source);
  copyFileSync(one, two);
  // 一台是打開時升的，一台是匯入別人的第 1 版。
  const { db } = await openAccounting(one, { now: NOW });
  rebuild(db);
  const fresh = await open();
  await importDatabase(fresh, two, { now: NOW });
  const copy = openCopy(two);
  assert.deepEqual([summarize(fresh), summarize(copy)], [summarize(db), summarize(db)]);
  assert.equal(summarize(db).format, 2);
  copy.close();
  db.close();
});

test('升到一半硬停：一般的檔回得到第 1 版，再開一次照樣升得完', async () => {
  const source = await open();
  loadSample(source, small());
  rebuild(source);
  const path = newPath();
  await makeVersion1(path, source);
  const index = new URL('../src/schema.ts', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `const { MIGRATIONS, openAccounting } = await import(${JSON.stringify(index)});
    await openAccounting(process.argv[1], { now: Date.now, migrations: [MIGRATIONS[0], (db) => { MIGRATIONS[1](db); console.log('half'); process.kill(process.pid, 'SIGKILL'); }] });`, path], { encoding: 'utf8' });
  assert.equal(child.stdout.trim(), 'half', child.stderr);
  const old = await openAccounting(path, { now: NOW, migrations: VERSION_1 });
  assert.equal(dumpTables(old.db, RAW_TABLES), dumpTables(source, RAW_TABLES));
  old.db.close();
  const { db } = await openAccounting(path, { now: NOW });
  rebuild(db);
  assert.equal(summarize(db).digest, summarize(source).digest);
  db.close();
});

test('升級後存回加密的檔時停在任何一步：硬碟上不是第 1 版就是第 2 版，都打得開；備份也是加密的', async () => {
  const source = await open();
  loadSample(source, small());
  rebuild(source);
  const seen = new Set<number>();
  for (const step of ['writing', 'written', 'checked', 'linked', 'kept', 'renamed'] satisfies SaveStep[]) {
    const path = newPath();
    await makeVersion1(path, source, KEY);
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./support/sealed-child.ts', import.meta.url)), path, KEY.toString('hex'), '0', step, '999'], { encoding: 'utf8' });
    assert.equal(child.stdout, '', `${step}：還沒加東西就停了`);
    if (process.platform !== 'win32') assert.equal(child.signal, 'SIGKILL', step);
    seen.add(sealedFormat(path)!);
    const { db } = await openAccounting(path, { now: NOW, key: KEY });
    rebuild(db);
    assert.equal(summarize(db).digest, summarize(source).digest, step);
    db.close();
    assert.equal(sealedFormat(path), 2);
    for (const name of readdirSync(dirname(path), { recursive: true, encoding: 'utf8' }).filter((n) => /sqlite/.test(n))) assert.ok(isSealed(join(dirname(path), name)), `${step}：${name}`);
  }
  assert.deepEqual([...seen].sort(), [1, 2]);
});

test('只認得第 1 版的程式遇到第 2 版的檔：打開、唯讀都說太新，兩邊一個位元都不動', async () => {
  const source = await open();
  loadSample(source, small());
  writeMark(source, 'TWSE:000011', 'long', { at: 1 });
  rebuild(source);
  const [plain, sealed] = [newPath(), newPath()];
  exportDatabase(source, plain);
  exportSealed(source, sealed, KEY);
  const before = [plain, sealed].map((p) => readFileSync(p));
  for (const [path, key] of [[plain, undefined], [sealed, KEY]] as const) {
    await assert.rejects(openAccounting(path, { now: NOW, migrations: VERSION_1, key }), tooNew);
    assert.throws(() => openReadOnly(path, 1, key), tooNew);
    assert.deepEqual(readdirSync(dirname(path)), ['accounting.sqlite']);
  }
  assert.ok([plain, sealed].every((p, i) => readFileSync(p).equals(before[i]!)));
});
