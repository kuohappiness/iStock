// istock-admin 裡處理加密的帳務備份的指令（docs/tasks/accounting.md〈加密段〉的〈在兩台之間傳〉）：
//   accounting-backup-key（電腦）、accounting-backup、accounting-backup-done（主機）、accounting-check、accounting-import <加密的檔>、accounting-export --from（電腦）。
// - 主機（給了 --vault-key-dir）：管家開這個程序，自己讀保管處、直接讀寫帳務檔，伺服器開著、停著都一樣；匯入要伺服器停著（拿資料夾的鎖）。
//   電腦的備份鑰匙從標準輸入進來（--key-stdin，一行 base64），用完就丟。
// - 電腦：鑰匙在使用者自己帳號的保管處；伺服器用另一個帳號跑，兩邊讀不到對方的檔，所以經過管理通道一段一段傳，伺服器要開著。
// - accounting-check、accounting-export --from 只要有檔和鑰匙，不用伺服器、不用主機。
// 印出來的只有個數、代稱、日子與原因，不印路徑、代號、金額與鑰匙（復原碼除外）。
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { AccountingFormatError, exportCsv, exportDatabase, isSealed, lacking, lastGoodOf, moveFile, openCopy, openUpgraded, reseal, SealError, summarize } from '@istock/accounting';
import type { Bytes, Summary } from '@istock/accounting';
import { unconfirmed } from '../accounting/accounts.ts';
import { DB_ERRORS, importedLines, summaryLines } from '../accounting/collect-report.ts';
import { AccountingDbError, openAccountingDb } from '../accounting/db.ts';
import { fileKey } from '../accounting/file-key.ts';
import { ACCOUNTING_FOLDER, DATABASE_FILE, SEALED_MAX } from '../accounting/files.ts';
import { createTransfer, exportFolder, FILE_ERRORS, keyFrom, markBackedUp, PART_BYTES } from '../accounting/transfer.ts';
import type { ImportStatus } from '../accounting/transfer.ts';
import type { Platform } from '../platform/index.ts';
import { inside, realish } from '../storage/data-dir.ts';
import { lockDir } from '../storage/lock.ts';
import { StorageError } from '../storage/protocol.ts';
import { checkUserDir, cloudSynced, removeFile } from '../storage/user-dir.ts';
import type { Vault } from '../vault/vault.ts';
import { keyOfCode, newBackupKey, readBackupKey, recoveryCode, saveBackupKey } from './backup-key.ts';
import { AdminError } from './channel.ts';
import type { AdminClient } from './client.ts';

const quiet = { info() {}, warn() {} };
/** 檔的錯誤換成說得出來的；作業系統與 SQLite 的只說代碼（文字裡有路徑）。 */
function explain(error: unknown): AdminError {
  if (error instanceof AdminError) return error;
  if (error instanceof SealError) return new AdminError(FILE_ERRORS[error.code] ?? error.message, error.code);
  // 面板看 tooNew 這個代碼說要先更新哪一台。
  if (error instanceof AccountingFormatError) return new AdminError(error.code === 'tooNew' ? FILE_ERRORS.tooNew! : '這不是 iStock 的帳務備份', error.code);
  if (error instanceof StorageError && error.code === 'LOCKED') return new AdminError('伺服器開著：先停下來', 'running');
  const { code, name } = error as { code?: unknown; name?: unknown };
  return new AdminError(`沒有做成（${String(code ?? name)}）`, 'failed');
}

/** 主機自己的檔或鑰匙不行：和「送來的檔、電腦的鑰匙」分開說，不然會去換掉沒問題的那一把。 */
function explainOwn(error: unknown): unknown {
  if (!(error instanceof AccountingDbError || error instanceof SealError)) return error;
  if (error.code === 'damaged') return new AdminError('主機上的帳務檔壞了，沒有備份：看 accounting-status', 'database');
  return Object.hasOwn(DB_ERRORS, error.code) ? new AdminError(`沒有備份。${DB_ERRORS[error.code]}`, 'database') : error;
}
/** 做到一半的叫這個名稱，做好才換成正式的：視窗被關掉也不會留下像備份的半份。 */
const partOf = (to: string) => `${to}.part`;

/** 打開一份備份、整份驗證過，算出個數與日子。before：上一份備份；回它有、這一份沒有的幾筆（lost），上一份打不開（換過鑰匙、壞了）就不回。 */
export function checkBackup(file: string, key: Bytes, before?: string): Summary & { lost?: number } {
  const copy = openCopy(file, { key, maxBytes: SEALED_MAX });
  try {
    const summary = summarize(copy);
    if (before === undefined) return summary;
    let old;
    try { old = openUpgraded(before, { key, maxBytes: SEALED_MAX }); } catch { return summary; }
    try { const less = lacking(copy, old); return { ...summary, lost: less.fetches.length + less.symbols + less.marks }; } finally { old.close(); }
  } finally { copy.close(); }
}

/** 主機這一邊：直接讀寫伺服器的資料夾。 */
export function hostFiles(dataDir: string, platform: Platform, now = Date.now) {
  const dir = join(dataDir, ACCOUNTING_FOLDER);
  const dbFile = join(dir, DATABASE_FILE);
  const openVault = async () => { const vault = platform.createVault(platform.vaultFile(dataDir), quiet); await vault.load(); return vault; };
  return {
    /** 硬碟上最後存好的那一份，換成 key 加密。不用打開資料庫，正在收集也做得了。 */
    async backup(to: string, key: Bytes): Promise<{ bytes: number }> {
      if (!existsSync(dbFile)) throw existsSync(lastGoodOf(dbFile)) ? new AdminError('主機上的帳務檔不見了，只剩前一晚的，沒有備份：伺服器打開它時會改用前一晚的，看 accounting-status', 'database') : new AdminError('還沒有帳務資料可以備份', 'no-data');
      if (!isSealed(dbFile)) throw new AdminError('主機上的帳務檔沒有加密或壞了，沒有備份：看 accounting-status', 'database');
      const vault = await openVault();
      const part = partOf(to);
      rmSync(part, { force: true });
      try { reseal(dbFile, (await fileKey(vault, dir, dbFile, true))!, part, key); } catch (error) { throw explainOwn(error); }
      moveFile(part, to);
      return { bytes: statSync(to).size };
    },
    /** 電腦收到、打開核對過了：這時才算備份過。 */
    backedUp(): void {
      if (!existsSync(dir)) throw new AdminError('還沒有帳務資料可以備份', 'no-data');
      if (!markBackedUp(dir, now())) throw new AdminError('記不下來（多半是磁碟滿了）', 'failed');
    },
    /** 合併一份進來。伺服器要停著。 */
    async import(file: string, key: Bytes, sure: readonly string[]): Promise<ImportStatus> {
      const lock = lockDir(dataDir);
      try {
        const vault = await openVault();
        let restored: ImportStatus['restored'];
        const transfer = createTransfer({
          dataDir, dir, dbFile, platform, vault: () => vault, log: quiet, nowMs: now, sealedOnly: true, asides: () => [],
          async withDb(_what, fn) {
            const db = await openAccountingDb(dbFile, platform.preparePrivateDir, await fileKey(vault, dir, dbFile, true));
            restored = db.recovered;
            try { return await fn(db); } finally { await db.close(); }
          },
          reserve: (fn) => fn(),
          // 要重新確認哪幾個帳戶：回真正還沒確認的，不看這次加了幾筆（上次做好了、回答沒送到，這次就是 0 筆）。
          async imported(db) { const { accounts, first } = await db.call('progress', undefined); return unconfirmed(vault, accounts, first); },
        });
        const got = await transfer['accounting-import']({ path: file, sure, key: Buffer.from(key).toString('base64') }) as ImportStatus;
        return restored ? { ...got, restored } : got;
      } finally { lock.release(); }
    },
  };
}

/** 電腦這一邊：經過管理通道。 */
export function pcFiles(client: Pick<AdminClient, 'call'>) {
  return {
    async backup(to: string, key: Bytes): Promise<{ bytes: number }> {
      const { bytes } = await client.call('accounting-out', { key: Buffer.from(key).toString('base64') }) as { bytes: number };
      const file = partOf(to);
      rmSync(file, { force: true });
      const fd = openSync(file, 'wx');
      try {
        try {
          for (let at = 0; at < bytes;) {
            const { data } = await client.call('accounting-out-part', { at }) as { data: string };
            const part = Buffer.from(data, 'base64');
            if (!part.length) throw new AdminError('傳到一半斷了：從頭再來', 'interrupted');
            writeSync(fd, part);
            at += part.length;
          }
          fsyncSync(fd);
        } finally { closeSync(fd); }
        // 真的打開過才算備份好了。
        checkBackup(file, key);
        moveFile(file, to);
      } catch (error) { rmSync(file, { force: true }); throw error; }
      await client.call('accounting-out-done');
      return { bytes };
    },
    async import(file: string, key: Bytes, ask: (status: Extract<ImportStatus, { ask: unknown }>) => Promise<boolean>): Promise<ImportStatus> {
      const fd = openSync(file, 'r');
      try {
        if (statSync(file).size > SEALED_MAX) throw new AdminError(FILE_ERRORS.tooBig!, 'tooBig');
        const buffer = Buffer.alloc(PART_BYTES);
        for (let at = 0, n; (n = readSync(fd, buffer, 0, buffer.length, at)) > 0; at += n) await client.call('accounting-in-part', { at, data: buffer.subarray(0, n).toString('base64') });
      } finally { closeSync(fd); }
      const send = (sure: string[]) => client.call('accounting-import', { uploaded: true, key: Buffer.from(key).toString('base64'), sure }) as Promise<ImportStatus>;
      const first = await send([]);
      if (!('ask' in first) || !(await ask(first))) return first;
      return send(first.ask.map((a) => a.account));
    },
  };
}

/** 給別的軟體用的：從一份備份（或資料夾裡最新的那一份）匯出完整的副本與 CSV。 */
export function exportBackup(from: string, key: Bytes, to: string, csv: boolean, now: number, server: Pick<FileDeps, 'dataDir' | 'platform'>): { folder: string; files: number } {
  const checked = checkUserDir(to, '真的帳務');
  if (!checked.ok) throw new AdminError(checked.reason, 'bad-folder');
  if (inside(server.platform, checked.dir, realish(server.dataDir))) throw new AdminError('這是伺服器自己的資料夾：換一個，不然刪掉帳務時會漏掉這一份', 'bad-folder');
  if (cloudSynced(checked.dir)) throw new AdminError('這個資料夾看起來會同步到雲端硬碟：帳務會跟著上傳，換一個不會同步的資料夾', 'bad-folder');
  const file = newest(from);
  const copy = openCopy(file, { key, maxBytes: SEALED_MAX });
  const folder = exportFolder(now);
  const path = join(checked.dir, folder);
  try {
    mkdirSync(path);
    try {
      exportDatabase(copy, join(path, DATABASE_FILE));
      return { folder, files: 1 + (csv ? exportCsv(copy, path).length : 0) };
    } catch (error) { for (const name of readdirSync(path)) removeFile(join(path, name)); rmSync(path, { recursive: true, force: true }); throw error; }
  } finally { copy.close(); }
}
/** 資料夾裡最新的加密備份（做到一半的不算）；給的是檔就是它。 */
export function newest(from: string): string {
  let found: { path: string; at: number } | undefined;
  if (!existsSync(from)) throw new AdminError('找不到備份', 'no-data');
  if (!statSync(from).isDirectory()) return from;
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const path = join(from, entry.name);
    if (!entry.isFile() || path.endsWith(partOf('')) || !isSealed(path)) continue;
    const at = statSync(path).mtimeMs;
    if (!found || at > found.at) found = { path, at };
  }
  if (!found) throw new AdminError('這個資料夾裡沒有加密的帳務備份', 'no-data');
  return found.path;
}

export interface FileFlags { json?: boolean | undefined; csv?: boolean | undefined; from?: string | undefined; restore?: boolean | undefined; same?: string | undefined; after?: string | undefined; 'key-stdin'?: boolean | undefined }
export interface FileDeps {
  dataDir: string;
  /** 主機的部署；電腦上是 undefined。 */
  host: Platform | undefined;
  /** 這台的平台。 */
  platform: Pick<Platform, 'pathKey'>;
  /** 使用者自己帳號的保管處；這個平台沒有就丟錯誤。restoring：正要用復原碼放回去，讀不出來的舊檔改名留著、開新的。 */
  userVault(restoring?: boolean): Promise<Vault>;
  /** 讀一行，不顯示。 */
  hidden(prompt: string): Promise<string>;
  question(text: string): Promise<string>;
  connect(): Promise<AdminClient>;
  sameQuestion(status: Extract<ImportStatus, { ask: unknown }>): Promise<boolean>;
}

/** 這個指令要在這裡做的話做完、回結束代碼；用法不對是 2；不歸這裡管是 undefined。 */
export async function accountingFiles(command: string, rest: readonly string[], flags: FileFlags, deps: FileDeps): Promise<number | undefined> {
  const { host } = deps;
  const file = rest[0] === undefined ? undefined : resolve(rest[0]);
  const importing = command === 'accounting-import' && file !== undefined && (host !== undefined || (existsSync(file) && statSync(file).isFile() && isSealed(file)));
  const mine = importing || ['accounting-backup-key', 'accounting-backup', 'accounting-backup-done', 'accounting-check'].includes(command) || (command === 'accounting-export' && flags.from !== undefined);
  if (!mine) return undefined;
  const keyless = command === 'accounting-backup-key' || command === 'accounting-backup-done';
  if (rest.length !== (keyless ? 0 : 1) || (host && !flags['key-stdin'] && !keyless) || (!host && command === 'accounting-backup-done')) return 2;

  const key = async (): Promise<Bytes> => {
    if (flags['key-stdin']) return keyFrom(await deps.hidden(''));
    const saved = readBackupKey(await deps.userVault());
    if (!saved) throw new AdminError('這個帳號還沒有備份的鑰匙。第一次用：先跑 accounting-backup-key，把復原碼收好；以前做過備份（電腦重裝過）：跑 accounting-backup-key --restore，輸入復原碼', 'no-key');
    return saved;
  };
  const work = async (): Promise<{ result: unknown; lines: string[]; code?: number }> => {
    switch (command) {
      case 'accounting-backup-key': {
        if (host) throw new AdminError('備份的鑰匙在電腦上產生，不放主機', 'key');
        if (flags.restore) {
          // 先看復原碼對不對：舊的那一份可能讀不出來，要換掉它之前先有一把好的。
          const given = keyOfCode(await deps.hidden('復原碼（不顯示）：'));
          if (!given) throw new AdminError('復原碼不對：再看一次有沒有抄錯，要 56 個字', 'key');
          const vault = await deps.userVault(true);
          let saved: Bytes | undefined;
          try { saved = readBackupKey(vault); } catch { /* 看不懂的就是要換掉的 */ }
          if (saved && !Buffer.from(saved).equals(given) && await deps.question('這個帳號已經有另一把鑰匙，換掉之後，用它做的備份要靠它自己的復原碼才打得開。確定的話輸入 replace：') !== 'replace') return { result: {}, lines: ['沒有換'], code: 1 };
          await saveBackupKey(vault, given);
          return { result: {}, lines: ['放回去了：用這把鑰匙做的備份都打得開'] };
        }
        const vault = await deps.userVault();
        let saved = readBackupKey(vault);
        const fresh = saved === undefined;
        if (!saved) await saveBackupKey(vault, saved = newBackupKey());
        const code = recoveryCode(saved);
        return { result: { code, fresh }, lines: [fresh ? '備份的鑰匙做好了，存在這個 Windows 帳號' : '備份的鑰匙已經有了，沒有換', '這是它的復原碼，請收進密碼管理程式：電腦重裝之後，沒有它就打不開舊的備份', '不要貼給任何人（包含 AI 的對話）：有它和備份檔，就看得到全部的帳務', '', `  ${code}`, ''] };
      }
      case 'accounting-backup-done': {
        hostFiles(deps.dataDir, host!).backedUp();
        return { result: {}, lines: ['記下來了：電腦收到這份備份、核對過'] };
      }
      case 'accounting-check': {
        const k = await key();
        const summary = checkBackup(newest(file!), k, flags.after === undefined ? undefined : resolve(flags.after));
        return { result: summary, lines: ['打得開，內容完整', ...summaryLines(summary)] };
      }
      case 'accounting-export': {
        if (host) throw new AdminError('主機上不匯出：在電腦上從最近一份備份匯出', 'host');
        const done = exportBackup(resolve(flags.from!), await key(), rest[0]!, flags.csv === true, Date.now(), deps);
        return { result: done, lines: [`匯出好了：你給的資料夾裡多了一層 ${done.folder}，裡面 ${done.files} 個檔`, '裡面是真的持股與金額，沒有加密：不用了要自己刪'] };
      }
      case 'accounting-backup': {
        const to = existsSync(file!) && statSync(file!).isDirectory() ? join(file!, `${exportFolder(Date.now())}.sealed`) : file!;
        if (existsSync(to)) throw new AdminError('這個檔已經在了，不蓋掉', 'exists');
        if (!existsSync(dirname(to))) throw new AdminError('資料夾不存在：先建好', 'bad-folder');
        const k = await key();
        const done = host ? await hostFiles(deps.dataDir, host).backup(to, k) : await withClient((client) => pcFiles(client).backup(to, k));
        return { result: done, lines: [`備份好了：${(done.bytes / 1024 / 1024).toFixed(1)} MB，有加密`] };
      }
      default: {
        const k = await key();
        const sure = flags.same?.split(',').filter(Boolean) ?? [];
        // 給程式用的（控制面板）不在這裡問：回 ask，使用者答過再帶 --same 叫一次。
        const asked = flags.json ? async ({ ask }: { ask: { account: string }[] }) => ask.every((one) => sure.includes(one.account)) : deps.sameQuestion;
        const done = host ? await hostFiles(deps.dataDir, host).import(file!, k, sure) : await withClient((client) => pcFiles(client).import(file!, k, asked));
        if ('ask' in done) return { result: done, lines: ['沒有匯入，什麼都沒改'], code: 1 };
        return { result: done, lines: importedLines(done) };
      }
    }
  };
  const withClient = async <T>(fn: (client: AdminClient) => Promise<T>): Promise<T> => {
    const client = await deps.connect();
    // 伺服器回的原因本來就是寫給人看的，沒有路徑：照轉。
    const call: AdminClient['call'] = (name, args) => client.call(name, args).catch((error: Error) => { throw new AdminError(error.message, 'server'); });
    try { return await fn({ ...client, call }); } finally { client.close(); }
  };
  try {
    const { result, lines, code = 0 } = await work();
    console.log(flags.json ? JSON.stringify({ ok: true, result }) : lines.join('\n'));
    return flags.json ? 0 : code;
  } catch (error) {
    const known = explain(error);
    if (flags.json) console.log(JSON.stringify({ ok: false, code: known.code ?? 'failed', error: known.message })); else console.error(known.message);
    return 1;
  }
}
