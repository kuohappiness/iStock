// Linux 部署的帳密保管處：加密的檔加上分開放的鑰匙檔（docs/tasks/linux-host.md 3.2；D-021 第 2 點）。
// 還沒接線：linux.createVault() 照舊一律拒存，要明確的設定（--deployment container）才會用到這一份，那是下一個 PR。
// - 每個值各自用 AES-256-GCM 加密，每次寫入都用新的隨機 nonce；格式的版本與名稱算進驗證，換了位置就解不開。
// - 鑰匙只有在「鑰匙檔和加密的檔都不在」時才產生。加密的檔在、鑰匙不見是拒絕：重新產生會把舊的值全部丟掉。
// - 讀之前檢查擁有者與權限，檢查和讀是同一個開好的檔；資料夾也先開好，再從它底下開檔（Node 沒有 openat，
//   用 /proc/self/fd/<編號>/ 代替），中間被換掉也不會讀到別的檔。
// - 任何一處不對就整份拒絕，不清空、不覆蓋：原檔留著給人看。錯誤只說原因與值的名稱，不帶值與路徑（作業系統的錯誤訊息有路徑，不轉交）。
// - 擋不住的：整台主機被拿走；把加密的檔（或其中一個值）換回以前的版本，或刪掉一個值（要伺服器的帳號或系統管理員才做得到）。
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { posix } from 'node:path';
import type { Logger } from '../../core/log.ts';
import { isVaultName, isVaultValue, VaultRefusedError } from '../../vault/vault.ts';
import type { Vault } from '../../vault/vault.ts';

const FORMAT = 1;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** 打不開或寫不進去的原因（log 印得出來的代碼）。 */
export type VaultFailure = 'VAULT_KEY_MISSING' | 'VAULT_KEY_INVALID' | 'VAULT_PERMISSION' | 'VAULT_TAMPERED' | 'VAULT_FORMAT_UNKNOWN' | 'VAULT_CHANGED' | 'VAULT_SAME_FOLDER' | 'VAULT_IO';

export class VaultFailedError extends Error {
  readonly code: VaultFailure;
  constructor(code: VaultFailure, message: string) {
    super(message);
    this.name = 'VaultFailedError';
    this.code = code;
  }
}

export interface FileVaultOptions {
  /** 加密的檔。 */
  file: string;
  /** 鑰匙檔：放在另一個儲存區，只拿到其中一個檔解不開。和加密的檔同一個資料夾就拒絕。 */
  keyFile: string;
  log: Pick<Logger, 'info' | 'warn'>;
}

const errno = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? code : '不明的錯誤';
};

/** 作業系統的錯誤換成不帶路徑的；已經是我們的就照舊。 */
function failure(error: unknown, what: string): VaultFailedError {
  if (error instanceof VaultFailedError) return error;
  const code = errno(error);
  if (code === 'ELOOP') return new VaultFailedError('VAULT_PERMISSION', `${what}是捷徑，不讀`);
  if (code === 'EACCES' || code === 'EPERM') return new VaultFailedError('VAULT_PERMISSION', `${what}沒有權限（${code}）`);
  return new VaultFailedError('VAULT_IO', `${what}讀寫失敗（${code}）`);
}

/** 開好的檔或資料夾是自己的、權限剛好對；回它在硬碟上的編號（同一個東西從哪個路徑開都一樣）。 */
function checkOwned(fd: number, what: string, kind: 'file' | 'dir'): string {
  const stat = fstatSync(fd);
  if (kind === 'file' && !stat.isFile()) throw new VaultFailedError('VAULT_PERMISSION', `${what}不是一般的檔案`);
  if (stat.uid !== process.geteuid!()) throw new VaultFailedError('VAULT_PERMISSION', `${what}的擁有者不是伺服器的帳號`);
  const want = kind === 'dir' ? 0o700 : 0o600;
  const got = stat.mode & 0o777;
  if (got !== want) throw new VaultFailedError('VAULT_PERMISSION', `${what}的權限是 ${got.toString(8).padStart(4, '0')}，要 ${want.toString(8).padStart(4, '0')}`);
  return `${stat.dev}:${stat.ino}`;
}

/** 開好檔所在的資料夾、檢查過，再把「這個資料夾裡的檔」交給 use。 */
function inFolder<T>(path: string, what: string, use: (at: (name: string) => string, name: string, folder: number, id: string) => T): T {
  let fd: number;
  try {
    fd = openSync(posix.dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    if (errno(error) === 'ENOTDIR') throw new VaultFailedError('VAULT_PERMISSION', `${what}所在的資料夾是捷徑，或不是資料夾`);
    throw failure(error, `${what}所在的資料夾`);
  }
  try {
    const id = checkOwned(fd, `${what}所在的資料夾`, 'dir');
    return use((name) => `/proc/self/fd/${fd}/${name}`, posix.basename(path), fd, id);
  } catch (error) {
    throw failure(error, what);
  } finally {
    closeSync(fd);
  }
}

/** 讀一個只有自己讀寫得到的檔；不在時 data 是 undefined。folder 是資料夾在硬碟上的編號。 */
function readOwned(path: string, what: string): { data: Buffer | undefined; folder: string } {
  return inFolder(path, what, (at, name, _fd, folder) => {
    let fd: number;
    try {
      // O_NONBLOCK：是具名管道時不要卡在打開。
      fd = openSync(at(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (errno(error) === 'ENOENT') return { data: undefined, folder };
      throw error;
    }
    try {
      checkOwned(fd, what, 'file');
      return { data: readFileSync(fd), folder };
    } finally {
      closeSync(fd);
    }
  });
}

const leftover = (name: string) => `${name}.tmp`;

/**
 * 先寫暫存檔、fsync，再換上去、fsync 資料夾：中途斷電時，原本的檔不是舊的就是新的。replace 是 false 時不蓋掉已經在的檔。
 * placed 在換上去之後、fsync 資料夾之前呼叫：最後那一步失敗時照樣回報錯誤，但檔已經是新的。
 */
function writeOwned(path: string, what: string, data: Buffer, replace: boolean, placed?: () => void): void {
  inFolder(path, what, (at, name, folder) => {
    const target = at(name);
    const tmp = at(leftover(name));
    const drop = () => {
      try { unlinkSync(tmp); } catch (error) { if (errno(error) !== 'ENOENT') throw error; }
    };
    drop(); // 上次斷電留下的
    try {
      const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600); // O_EXCL：已經有東西（包括捷徑）就失敗
      try {
        fchmodSync(fd, 0o600); // umask 可能拿掉了自己的權限
        writeFileSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (replace) renameSync(tmp, target);
      else { linkSync(tmp, target); unlinkSync(tmp); } // link 不會蓋掉已經在的檔，rename 會
    } catch (error) {
      try { drop(); } catch { /* 原本的錯誤比較重要 */ }
      throw error;
    }
    placed?.();
    fsyncSync(folder);
  });
}

const authenticated = (name: string) => Buffer.from(JSON.stringify(['istock-vault', FORMAT, name]), 'utf8');

/** nonce、密文、驗證碼接成一段。 */
function seal(key: Buffer, name: string, value: string): Buffer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(authenticated(name));
  const text = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, text, cipher.getAuthTag()]);
}

function unseal(key: Buffer, name: string, sealed: Buffer): string {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(authenticated(name));
    decipher.setAuthTag(sealed.subarray(-TAG_BYTES));
    return Buffer.concat([decipher.update(sealed.subarray(NONCE_BYTES, -TAG_BYTES)), decipher.final()]).toString('utf8');
  } catch {
    throw new VaultFailedError('VAULT_TAMPERED', `保管處的 ${name} 解不開：內容被改過，或鑰匙不是原本那一把`);
  }
}

/** 檔的內容只有一種寫法（沒有多的空白與欄位）：讀的時候拿來比，密文以外的地方被改也看得出來。 */
function encode(entries: ReadonlyMap<string, Buffer>): Buffer {
  const text = Object.fromEntries([...entries].map(([name, sealed]) => [name, sealed.toString('base64')]));
  return Buffer.from(JSON.stringify({ format: FORMAT, entries: text }), 'utf8');
}

function decode(raw: Buffer): Map<string, Buffer> {
  const broken = () => new VaultFailedError('VAULT_TAMPERED', '保管處的檔看不懂：內容被改過或不完整');
  let parsed: { format?: unknown; entries?: unknown } | null;
  try { parsed = JSON.parse(raw.toString('utf8')) as typeof parsed; } catch { throw broken(); }
  if (typeof parsed !== 'object' || parsed === null) throw broken();
  if (typeof parsed.format === 'number' && parsed.format !== FORMAT) throw new VaultFailedError('VAULT_FORMAT_UNKNOWN', '保管處的檔是這一版程式不認得的格式版本');
  if (typeof parsed.entries !== 'object' || parsed.entries === null) throw broken();
  const entries = new Map<string, Buffer>();
  for (const [name, sealed] of Object.entries(parsed.entries)) {
    if (!isVaultName(name) || typeof sealed !== 'string') throw broken();
    entries.set(name, Buffer.from(sealed, 'base64'));
  }
  if (!encode(entries).equals(raw)) throw broken();
  return entries;
}

export function createFileVault({ file, keyFile, log }: FileVaultOptions): Vault {
  const VAULT = '保管處的檔';
  const KEY = '鑰匙檔';
  /** 打開過才有；沒打開（或打不開）時不准存，不然會蓋掉原本的值。raw 是檔現在應該有的內容（不在是 undefined）。 */
  let opened: { key: Buffer; raw: Buffer | undefined; sealed: ReadonlyMap<string, Buffer>; values: ReadonlyMap<string, string> } | undefined;

  const checkedKey = (key: Buffer | undefined): Buffer | undefined => {
    if (key && key.length !== KEY_BYTES) throw new VaultFailedError('VAULT_KEY_INVALID', '鑰匙檔的長度不對');
    return key;
  };
  const keyMissing = () => new VaultFailedError('VAULT_KEY_MISSING', '保管處的檔在，鑰匙檔不見了：不重新產生，原本的值會解不開');

  return {
    kind: 'protected',
    async load() {
      opened = undefined;
      const { data: raw, folder } = readOwned(file, VAULT);
      const found = readOwned(keyFile, KEY);
      // 比硬碟上的編號，不比路徑：同一個資料夾可以從捷徑或另一個掛載點進來。
      if (found.folder === folder) throw new VaultFailedError('VAULT_SAME_FOLDER', '保管處的檔和鑰匙檔要放在不同的資料夾');
      let key = checkedKey(found.data);
      if (!key) {
        if (raw) throw keyMissing();
        key = randomBytes(KEY_BYTES);
        writeOwned(keyFile, KEY, key, false);
        log.info('vault.key-created');
      } else if (!raw) {
        log.warn('vault.file-missing', { detail: '鑰匙檔在，保管處的檔不在：當成空的' });
      }
      const sealed = raw ? decode(raw) : new Map<string, Buffer>();
      const values = new Map<string, string>();
      for (const [name, data] of sealed) values.set(name, unseal(key, name, data));
      opened = { key, raw, sealed, values };
      // 產生鑰匙時剛好在 link 與 unlink 之間斷電，會多留一份鑰匙。清不掉沒關係：和鑰匙檔在同一個只有自己進得去的資料夾。
      try { inFolder(keyFile, KEY, (at, name) => unlinkSync(at(leftover(name)))); } catch { /* 平常就沒有 */ }
    },
    async set(name, value) {
      // 不成對的代理字元寫成 UTF-8 會變成別的字，讀回來就不一樣。
      if (!isVaultName(name) || !isVaultValue(value) || !value.isWellFormed()) throw new VaultRefusedError('名稱或值的格式不對');
      if (!opened) throw new VaultRefusedError('保管處還沒打開，不能存');
      // 鑰匙檔在打開之後不見或被換掉時，照舊存進去的話下次啟動就解不開。
      const now = checkedKey(readOwned(keyFile, KEY).data);
      if (!now) throw keyMissing();
      if (!timingSafeEqual(now, opened.key)) throw new VaultFailedError('VAULT_KEY_INVALID', '鑰匙檔和打開時的不是同一把');
      // 檔在打開之後被放回去、換掉或刪掉時，照手上的存會蓋掉別人放的值。
      const disk = readOwned(file, VAULT).data;
      if (disk ? !opened.raw?.equals(disk) : opened.raw) throw new VaultFailedError('VAULT_CHANGED', '保管處的檔在打開之後被動過，不存：重新啟動、確認值都在，再存一次');
      const { key } = opened;
      const sealed = new Map(opened.sealed).set(name, seal(key, name, value));
      const values = new Map(opened.values).set(name, value);
      const raw = encode(sealed);
      writeOwned(file, VAULT, raw, true, () => { opened = { key, raw, sealed, values }; });
    },
    get: (name) => opened?.values.get(name),
    names: () => [...(opened?.values.keys() ?? [])].sort(),
    values: () => [...(opened?.values.values() ?? [])],
  };
}
