// 加密的帳務檔（docs/tasks/accounting.md〈加密段〉）：整份 SQLite 用 AES-256-GCM 加密成一個檔。這裡只管檔，不管裡面的資料庫；鑰匙由呼叫的人給。
// - 檔依序是：固定的開頭、加密格式的版本、裡面資料庫的格式版本、鑰匙的代號、隨機的 12 個位元組、密文、驗證碼。密文以前的都算進驗證。
// - 存一次：寫暫存檔、fsync、從硬碟讀回來解開和手上的比、換名、fsync 資料夾。中途斷電，不是上一份就是新的一份。
// - 整份加密時壞一小塊就整份打不開，所以每次打開之後第一次換名的前一刻，把原本那一份留成 .last-good。
// - 錯誤只有代碼與說明，不帶路徑與內容。
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fstatSync, fsyncSync, linkSync, openSync, readSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

const MAGIC = Buffer.from('iStock-acct-seal', 'latin1');
const SEAL_VERSION = 1;
const AT = { version: 16, format: 20, keyId: 24, nonce: 32, text: 44 } as const;
const TAG = 16;
const KEY_BYTES = 32;
/** 一次讀寫、加密多少：不用另外放一整份密文在記憶體。 */
const CHUNK = 1024 * 1024;
const SQLITE = Buffer.from('SQLite format 3\0', 'latin1');

const MESSAGES = {
  needKey: '帳務檔是加密的，要鑰匙才打得開',
  plain: '帳務檔沒有加密，給了鑰匙的地方不收：要從原本那一台搬進來',
  wrongKey: '帳務檔是用別把鑰匙加密的',
  damaged: '帳務檔壞了：解不開或不完整',
  tooNew: '帳務檔的加密格式比程式新：請更新程式',
  tooBig: '帳務檔太大，不讀',
  changed: '帳務檔在打開之後被換過，不存',
  broken: '前面有一次沒存成功，不再存：要重新打開',
} as const;
export type SealCode = keyof typeof MESSAGES;
export class SealError extends Error {
  readonly code: SealCode;
  constructor(code: SealCode) { super(MESSAGES[code]); this.name = 'SealError'; this.code = code; }
}

/** 鑰匙是 32 個位元組。 */
export type Bytes = Uint8Array;
/** 裡面的 SQLite：原本的內容，與它的格式版本。 */
export interface Unsealed { image: Buffer; format: number }
/** 存到哪一步；測試拿來在那裡硬殺或丟出錯誤。 */
export type SaveStep = 'writing' | 'written' | 'checked' | 'linked' | 'kept' | 'renamed';

const codeOf = (error: unknown) => (error as { code?: unknown }).code;
function removeFile(path: string): void {
  try { unlinkSync(path); } catch (error) { if (codeOf(error) !== 'ENOENT') throw error; }
}
/** Windows 上剛寫好的檔常被防毒或索引占住一下，換名就被拒絕：等一下再試，總共不到一秒；還是不行才丟。 */
export function moveFile(from: string, to: string): void {
  for (let wait = 20; ; wait *= 2) {
    try { renameSync(from, to); return; } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(String(codeOf(error))) || wait > 320) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}
function checkKey(key: Bytes): void {
  if (key.length !== KEY_BYTES) throw new TypeError('帳務檔的鑰匙要 32 個位元組');
}
/** 鑰匙的代號：分得出「不是這把」和「檔壞了」，看不出鑰匙。 */
const idOf = (key: Bytes) => createHash('sha256').update('istock-accounting key id\0').update(key).digest().subarray(0, 8);

/** 讀滿 buffer，讀不滿回 false。 */
function readFull(fd: number, buffer: Buffer): boolean {
  for (let done = 0; done < buffer.length;) {
    const n = readSync(fd, buffer, done, buffer.length - done, null);
    if (n === 0) return false;
    done += n;
  }
  return true;
}
function writeFull(fd: number, data: Uint8Array): void {
  for (let done = 0; done < data.length;) done += writeSync(fd, data, done, data.length - done);
}
/** Windows 的資料夾不能 fsync（EPERM），由檔案系統自己顧；別的錯照丟。 */
function flushFolder(path: string): void {
  const fd = openSync(dirname(path), 'r');
  try { fsyncSync(fd); } catch (error) { if (codeOf(error) !== 'EPERM') throw error; } finally { closeSync(fd); }
}
function readHead(path: string): Buffer | undefined {
  let fd;
  try { fd = openSync(path, 'r'); } catch (error) { if (codeOf(error) === 'ENOENT') return undefined; throw error; }
  try { const head = Buffer.alloc(AT.text); return head.subarray(0, readSync(fd, head, 0, AT.text, 0)); } catch (error) {
    // 硬碟剛好壞在開頭：當成認不出來的檔，照檔壞了的方式做。
    if (codeOf(error) === 'EIO') return Buffer.alloc(0);
    throw error;
  } finally { closeSync(fd); }
}
const isSealedHead = (head: Buffer) => head.subarray(0, MAGIC.length).equals(MAGIC);

/** 看開頭是不是加密的帳務檔。檔不在是 false。 */
export function isSealed(path: string): boolean {
  const head = readHead(path);
  return head !== undefined && isSealedHead(head);
}
/** 看開頭是不是一般的 SQLite。檔不在、空的都是 false。 */
export const isPlain = (path: string): boolean => readHead(path)?.subarray(0, SQLITE.length).equals(SQLITE) ?? false;
/** 不用鑰匙，從檔頭讀裡面資料庫的格式版本（沒有驗證過，只能拿來比一不一樣）。不是加密的帳務檔是 undefined。 */
export function sealedFormat(path: string): number | undefined {
  const head = readHead(path);
  return head?.length === AT.text && isSealedHead(head) ? head.readUInt32BE(AT.format) : undefined;
}

/**
 * 一塊一塊解開，交給 each；全部驗證過才回傳檔頭。之前交出去的都還不能信：丟出錯誤的話要整個丟掉。
 * 讀不到（硬碟壞了）也算檔壞了；沒有權限這類照原本的錯誤丟。
 */
function decrypt(path: string, key: Bytes, start: (size: number) => (chunk: Buffer) => void, maxBytes = Infinity): Buffer {
  checkKey(key);
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    if (size > maxBytes) throw new SealError('tooBig');
    const head = Buffer.alloc(AT.text);
    const whole = readFull(fd, head);
    if (head.subarray(0, SQLITE.length).equals(SQLITE)) throw new SealError('plain');
    if (!whole || size < AT.text + TAG || !isSealedHead(head)) throw new SealError('damaged');
    if (head.readUInt32BE(AT.version) > SEAL_VERSION) throw new SealError('tooNew');
    if (!head.subarray(AT.keyId, AT.nonce).equals(idOf(key))) throw new SealError('wrongKey');
    const cipher = createDecipheriv('aes-256-gcm', key, head.subarray(AT.nonce), { authTagLength: TAG });
    cipher.setAAD(head);
    const length = size - AT.text - TAG;
    const each = start(length);
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK, length));
    for (let left = length; left > 0;) {
      const part = buffer.subarray(0, Math.min(left, CHUNK));
      if (!readFull(fd, part)) throw new SealError('damaged');
      each(cipher.update(part));
      left -= part.length;
    }
    const tag = Buffer.alloc(TAG);
    if (!readFull(fd, tag)) throw new SealError('damaged');
    cipher.setAuthTag(tag);
    try { cipher.final(); } catch { throw new SealError('damaged'); }
    return head;
  } catch (error) {
    if (codeOf(error) === 'EIO') throw new SealError('damaged');
    throw error;
  } finally { closeSync(fd); }
}

/** 開一個新的加密檔，回怎麼加內容、怎麼收尾。 */
function encryptTo(fd: number, key: Bytes, format: number): { add(chunk: Uint8Array): void; finish(): Buffer } {
  checkKey(key);
  const head = Buffer.alloc(AT.text);
  MAGIC.copy(head);
  head.writeUInt32BE(SEAL_VERSION, AT.version);
  head.writeUInt32BE(format, AT.format);
  idOf(key).copy(head, AT.keyId);
  randomBytes(AT.text - AT.nonce).copy(head, AT.nonce);
  const cipher = createCipheriv('aes-256-gcm', key, head.subarray(AT.nonce), { authTagLength: TAG });
  cipher.setAAD(head);
  writeFull(fd, head);
  return {
    add(chunk) { writeFull(fd, cipher.update(chunk)); },
    finish() { cipher.final(); writeFull(fd, cipher.getAuthTag()); fsyncSync(fd); return head; },
  };
}

/** 解開整份到記憶體。maxBytes：超過就不讀。 */
export function readSealed(path: string, key: Bytes, maxBytes?: number): Unsealed {
  let image = Buffer.alloc(0);
  const head = decrypt(path, key, (size) => {
    image = Buffer.allocUnsafeSlow(size);
    let at = 0;
    return (chunk) => { at += chunk.copy(image, at); };
  }, maxBytes);
  return { image, format: head.readUInt32BE(AT.format) };
}

/** 寫一份、從硬碟讀回來比過，回檔頭。path 不能已經有；做不完就拿掉。 */
function writeNew(path: string, key: Bytes, { image, format }: Unsealed, step: (step: SaveStep) => void = () => {}): Buffer {
  const fd = openSync(path, 'wx', 0o600);
  try {
    let head;
    try {
      const out = encryptTo(fd, key, format);
      const half = Math.floor(image.length / 2);
      for (let at = 0; at < image.length; at += CHUNK) {
        if (at <= half && half < at + CHUNK) step('writing');
        out.add(image.subarray(at, at + CHUNK));
      }
      head = out.finish();
    } finally { closeSync(fd); }
    step('written');
    let at = 0;
    const same = decrypt(path, key, () => (chunk) => { if (!chunk.equals(image.subarray(at, at + chunk.length))) throw new SealError('damaged'); at += chunk.length; });
    // 檔頭（裡面有這次隨機的位元組）一樣、驗證碼也對，長度就一樣，不用另外比。
    if (!same.equals(head)) throw new SealError('damaged');
    step('checked');
    return head;
  } catch (error) { removeFile(path); throw error; }
}

/** 另外做一份加密的檔（傳到另一台用的）。已經有的檔不蓋掉。 */
export function writeSealed(path: string, key: Bytes, content: Unsealed): void {
  writeNew(path, key, content);
  flushFolder(path);
}

/** 換一把鑰匙另外做一份，不打開裡面的資料庫，也不用整份放進記憶體。已經有的檔不蓋掉；做不完就拿掉。 */
export function reseal(from: string, key: Bytes, to: string, newKey: Bytes): void {
  const format = sealedFormat(from);
  if (format === undefined) throw new SealError(existsSync(from) && !isSealed(from) ? 'plain' : 'damaged');
  const fd = openSync(to, 'wx', 0o600);
  try {
    try {
      const out = encryptTo(fd, newKey, format);
      const head = decrypt(from, key, () => (chunk) => out.add(chunk));
      // 讀格式之後，檔剛好被換成新的一份。
      if (head.readUInt32BE(AT.format) !== format) throw new SealError('changed');
      out.finish();
    } finally { closeSync(fd); }
  } catch (error) { removeFile(to); throw error; }
  flushFolder(to);
}

export const lastGoodOf = (path: string) => `${path}.last-good`;
/** 壞的收在哪裡：已經有就用下一個名稱。硬碟一時讀不到也算壞了，收起來的可能其實是好的，不蓋掉。 */
export function damagedOf(path: string): string {
  let name = `${path}.damaged`;
  for (let n = 2; existsSync(name); n++) name = `${path}.damaged.${n}`;
  return name;
}

export interface SealedFile {
  /** 打開時的內容；全新的沒有。 */
  content: Unsealed | undefined;
  /** 內容是從哪個檔讀的。 */
  source: string;
  /** 原本的檔不見（missing）或壞了（damaged），改用前一晚的。 */
  recovered: 'missing' | 'damaged' | undefined;
  /** lastGood：現在硬碟上那一份也留成前一晚的（剛匯入完：原本留的是匯入以前的，可能是空的）。 */
  save(content: Unsealed, lastGood?: boolean): void;
}

/**
 * 打開加密的檔。都沒有是全新的；檔不見或壞了改用 .last-good，壞的改名留著（readOnly 時不動）。
 * .last-good 也不能用（壞了、鑰匙不對、格式比 supported 新）就丟出錯誤，什麼都不動。
 */
export function openSealed(path: string, key: Bytes, options: { supported: number; readOnly?: boolean | undefined; onStep?: ((step: SaveStep) => void) | undefined }): SealedFile {
  checkKey(key);
  const step = options.onStep ?? (() => {});
  const lastGood = lastGoodOf(path);
  let content: Unsealed | undefined;
  let source = path;
  let recovered: SealedFile['recovered'];
  let failed: SealError | undefined;
  /** 硬碟上應該有的檔頭；還沒有檔是 undefined。 */
  let onDisk = readHead(path);
  if (onDisk) {
    try { content = readSealed(path, key); } catch (error) {
      if (!(error instanceof SealError) || !['damaged', 'wrongKey'].includes(error.code)) throw error;
      failed = error;
    }
  }
  if (!content && existsSync(lastGood)) {
    let kept: Unsealed;
    // 兩份都不行：原本的為什麼不行比較重要。
    try { kept = readSealed(lastGood, key); } catch (error) { throw failed ?? error; }
    if (kept.format > options.supported) throw failed ?? new SealError('tooNew');
    [content, source, recovered] = [kept, lastGood, onDisk ? 'damaged' : 'missing'];
    if (onDisk && !options.readOnly) { moveFile(path, damagedOf(path)); flushFolder(path); onDisk = undefined; }
  }
  if (failed && !content) throw failed;

  let keptLast = false;
  let broken = false;
  const temporary = `${path}.tmp`;
  const save = (next: Unsealed, again = false): void => {
    if (again) keptLast = false;
    if (options.readOnly) throw new TypeError('唯讀的不能存');
    if (broken) throw new SealError('broken');
    // 沒存成功的，記憶體和硬碟就不一樣了：之後都不存，重新打開才會從硬碟上那一份接起。
    broken = true;
    const now = readHead(path);
    if (now ? !onDisk?.equals(now) : onDisk) throw new SealError('changed');
    removeFile(temporary);
    const head = writeNew(temporary, key, next, step);
    try {
      if (onDisk && !keptLast) {
        const link = `${lastGood}.tmp`;
        removeFile(link);
        linkSync(path, link);
        step('linked');
        moveFile(link, lastGood);
        removeFile(link); // 兩個名稱本來就是同一份時（上次剛好死在這裡），rename 什麼都不做、名稱還在
        keptLast = true;
        step('kept');
      }
      moveFile(temporary, path);
    } catch (error) { removeFile(temporary); throw error; }
    onDisk = head;
    step('renamed');
    flushFolder(path);
    broken = false;
  };
  return { content, source, recovered, save };
}
