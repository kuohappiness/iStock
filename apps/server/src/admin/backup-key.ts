// 帳務備份的鑰匙（docs/tasks/accounting.md〈加密段〉的〈在兩台之間傳〉）：由電腦產生，存在使用者自己帳號的保管處（Windows 的 DPAPI），
// 不在伺服器的資料夾、不進檔名、log 與命令列。復原碼就是這把鑰匙換一種寫法，給使用者收進密碼管理程式：電腦重裝之後，舊備份才打得開。
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, renameSync, rmSync } from 'node:fs';
import type { Bytes } from '@istock/accounting';
import type { Vault } from '../vault/vault.ts';
import { AdminError } from './channel.ts';

const NAME = 'accounting.backup-key';
const KEY_BYTES = 32;
/** 抄錯看得出來。 */
const CHECK_BYTES = 3;
/** 去掉 I、L、O、U：抄的時候不會和 1、0 弄混。 */
const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const check = (key: Bytes) => createHash('sha256').update('istock-accounting recovery\0').update(key).digest().subarray(0, CHECK_BYTES);

/** 鑰匙 → 復原碼：56 個字，每 7 個字一組。 */
export function recoveryCode(key: Bytes): string {
  const bits = [...key, ...check(key)].map((b) => b.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{5}/g)!.map((five) => LETTERS[parseInt(five, 2)]).join('').match(/.{7}/g)!.join('-');
}
/** 復原碼 → 鑰匙；大小寫、空白與連字號不管，抄錯了是 undefined。 */
export function keyOfCode(text: string): Bytes | undefined {
  const letters = text.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (letters.length !== 56 || [...letters].some((c) => !LETTERS.includes(c))) return undefined;
  const bytes = Buffer.from([...letters].map((c) => LETTERS.indexOf(c).toString(2).padStart(5, '0')).join('').match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const key = bytes.subarray(0, KEY_BYTES);
  return check(key).equals(bytes.subarray(KEY_BYTES)) ? key : undefined;
}

export function readBackupKey(vault: Pick<Vault, 'get'>): Bytes | undefined {
  const saved = vault.get(NAME);
  if (saved === undefined) return undefined;
  const key = Buffer.from(saved, 'base64');
  if (key.length !== KEY_BYTES) throw new AdminError('這個帳號存的備份鑰匙看不懂：用復原碼放回去（accounting-backup-key --restore）', 'key');
  return key;
}
export async function saveBackupKey(vault: Pick<Vault, 'get' | 'set'>, key: Bytes): Promise<void> {
  const text = Buffer.from(key).toString('base64');
  await vault.set(NAME, text);
  if (vault.get(NAME) !== text) throw new AdminError('備份的鑰匙存不進去', 'key');
}
/**
 * 打開這個帳號放備份鑰匙的保管處。檔在卻解不開（重裝後把舊的複製回來、密碼被重設）：平常說怎麼辦；
 * 正要用復原碼放回去的，存的時候才把舊檔改名留著、存到新的，沒存成就換回來（可能只是一時讀不到）。
 */
export async function openUserVault(file: string, create: () => Vault, restoring: boolean): Promise<Vault> {
  let vault = create();
  try { await vault.load(); return vault; } catch {
    if (!restoring) throw new AdminError('這個帳號存的備份鑰匙讀不出來：用復原碼放回去（accounting-backup-key --restore）', 'key');
  }
  vault = create();
  return {
    ...vault,
    get: (name) => vault.get(name),
    async set(name, value) {
      let aside = `${file}.unreadable`;
      for (let n = 2; existsSync(aside); n++) aside = `${file}.unreadable.${n}`;
      renameSync(file, aside);
      try {
        const next = create();
        await next.load();
        await next.set(name, value);
        vault = next;
      } catch (error) { rmSync(file, { force: true }); renameSync(aside, file); throw error; }
    },
  };
}
export const newBackupKey = (): Bytes => randomBytes(KEY_BYTES);
