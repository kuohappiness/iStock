import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { after } from 'node:test';
import { openAccounting, recordFetch } from '../../src/index.ts';
import type { FetchInput, Identity, Json } from '../../src/index.ts';
import { DERIVED_TABLES, MIGRATIONS, RAW_TABLES } from '../../src/schema.ts';

const cleanups: (() => void)[] = [];
after(() => { for (const fn of cleanups.reverse()) fn(); });
export const NOW = () => Date.parse('2026-03-20T00:00:00Z');

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'istock-accounting-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
export async function open(path = join(tempDir(), 'accounting.sqlite')): Promise<DatabaseSync> {
  const { db } = await openAccounting(path, { now: NOW });
  db.exec('PRAGMA synchronous = OFF'); // 測試不怕斷電，不用每次都等磁碟
  cleanups.push(() => { if (db.isOpen) db.close(); });
  return db;
}
/** 只認得第 1 版的程式：打開時給它這個。 */
export const VERSION_1 = MIGRATIONS.slice(0, 1);
/** 第 1 版的檔，內容和 from（現在的格式）一樣；使用者寫的那三張表第 1 版還沒有。 */
export async function makeVersion1(path: string, from: DatabaseSync, key?: Uint8Array): Promise<void> {
  const { db, save } = await openAccounting(path, { now: NOW, migrations: VERSION_1, key });
  // 一次存：一列存一次的話，Windows 上幾萬列要好幾分鐘。
  db.exec('BEGIN');
  for (const table of [...RAW_TABLES, ...[...DERIVED_TABLES].reverse(), 'check_state']) {
    const columns = all(db, `SELECT name FROM pragma_table_info('${table}')`).map((c) => c.name);
    const put = db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
    for (const row of all(from, `SELECT ${columns.join(', ')} FROM ${table} ORDER BY rowid`)) put.run(...Object.values(row));
  }
  db.exec('COMMIT');
  save();
  db.close();
}
export type Row = Record<string, string | number | null>;
export const all = (db: DatabaseSync, sql: string, ...values: (string | number)[]): Row[] => (db.prepare(sql).all(...values) as Row[]).map((r) => ({ ...r }));
/** 一張表的全部內容，連型別都算（1 和 1.0 不一樣）；照存的順序。 */
export const dumpTables = (db: DatabaseSync, tables: readonly string[]): string => tables.map((t) => {
  const columns = all(db, `SELECT name FROM pragma_table_info('${t}')`).map((c) => c.name);
  return `${t}\n${all(db, `SELECT ${columns.map((c) => `${c}, typeof(${c}) AS t_${c}`).join(', ')} FROM ${t} ORDER BY rowid`).map((r) => JSON.stringify(r)).join('\n')}`;
}).join('\n');
export const dumpDerived = (db: DatabaseSync): string => dumpTables(db, DERIVED_TABLES);
export const dumpRaw = (db: DatabaseSync): string => dumpTables(db, RAW_TABLES);

// ---- 手寫的查詢 ----

export const IDENTITIES: Identity[] = [{ real: 'FAKE-ACCT-0001', alias: 'acct-1' }];
/** 台北時間的 epoch 微秒。 */
export const at = (day: string, time = '20:30'): number => Date.parse(`${day}T${time}:00+08:00`) * 1000;
export const position = (over: Record<string, Json> = {}): Json => ({ id: 0, code: '9101', direction: 'Buy', quantity: 1000, price: 50, last_price: 51, pnl: 1000, yd_quantity: 1000, cond: 'Cash', ...over });
/** price 寫一股的價格，存進去的照券商換成整批的付出成本。 */
export const openLot = (over: Record<string, Json> = {}): Json => {
  const row = { date: '2026-03-02', code: '9101', quantity: 1000, price: 50, last_price: 51, dseq: 'D1', direction: 'Buy', pnl: 1000, currency: 'TWD', fee: 71, cond: 'Cash', ...over } as Record<string, Json>;
  return { ...row, price: typeof row.price === 'number' && typeof row.quantity === 'number' ? Number((row.price * row.quantity).toFixed(6)) : row.price! };
};
/** 這幾批的均價，照券商只寫到分。 */
export const averageOf = (lots: readonly Json[]): number => {
  const list = lots as { price: number; quantity: number }[];
  return Number((list.reduce((n, lot) => n + lot.price, 0) / list.reduce((n, lot) => n + lot.quantity, 0)).toFixed(2));
};
export const sale = (over: Record<string, Json> = {}): Json => ({ id: 0, code: '9101', quantity: 1000, pnl: 1000, date: '2026-03-04', dseq: 'D2', price: 51.5, pr_ratio: 0.02, pnl_pct: 2, cond: 'Cash', seqno: '000002', ...over });
export const closedLot = (over: Record<string, Json> = {}): Json => ({ date: '2026-03-02', code: '9101', quantity: 1000, dseq: 'D1', fee: 71, tax: 0, currency: 'TWD', price: 50, cost: 50_071, shortselling_fee: 0, ex_dividend_amt: 0, interest: 0, trade_type: 'Common', cond: 'Cash', ...over });

const BASE = { source: 'sinopac', account: 'acct-1', accountType: 'securities', unit: 'Share', clientVersion: '1.8.1' } as const;
const taipeiDay = (micros: number) => new Date(micros / 1000 + 8 * 3_600_000).toISOString().slice(0, 10);
export const fetchInput = (input: Pick<FetchInput, 'query' | 'fetchedAt'> & Partial<FetchInput>): FetchInput => ({
  ...BASE, purpose: 'daily', ...(input.error === undefined ? { rows: [] } : {}), ...(['balance', 'settlements', 'margin'].includes(input.query) && input.fetchedAt > 0 ? { tradingDay: taipeiDay(input.fetchedAt) } : {}), ...input,
});
export const record = (db: DatabaseSync, input: Parameters<typeof fetchInput>[0]) => recordFetch(db, fetchInput(input), IDENTITIES);
/** 查一次庫存，後面接每一筆的明細（undefined 是沒查到）。 */
export function positionsRound(db: DatabaseSync, day: string, rows: Json[], lots: (Json[] | undefined)[] = [], more: { time?: string; at?: number; purpose?: FetchInput['purpose'] } = {}): string {
  const fetchedAt = more.at ?? at(day, more.time);
  const purpose = more.purpose ?? 'daily';
  const { id } = record(db, { query: 'positions', tradingDay: purpose === 'manual' ? undefined : day, fetchedAt, purpose, rows });
  lots.forEach((list, seq) => { if (list) record(db, { query: 'position_lots', fetchedAt: fetchedAt + seq + 1, purpose, parent: { fetch: id, seq }, rows: list }); });
  return id;
}
/** 查一次已實現，後面接每一筆的明細。 */
export function realizedRound(db: DatabaseSync, [from, to]: [string, string], rows: Json[], lots: (Json[] | undefined)[] = [], fetchedAt = at(to, '20:31')): string {
  const { id } = record(db, { query: 'realized', from, to, fetchedAt, rows });
  lots.forEach((list, seq) => { if (list) record(db, { query: 'realized_lots', fetchedAt: fetchedAt + seq + 1, parent: { fetch: id, seq }, rows: list }); });
  return id;
}
