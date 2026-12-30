// 兩台之間搬帳務的測試共用的：收集過幾天的一台、備份鑰匙、打開一份看有哪幾天。內容全是假的券商（fake-accounting.ts）給的。
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isSealed, openAccounting, openReadOnly } from '@istock/accounting';
import { MIGRATIONS } from '../../../../packages/accounting/src/schema.ts';
import { FILE_KEY } from '../../src/accounting/file-key.ts';
import { pcFiles } from '../../src/admin/accounting-files.ts';
import { at, collectKit } from './collect-kit.ts';

export type Books = Awaited<ReturnType<typeof collectKit>>;
/** 電腦的備份鑰匙。 */
export const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 41 + 7) % 256));
export const KEY_TEXT = KEY.toString('base64');

/** 只有證券帳戶，再收集這幾天。 */
export async function collected(s: Books, ...days: string[]): Promise<Books> {
  s.fake.accounts = s.fake.accounts.filter((a) => a.account_type === 'S');
  await s.on();
  for (const day of days) { s.clock.now = at(`${day}T20:00`); await s.tick(); }
  return s;
}
/** 確認過代稱對到哪個帳戶，才會接著收集。 */
export async function confirmed(s: Books): Promise<void> {
  const { accept } = await s.confirming();
  await accept({ 'sinopac-S1': 1 });
  await s.idle();
}
/** 伺服器自己的帳務檔的鑰匙。 */
export const ownKey = (s: Books) => Buffer.from(s.vault.get(FILE_KEY)!, 'base64');
/** 直接改這台的帳務檔：使用者在畫面上寫的，那一段還沒有做。伺服器要沒開著它。 */
export async function change(s: Books, fn: (db: DatabaseSync) => unknown): Promise<void> {
  const { db, save } = await openAccounting(s.dbFile, { now: Date.now, key: isSealed(s.dbFile) ? ownKey(s) : undefined });
  try { fn(db); save(); } finally { db.close(); }
}
/** 換成比現在新一版的格式：以後的版本做的檔。 */
export async function makeNewer(file: string, key: Uint8Array = KEY): Promise<void> { // leak-ok: 型別，不是金鑰
  (await openAccounting(file, { now: Date.now, key, migrations: [...MIGRATIONS, () => {}] })).db.close();
}
/** 資料夾裡每一份帳務檔都是加密的。 */
export function allSealed(s: Books): void {
  const dir = join(s.dataDir, 'accounting');
  const files = existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && f.name.includes('.sqlite')) : [];
  for (const f of files) assert.ok(isSealed(join(f.parentPath, f.name)), f.name);
}
export const pc = (s: Books) => pcFiles({ call: (name, args) => s.call(name, args) });
/** 這一份加密的檔裡有哪幾天的餘額。 */
export function daysIn(file: string, key: Uint8Array = KEY): string[] { // leak-ok: 型別，不是金鑰
  const db = openReadOnly(file, undefined, Buffer.from(key));
  try { return db.prepare("SELECT DISTINCT trading_day AS day FROM fetch WHERE query = 'balance' AND status = 'ok' ORDER BY 1").all().map((row) => String(row.day)); } finally { db.close(); }
}
export const noKey = (text: string, what: string) => { for (const form of [KEY_TEXT, KEY.toString('hex')]) assert.ok(!text.includes(form), `${what}裡沒有鑰匙`); };
