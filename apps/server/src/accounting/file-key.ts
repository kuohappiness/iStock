// 加密的帳務檔用的鑰匙（docs/tasks/accounting.md〈加密段〉的〈鑰匙〉）：隨機 32 個位元組，只在保管處。
// - 主機（Linux 部署）一律加密；Windows 上原本就有、沒加密的檔照舊，之後新建的才加密。
// - 只有「保管處沒有鑰匙，而且帳務資料夾裡一個加密的檔都沒有」才產生。有加密的檔卻沒有鑰匙是出事了：停下來，不產生新的、不建新的檔。
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isPlain, isSealed, lastGoodOf } from '@istock/accounting';
import type { Bytes } from '@istock/accounting';
import { AccountingDbError } from './db.ts';
import type { AccountVault } from './accounts.ts';

export const FILE_KEY = 'accounting.file-key'; // leak-ok: 保管處裡的名稱，不是金鑰
/** 保管處沒有「刪掉」：清掉的寫成這個。 */
const NONE = '-';

/** 資料夾裡（含每一層的備份）有沒有加密的帳務檔。 */
const anySealed = (dir: string): boolean => existsSync(dir)
  && readdirSync(dir, { recursive: true, withFileTypes: true }).some((e) => e.isFile() && isSealed(join(e.parentPath, e.name)));

/** 打開 file 要用的鑰匙；undefined 是照一般的檔開。沒有鑰匙也不能產生時丟出錯誤，什麼都不動。 */
export async function fileKey(vault: AccountVault, dir: string, file: string, sealedOnly: boolean): Promise<Bytes | undefined> {
  const saved = vault.get(FILE_KEY);
  const has = saved !== undefined && saved !== NONE;
  // 不是一般的 SQLite，卻有鑰匙、有前一晚的那一份或別的加密的檔：是加密的檔壞到認不出來。
  if (!sealedOnly && existsSync(file) && !isSealed(file) && !existsSync(lastGoodOf(file)) && (isPlain(file) || (!has && !anySealed(dir)))) return undefined;
  if (has) {
    const key = Buffer.from(saved, 'base64');
    if (key.length !== 32 || key.toString('base64') !== saved) throw new AccountingDbError('fileKeyInvalid');
    return key;
  }
  if (anySealed(dir)) throw new AccountingDbError('fileKeyMissing');
  const key = randomBytes(32);
  const text = key.toString('base64');
  try { await vault.set(FILE_KEY, text); } catch { throw new AccountingDbError('fileKeyUnsaved'); }
  if (vault.get(FILE_KEY) !== text) throw new AccountingDbError('fileKeyUnsaved');
  return key;
}

/** 帳務全部刪掉之後：以前複製走的、硬碟上殘留的都解不開。 */
export async function dropFileKey(vault: AccountVault): Promise<void> {
  if ((vault.get(FILE_KEY) ?? NONE) !== NONE) await vault.set(FILE_KEY, NONE);
}
