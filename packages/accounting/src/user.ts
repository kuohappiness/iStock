// 使用者自己寫的（docs/tasks/trade-analysis.md 3.7）：長期持有的標記、實收的股利、手續費折扣。重抓不回來，重算不碰。
// 三張表只增不改：改一次、拿掉一次都是多寫一列，合併兩份時照編號加沒有的，拿掉的不會跑回來。每個對象看最新的那一列（schema.ts 的檢視表）。
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDay } from './raw.ts';
import { inTransaction, USER_TABLES } from './schema.ts';

export type HoldingMark = 'long' | 'trade';
export interface FeePlanRow { /** 從哪一天起。 */ from: string; /** 打幾折：六折是 0.6。 */ discount: number; /** 打折後一筆最少收多少。 */ minFee: number; /** 券商給的手續費：list 還沒打折、net 打過折、auto 自動判斷。 */ basis: 'list' | 'net' | 'auto' }
export interface DividendKey { account: string; instrument: string; exDay: string }
/** at：現在（epoch 微秒）。newId 給測試換掉。 */
export interface WriteOptions { at: number; newId?: () => string }

type Value = string | number | null;
const TEXT = /^[\x21-\x7e]{1,64}$/;
const check = (ok: boolean): void => { if (!ok) throw new TypeError('使用者寫的內容不對'); };
const amountOk = (n: number): boolean => Number.isFinite(n) && n >= 0 && n <= 1e12;

/** 和現在算數的一樣就不寫。回有沒有寫。 */
function append(db: DatabaseSync, table: (typeof USER_TABLES)[number], key: Record<string, string>, value: Record<string, Value>, { at, newId = randomUUID }: WriteOptions): boolean {
  check(Number.isSafeInteger(at) && at > 0);
  const names = Object.keys(value);
  const last = db.prepare(`SELECT ${names.join(', ')}, written_at FROM ${table} WHERE ${Object.keys(key).map((k) => `${k} = ?`).join(' AND ')} ORDER BY written_at DESC, id DESC LIMIT 1`).get(...Object.values(key)) as (Record<string, Value> & { written_at: number }) | undefined;
  if (names.every((name) => (last?.[name] ?? null) === value[name])) return false;
  const row = { id: newId(), ...key, ...value, // 時鐘往回跑、或兩台差一點：看過舊的之後才改的，一定要比較新。
    written_at: Math.max(at, (last?.written_at ?? 0) + 1) };
  db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  return true;
}

/** 標一檔是長期持有還是交易；null 是拿掉標記。 */
export function writeMark(db: DatabaseSync, instrument: string, mark: HoldingMark | null, options: WriteOptions): boolean {
  check(TEXT.test(instrument) && (mark === null || mark === 'long' || mark === 'trade'));
  return append(db, 'holding_mark', { instrument }, { mark }, options);
}
/** 把一次股利改成實收多少；null 是拿掉、回到估算。 */
export function writeReceived(db: DatabaseSync, { account, instrument, exDay }: DividendKey, amount: number | null, options: WriteOptions): boolean {
  check(TEXT.test(account) && TEXT.test(instrument) && isDay(exDay) && (amount === null || amountOk(amount)));
  return append(db, 'dividend_received', { account, instrument, ex_day: exDay }, { amount }, options);
}
/** 一個帳戶的手續費折扣整份換掉：沒列出來的那幾天拿掉。回有沒有改到。 */
export function writeFeePlans(db: DatabaseSync, account: string, plans: readonly FeePlanRow[], options: WriteOptions): boolean {
  check(TEXT.test(account) && new Set(plans.map((p) => p.from)).size === plans.length
    && plans.every((p) => isDay(p.from) && p.discount > 0 && p.discount <= 1 && amountOk(p.minFee) && ['list', 'net', 'auto'].includes(p.basis)));
  return inTransaction(db, () => {
    const before = (db.prepare('SELECT from_day FROM v_fee_plan WHERE account = ?').all(account) as { from_day: string }[]).map((r) => r.from_day);
    let changed = false;
    for (const from_day of before.filter((day) => !plans.some((p) => p.from === day))) changed = append(db, 'fee_plan', { account, from_day }, { discount: null, min_fee: null, basis: null }, options) || changed;
    for (const p of plans) changed = append(db, 'fee_plan', { account, from_day: p.from }, { discount: p.discount, min_fee: p.minFee, basis: p.basis }, options) || changed;
    return changed;
  });
}

/** 使用者寫過幾筆（改過、拿掉的都算）：只會變多，變少就是有一份不見了。 */
export const countWritten = (db: DatabaseSync): number => [...USER_TABLES, 'check_state'].reduce((n, table) => n + Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n), 0);

/** 處理了沒（check_state）是改同一列：時間比較晚的算數，一樣的照固定的順序挑，兩台才會一樣。 */
export const NEWER_STATE = "(excluded.updated_at, excluded.handled, COALESCE(excluded.note, '')) > (check_state.updated_at, check_state.handled, COALESCE(check_state.note, ''))";

/** 另一份裡有、這一份沒有的（或比這裡新的）各有幾筆。fetches 是少的那幾次查詢的編號。兩份都要是現在的格式。 */
export function lacking(db: DatabaseSync, other: DatabaseSync): { fetches: string[]; symbols: number; marks: number } {
  const ids = (table: string): string[] => {
    const have = db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`);
    return (other.prepare(`SELECT id FROM ${table} ORDER BY rowid`).all() as { id: string }[]).map((r) => r.id).filter((id) => !have.get(id));
  };
  const older = db.prepare("SELECT 1 FROM check_state WHERE item_id = ? AND (updated_at, handled, COALESCE(note, '')) >= (?, ?, COALESCE(?, ''))");
  const states = (other.prepare('SELECT item_id, updated_at, handled, note FROM check_state').all() as Record<string, Value>[]).filter((s) => !older.get(s.item_id!, s.updated_at!, s.handled!, s.note!));
  return { fetches: ids('fetch'), symbols: ids('symbol_fact').length, marks: USER_TABLES.reduce((n, table) => n + ids(table).length, states.length) };
}
