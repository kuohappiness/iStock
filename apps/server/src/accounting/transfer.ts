// 帳務的匯出與匯入（docs/tasks/accounting.md 3.5、3.7）：istock-admin accounting-export、accounting-import。做的事在 packages/accounting 的 transfer.ts
// （背景執行緒裡跑），這裡檢查資料夾與檔、管「要重新確認帳戶」。log 只有個數與代碼：不印路徑（可能有使用者名稱）。
// 兩台之間傳的（〈加密段〉）：檔用電腦的備份鑰匙加密，鑰匙每次由要的人帶來，用完就丟、不存。電腦上的伺服器讀不到使用者的資料夾、
// 使用者也讀不到伺服器的，所以檔經過管理通道一段一段傳；放在硬碟上的一直是加密的。
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Bytes, OpenedAccounting, Unrelated } from '@istock/accounting';
import { AdminError } from '../admin/channel.ts';
import type { AdminCommand } from '../admin/channel.ts';
import type { Logger } from '../core/log.ts';
import type { Platform } from '../platform/index.ts';
import { inside, realish } from '../storage/data-dir.ts';
import { checkUserDir, cloudSynced, removeFile } from '../storage/user-dir.ts';
import { DATABASE_NAME, typeOf } from './accounts.ts';
import type { AccountVault } from './accounts.ts';
import { DB_ERRORS } from './collect-report.ts';
import { AccountingDbError } from './db.ts';
import type { AccountingDb, Checked } from './db.ts';
import { BACKED_UP_FILE, SEALED_MAX, TRANSFER_FOLDER } from './files.ts';
import type { AccountType } from './shape.ts';

/** accounting-export 的結果。folder 是新建的那一層的名稱，不含使用者的路徑。 */
export interface ExportStatus { folder: string; files: number }
/** accounting-import 的結果。ask：要使用者先說是不是同一個帳戶（什麼都還沒動）。 */
export type ImportStatus = { /** 主機直接做的：打開時發現帳務檔不見或壞了，改用了前一晚的。 */ restored?: OpenedAccounting['recovered'] } & ({ ask: (Unrelated & { type: AccountType })[] } | { fetches: number; rows: number; symbols: number; /** 加了幾筆使用者自己寫的。 */ marks: number; confirm: string[]; /** 別台傳來的：和來源比過的結果。 */ checked?: Checked });

/** 匯入做不成的原因。只有這幾種確定什麼都沒加；別的（寫到一半出錯、執行緒死掉）不知道，留著要重新確認。 */
const IMPORT_ERRORS: Readonly<Record<string, string>> = {
  damaged: '這個檔的內容不完整，沒有匯入', conflict: '這個檔和現在的資料衝突，沒有匯入', tooNew: '這個檔是比較新的版本匯出的：先更新伺服器', foreign: '這不是 iStock 匯出的帳務資料庫',
  different: '同一個代稱、同樣的日子，兩邊的已實現沒有一筆一樣：看起來是不同的帳戶，沒有匯入',
  unreadable: '讀不懂這個檔（不是帳務資料庫，或檔壞了），或磁碟滿了。沒有匯入',
  unsaved: '寫到一半出錯（多半是磁碟滿了），整份退回去了，沒有匯入',
};
/** 加密的備份檔不能用的原因（SealError 的代碼）；背景執行緒回的前面多了 file_，和「這台自己的帳務檔」分開。 */
export const FILE_ERRORS: Readonly<Record<string, string>> = {
  needKey: '這個檔是加密的：在有備份鑰匙的那台電腦上用 istock-admin 做', wrongKey: '這個檔不是用這把備份鑰匙加密的（電腦重裝過的話，先用 accounting-backup-key --restore 把復原碼放回去）', damaged: '這個檔壞了或沒有傳完', // leak-ok: 錯誤的說明，不是金鑰
  plain: '這個檔沒有加密，不收', tooNew: '這個檔是比較新的版本做的：先更新', tooBig: `這個檔超過 ${SEALED_MAX / 1024 / 1024} MB，不收`,
};
/** 匯出、備份的名稱：帶台北時間。 */
export const exportFolder = (now: number): string => `istock-accounting-${new Date(now + 8 * 3_600_000).toISOString().replace(/[-:]|\.\d+Z/g, '').replace('T', '-')}`;
/** 帶來的備份鑰匙：base64 的 32 個位元組。 */
export function keyFrom(text: unknown): Bytes {
  const key = typeof text === 'string' ? Buffer.from(text, 'base64') : Buffer.alloc(0);
  if (key.length !== 32 || key.toString('base64') !== text) throw new AdminError('備份的鑰匙不對', 'key');
  return key;
}
/** 記下剛把一份備份交出去。寫不進去不影響備份，狀態會說很久沒備份。回有沒有記下來。 */
export function markBackedUp(dir: string, now: number): boolean {
  try { writeFileSync(join(dir, BACKED_UP_FILE), String(now)); return true; } catch { return false; }
}
/** 傳檔時一段幾個位元組：轉成 base64 後要放得進管理通道的一行。 */
export const PART_BYTES = 45_000;
/** 傳到一半沒人再要的，過多久刪掉。 */
const PART_MS = 10 * 60_000;

export interface TransferOptions {
  dataDir: string;
  /** Linux 部署：那裡沒有使用者的資料夾，不匯出。 */
  sealedOnly: boolean;
  /** 這台自己換下來、收起來而且讀得到的那幾份的檔名。 */
  asides(): string[];
  /** 帳務的資料夾與資料庫的檔。 */
  dir: string; dbFile: string;
  platform: Pick<Platform, 'pathKey'>;
  vault(): AccountVault;
  log: Pick<Logger, 'info' | 'warn'>;
  nowMs(): number;
  /** 和收集、探針排隊，打開資料庫做一件事。 */
  withDb<T>(what: string, fn: (db: AccountingDb) => Promise<T>): Promise<T>;
  /** 好幾次 withDb 當成一件事：中間不讓別的插進來。 */
  reserve<T>(fn: () => Promise<T>): Promise<T>;
  /** 匯入之後：重讀進度，回要重新確認的代稱。 */
  imported(db: AccountingDb): Promise<string[]>;
}

const codeOf = (error: unknown): string => (error instanceof AccountingDbError ? error.code : 'error');

export function createTransfer(options: TransferOptions): Record<'accounting-export' | 'accounting-import' | 'accounting-out' | 'accounting-out-part' | 'accounting-out-done' | 'accounting-in-part', AdminCommand> {
  const { dataDir, dir, dbFile, platform, vault, log, nowMs } = options;
  /** 沒做成的，原因換成看得懂的話。 */
  const run = async <T>(what: string, fn: (db: AccountingDb) => Promise<T>, unsure = ''): Promise<T> => {
    let opened = false;
    try { return await options.withDb(what, (db) => { opened = true; return fn(db); }); } catch (error) {
      if (error instanceof AdminError) throw error;
      const code = codeOf(error);
      log.warn('accounting.transfer-failed', { code });
      if (!opened) throw new AdminError(`${what}沒有做：${Object.hasOwn(DB_ERRORS, code) ? DB_ERRORS[code] : `帳務資料庫打不開（${code}）`}`, 'database');
      const file = code.startsWith('file_') ? code.slice(5) : '';
      if (Object.hasOwn(FILE_ERRORS, file)) throw new AdminError(`${FILE_ERRORS[file]}，沒有匯入`, file);
      throw new AdminError(Object.hasOwn(IMPORT_ERRORS, code) ? IMPORT_ERRORS[code]! : `${what}沒有成功（${code}）${unsure}`, code);
    }
  };
  /** 拿掉匯出到一半的那一層：只有我們剛建的、裡面只有我們寫的檔。回有沒有拿掉。 */
  const dropFolder = (folder: string): boolean => {
    try { for (const name of readdirSync(folder)) removeFile(join(folder, name)); rmdirSync(folder); return true; } catch { log.warn('accounting.export-left'); return false; }
  };
  const exportTo = async (to: unknown, csv: boolean): Promise<ExportStatus> => {
    if (options.sealedOnly) throw new AdminError('主機上不匯出：在電腦上從最近一份備份匯出');
    if (typeof to !== 'string' || !to) throw new AdminError('要給資料夾的完整路徑');
    const checked = checkUserDir(to, '真的帳務');
    if (!checked.ok) throw new AdminError(checked.reason);
    if (inside(platform, checked.dir, realish(dataDir))) throw new AdminError('這是伺服器自己的資料夾：換一個，不然刪掉帳務時會漏掉這一份');
    if (cloudSynced(checked.dir)) throw new AdminError('這個資料夾看起來會同步到雲端硬碟：帳務會跟著上傳，換一個不會同步的資料夾');
    if (!existsSync(dbFile)) throw new AdminError('還沒有帳務資料可以匯出');
    return run('匯出', async (db) => {
      const folder = exportFolder(nowMs());
      const path = join(checked.dir, folder);
      try { mkdirSync(path); } catch { throw new AdminError('建不了匯出的資料夾：等一秒再試，或看服務的帳號寫不寫得進去'); }
      try {
        const files = await db.call('export', { dir: path, csv });
        log.info('accounting.exported', { files: files.length });
        return { folder, files: files.length };
      } catch (error) {
        if (!dropFolder(path)) throw new AdminError(`匯出沒有成功（${codeOf(error)}），剛建的那一層 ${folder} 也刪不掉：裡面可能有真的帳務，請自己刪掉`);
        throw error;
      }
    });
  };
  /** 換下來的（.replaced）、壞掉收起來又讀得到的（.damaged）一份一份合併回來；本來就是這台的，對照不用重新確認。 */
  const importAsides = async (sure: unknown): Promise<ImportStatus> => {
    const files = options.asides();
    if (!files.length) throw new AdminError('沒有換下來的帳務檔（讀不了的不算，看 accounting-status）');
    return options.reserve(async () => {
      const sum = { fetches: 0, rows: 0, symbols: 0, marks: 0, confirm: [] as string[] };
      for (const file of files) {
        const got = await merge(join(dir, file), sure, true);
        if ('ask' in got) return got;
        sum.fetches += got.fetches;
        sum.rows += got.rows;
        sum.symbols += got.symbols;
        sum.marks += got.marks;
        sum.confirm = got.confirm;
      }
      return sum;
    });
  };
  const importFrom = async (from: unknown, sure: unknown, key?: Bytes): Promise<ImportStatus> => {
    if (typeof from !== 'string' || !isAbsolute(from)) throw new AdminError('要給檔的完整路徑');
    let file: string;
    try { file = realish(from); if (!statSync(file).isFile()) throw new Error('not a file'); } catch { throw new AdminError('找不到這個檔，或服務的帳號讀不到'); }
    if (inside(platform, file, realish(dir))) throw new AdminError('這是伺服器自己的帳務資料夾裡的檔');
    return merge(file, sure, false, key);
  };
  const merge = async (file: string, sure: unknown, own: boolean, key?: Bytes): Promise<ImportStatus> => {
    const yes = Array.isArray(sure) ? sure.filter((a): a is string => typeof a === 'string') : [];
    return run('匯入', async (db) => {
      // 先記成「全部要重新確認」再動：途中斷電，也不會沒確認就收集。確定什麼都沒加的才改回來。
      const before = vault().get(DATABASE_NAME);
      if (before !== undefined) await vault().set(DATABASE_NAME, '-');
      const undo = async () => { if (before !== undefined) await vault().set(DATABASE_NAME, before); };
      let got;
      try { got = await db.call('import', { path: file, sure: yes, own, key }); } catch (error) {
        if (Object.hasOwn(IMPORT_ERRORS, codeOf(error)) || codeOf(error).startsWith('file_')) await undo();
        throw error;
      }
      if ('ask' in got) { await undo(); return { ask: got.ask.map((u) => ({ ...u, type: typeOf(u.account) })) }; }
      const { fetches, rows, symbols, marks } = got.done;
      // 只多了使用者自己寫的，帳戶沒有變：不用重新確認。
      if (!fetches || own) await undo();
      const confirm = await options.imported(db);
      log.info('accounting.imported', { fetches, rows, symbols, marks });
      return { fetches, rows, symbols, marks, confirm, ...(key ? { checked: await db.call('check', { path: file, key }) } : {}) };
    }, '，不知道有沒有存進去。在確認以前可能不會收集：跑 accounting-status 看');
  };

  // ---- 兩台之間：檔經過管理通道一段一段傳 ----
  /** 伺服器的資料夾本來就只有伺服器的帳號進得去。 */
  const passing = join(dataDir, TRANSFER_FOLDER);
  const outFile = join(passing, 'out');
  const inFile = join(passing, 'in');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const drop = () => { clearTimeout(timer); try { rmSync(passing, { recursive: true, force: true }); } catch { log.warn('accounting.sealed-left'); } };
  const later = () => { clearTimeout(timer); timer = setTimeout(drop, PART_MS); timer.unref?.(); };
  // 上次傳到一半就停掉的。
  drop();
  const sizeOf = (file: string) => (existsSync(file) ? statSync(file).size : 0);
  const interrupted = () => new AdminError('傳到一半斷了：從頭再來', 'interrupted');

  return {
    /** 做一份給別台，回多大；接著用 accounting-out-part 一段一段拿，拿完就刪。 */
    'accounting-out': async (args) => {
      const key = keyFrom(args.key);
      if (!existsSync(dbFile)) throw new AdminError('還沒有帳務資料可以備份', 'no-data');
      drop();
      mkdirSync(passing);
      await run('備份', (db) => db.call('seal', { path: outFile, key }));
      later();
      return { bytes: sizeOf(outFile) };
    },
    'accounting-out-part': (args) => {
      if (typeof args.at !== 'number' || !(args.at >= 0 && args.at < sizeOf(outFile))) throw interrupted();
      const part = Buffer.alloc(PART_BYTES);
      const fd = openSync(outFile, 'r');
      try { return { data: part.subarray(0, readSync(fd, part, 0, PART_BYTES, args.at)).toString('base64') }; } finally { closeSync(fd); later(); }
    },
    'accounting-out-done': () => { drop(); markBackedUp(dir, nowMs()); return {}; },
    /** 收一份：照順序一段一段接上去，從 0 開始是重來。收完用 accounting-import 的 uploaded。 */
    'accounting-in-part': (args) => {
      if (args.at === 0) { drop(); mkdirSync(passing); }
      const part = Buffer.from(typeof args.data === 'string' ? args.data : '', 'base64');
      const size = sizeOf(inFile);
      if (args.at !== size) throw interrupted();
      if (size + part.length > SEALED_MAX) { drop(); throw new AdminError(FILE_ERRORS.tooBig!, 'tooBig'); }
      appendFileSync(inFile, part);
      later();
      return {};
    },
    'accounting-export': (args) => exportTo(args.dir, args.csv === true),
    'accounting-import': async (args) => {
      if (args.replaced === true) return importAsides(args.sure);
      if (args.uploaded !== true) return importFrom(args.path, args.sure, args.key === undefined ? undefined : keyFrom(args.key));
      if (!existsSync(inFile)) throw interrupted();
      const got = await merge(inFile, args.sure, false, keyFrom(args.key));
      // 還要問使用者的話，說好了會再叫一次。
      if ('ask' in got) later(); else drop();
      return got;
    },
  };
}
