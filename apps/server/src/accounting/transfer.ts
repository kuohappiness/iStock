// 帳務的匯出與匯入（docs/tasks/accounting.md 3.5、3.7）：istock-admin accounting-export、accounting-import。做的事在 packages/accounting 的 transfer.ts
// （背景執行緒裡跑），這裡檢查資料夾與檔、管「要重新確認帳戶」。log 只有個數與代碼：不印路徑（可能有使用者名稱）。
import { existsSync, mkdirSync, readdirSync, rmdirSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Unrelated } from '@istock/accounting';
import { AdminError } from '../admin/channel.ts';
import type { AdminCommand } from '../admin/channel.ts';
import type { Logger } from '../core/log.ts';
import type { Platform } from '../platform/index.ts';
import { inside, realish } from '../storage/data-dir.ts';
import { checkUserDir, cloudSynced, removeFile } from '../storage/user-dir.ts';
import { DATABASE_NAME, typeOf } from './accounts.ts';
import type { AccountVault } from './accounts.ts';
import { AccountingDbError } from './db.ts';
import type { AccountingDb } from './db.ts';
import type { AccountType } from './shape.ts';

/** accounting-export 的結果。folder 是新建的那一層的名稱，不含使用者的路徑。 */
export interface ExportStatus { folder: string; files: number }
/** accounting-import 的結果。ask：要使用者先說是不是同一個帳戶（什麼都還沒動）。 */
export type ImportStatus = { ask: (Unrelated & { type: AccountType })[] } | { fetches: number; rows: number; confirm: string[] };

/** 匯入做不成的原因。只有這幾種確定什麼都沒加；別的（寫到一半出錯、執行緒死掉）不知道，留著要重新確認。 */
const IMPORT_ERRORS: Readonly<Record<string, string>> = {
  damaged: '這個檔的內容不完整，沒有匯入', conflict: '這個檔和現在的資料衝突，沒有匯入', tooNew: '這個檔是比較新的版本匯出的：先更新伺服器', foreign: '這不是 iStock 匯出的帳務資料庫',
  different: '同一個代稱、同樣的日子，兩邊的已實現沒有一筆一樣：看起來是不同的帳戶，沒有匯入',
  unreadable: '讀不懂這個檔（不是帳務資料庫，或檔壞了），或磁碟滿了。沒有匯入',
  unsaved: '寫到一半出錯（多半是磁碟滿了），整份退回去了，沒有匯入',
};

export interface TransferOptions {
  dataDir: string;
  /** 帳務的資料夾與資料庫的檔。 */
  dir: string; dbFile: string;
  platform: Pick<Platform, 'pathKey'>;
  vault(): AccountVault;
  log: Pick<Logger, 'info' | 'warn'>;
  nowMs(): number;
  /** 和收集、探針排隊，打開資料庫做一件事。 */
  withDb<T>(what: string, fn: (db: AccountingDb) => Promise<T>): Promise<T>;
  /** 匯入之後：重讀進度，回要重新確認的代稱。 */
  imported(db: AccountingDb): Promise<string[]>;
}

const codeOf = (error: unknown): string => (error instanceof AccountingDbError ? error.code : 'error');

export function createTransfer(options: TransferOptions): Record<'accounting-export' | 'accounting-import', AdminCommand> {
  const { dataDir, dir, dbFile, platform, vault, log, nowMs } = options;
  /** 沒做成的，原因換成看得懂的話。 */
  const run = async <T>(what: string, fn: (db: AccountingDb) => Promise<T>, unsure = ''): Promise<T> => {
    try { return await options.withDb(what, fn); } catch (error) {
      if (error instanceof AdminError) throw error;
      const code = codeOf(error);
      log.warn('accounting.transfer-failed', { code });
      throw new AdminError(Object.hasOwn(IMPORT_ERRORS, code) ? IMPORT_ERRORS[code]! : `${what}沒有成功（${code}）${unsure}`);
    }
  };
  /** 拿掉匯出到一半的那一層：只有我們剛建的、裡面只有我們寫的檔。回有沒有拿掉。 */
  const dropFolder = (folder: string): boolean => {
    try { for (const name of readdirSync(folder)) removeFile(join(folder, name)); rmdirSync(folder); return true; } catch { log.warn('accounting.export-left'); return false; }
  };
  const exportTo = async (to: unknown, csv: boolean): Promise<ExportStatus> => {
    if (typeof to !== 'string' || !to) throw new AdminError('要給資料夾的完整路徑');
    const checked = checkUserDir(to, '真的帳務');
    if (!checked.ok) throw new AdminError(checked.reason);
    if (inside(platform, checked.dir, realish(dataDir))) throw new AdminError('這是伺服器自己的資料夾：換一個，不然刪掉帳務時會漏掉這一份');
    if (cloudSynced(checked.dir)) throw new AdminError('這個資料夾看起來會同步到雲端硬碟：帳務會跟著上傳，換一個不會同步的資料夾');
    if (!existsSync(dbFile)) throw new AdminError('還沒有帳務資料可以匯出');
    return run('匯出', async (db) => {
      const folder = `istock-accounting-${new Date(nowMs() + 8 * 3_600_000).toISOString().replace(/[-:]|\.\d+Z/g, '').replace('T', '-')}`;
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
  const importFrom = async (from: unknown, sure: unknown): Promise<ImportStatus> => {
    if (typeof from !== 'string' || !isAbsolute(from)) throw new AdminError('要給檔的完整路徑');
    let file: string;
    try { file = realish(from); if (!statSync(file).isFile()) throw new Error('not a file'); } catch { throw new AdminError('找不到這個檔，或服務的帳號讀不到'); }
    if (inside(platform, file, realish(dir))) throw new AdminError('這是伺服器自己的帳務資料夾裡的檔');
    const yes = Array.isArray(sure) ? sure.filter((a): a is string => typeof a === 'string') : [];
    return run('匯入', async (db) => {
      // 先記成「全部要重新確認」再動：途中斷電，也不會沒確認就收集。確定什麼都沒加的才改回來。
      const before = vault().get(DATABASE_NAME);
      if (before !== undefined) await vault().set(DATABASE_NAME, '-');
      const undo = async () => { if (before !== undefined) await vault().set(DATABASE_NAME, before); };
      let got;
      try { got = await db.call('import', { path: file, sure: yes }); } catch (error) {
        if (Object.hasOwn(IMPORT_ERRORS, codeOf(error))) await undo();
        throw error;
      }
      if ('ask' in got) { await undo(); return { ask: got.ask.map((u) => ({ ...u, type: typeOf(u.account) })) }; }
      const { fetches, rows } = got.done;
      if (!fetches) await undo();
      const confirm = await options.imported(db);
      log.info('accounting.imported', { fetches, rows });
      return { fetches, rows, confirm };
    }, '，不知道有沒有存進去。在確認以前可能不會收集：跑 accounting-status 看');
  };

  return {
    'accounting-export': (args) => exportTo(args.dir, args.csv === true),
    'accounting-import': (args) => importFrom(args.path, args.sure),
  };
}
