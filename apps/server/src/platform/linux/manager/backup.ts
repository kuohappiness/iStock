// 換版前備份使用者的資料、換回上一版時還原（docs/tasks/linux-host.md 3.3〈更新〉、D-008 第 4 點）。只在伺服器停著時做。
// - 備份的是重抓不回來的：userdata.sqlite，有收集帳務的話加上帳務資料庫與它的設定。行情檔很大、重抓得回來，只記它的格式。
//   帳務的備份放在帳務自己的資料夾裡：使用者刪掉帳務時（accounting-delete 刪整個資料夾）備份跟著不見。
// - 還原只在「新版把格式升級過」時做：格式沒變的話舊版看得懂，留著現在的，什麼都不掉。
//   換下來的那一份不刪，改名留著（.replaced）。行情檔的格式變了就改名收起來，舊版會重新下載。
//   帳務的那幾天可能只有換下來的那一份有：已經有一份就用下一個名稱（.replaced.2），不蓋掉。
// - 加密的帳務檔照抄，格式從檔頭讀；管家沒有它的鑰匙。壞到認不出來的也照抄、不還原它：不能因為帳務壞了就整台更新不了。
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ACCOUNTING_FOLDER, DATABASE_FILE, SETTINGS_FILE } from '../../../accounting/files.ts';
import { parseObject } from './files.ts';

const USER_FILES = ['userdata.sqlite', DATABASE_FILE, SETTINGS_FILE];
const MARKET_FILE = 'market.sqlite';
const FORMATS = 'formats.json';
/** 留幾次換版的備份。 */
const KEEP = 3;

const folderOf = (dir: string) => join(dir, 'update-backups');
/** 使用者的資料在哪幾個資料夾；沒收集過帳務就沒有後面那個。 */
const placesOf = (dataDir: string) => [dataDir, join(dataDir, ACCOUNTING_FOLDER)].filter((dir, i) => i === 0 || existsSync(dir));

/**
 * 加密的帳務檔裡面資料庫的格式版本；不是加密的是 undefined。和 @istock/accounting 的 sealedFormat 一樣（有測試比），
 * 這裡另外寫：管家要在套件還沒裝好時就開得起來，不能引用它。
 */
export function sealedFormat(path: string): number | undefined {
  const head = Buffer.alloc(44);
  const fd = openSync(path, 'r');
  try { if (readSync(fd, head, 0, head.length, 0) < head.length || head.toString('latin1', 0, 16) !== 'iStock-acct-seal') return undefined; } finally { closeSync(fd); }
  return head.readUInt32BE(20);
}

/** 檔的格式版本（資料庫是 meta 表裡的 format、formatVersion，設定檔是 v），只拿來比一不一樣；讀不出來是 undefined。 */
function formatOf(path: string): string | undefined {
  try {
    if (path.endsWith('.json')) { const v = parseObject(readFileSync(path, 'utf8'))?.v; return v === undefined ? undefined : JSON.stringify(v); }
    const sealed = sealedFormat(path);
    if (sealed !== undefined) return `sealed ${sealed}`;
    const db = new DatabaseSync(path, { readOnly: true });
    try { return JSON.stringify(db.prepare("SELECT key, value FROM meta WHERE key IN ('format', 'formatVersion') ORDER BY key").all()); } finally { db.close(); }
  } catch { return undefined; }
}

const flush = (path: string) => { const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } };

/**
 * 備份一次，叫 name。做不完就丟出錯誤，不換版。
 * since：接著更早的那一次備份（要換回的還是那時候的版本）。行情檔的格式記那時候的：中間的版本可能已經把它升級了，照現在的記，換回來就看不懂。
 */
export function backupUserData(dataDir: string, name: string, since?: string): void {
  for (const dir of placesOf(dataDir)) backupFolder(dir, name, since);
}

const formatsIn = (dir: string, name: string) => { try { return parseObject(readFileSync(join(folderOf(dir), name, FORMATS), 'utf8')); } catch { return undefined; } };

function backupFolder(dataDir: string, name: string, since: string | undefined): void {
  const root = folderOf(dataDir);
  const temporary = join(root, '.new');
  rmSync(temporary, { recursive: true, force: true });
  mkdirSync(temporary, { recursive: true, mode: 0o700 });
  const formats: Record<string, string | null> = {};
  for (const file of USER_FILES) {
    const path = join(dataDir, file);
    if (!existsSync(path)) continue;
    try {
      // 帳務的檔與設定看不懂就照抄、不還原它：伺服器自己會說，不擋更新。使用者的資料看不懂時不換版。
      const asIs = file.endsWith('.json') || sealedFormat(path) !== undefined || (file === DATABASE_FILE && formatOf(path) === undefined);
      if (asIs) copyFileSync(path, join(temporary, file));
      else {
        const db = new DatabaseSync(path);
        try { db.prepare('VACUUM INTO ?').run(join(temporary, file)); } finally { db.close(); }
      }
      flush(join(temporary, file));
      formats[file] = formatOf(join(temporary, file)) ?? null;
      if (formats[file] === null && !asIs) throw new Error('備份出來的讀不出格式');
    } catch (error) {
      // 說得出是哪一個檔；作業系統與 SQLite 的錯誤只說代碼，文字裡有路徑。
      const { code, message } = error as { code?: unknown; message: string };
      throw new Error(`${file === 'userdata.sqlite' ? '使用者的資料' : file === DATABASE_FILE ? '帳務檔' : '帳務的設定'}備份不了（${typeof code === 'string' ? code : message}）`, { cause: error });
    }
  }
  const market = since === undefined ? undefined : formatsIn(dataDir, since)?.[MARKET_FILE];
  if (typeof market === 'string') formats[MARKET_FILE] = market;
  else if (existsSync(join(dataDir, MARKET_FILE))) formats[MARKET_FILE] = formatOf(join(dataDir, MARKET_FILE)) ?? null;
  writeFileSync(join(temporary, FORMATS), JSON.stringify(formats));
  flush(join(temporary, FORMATS));
  rmSync(join(root, name), { recursive: true, force: true });
  renameSync(temporary, join(root, name));
  flush(root);
  const kept = readdirSync(root).map((entry) => ({ entry, at: statSync(join(root, entry)).mtimeMs })).sort((a, b) => b.at - a.at);
  for (const { entry } of kept.filter((k) => k.entry !== name).slice(KEEP - 1)) rmSync(join(root, entry), { recursive: true, force: true });
}

/** 使用者的檔現在的格式和 name 那次備份時一樣（含一樣有那個檔）。 */
export function sameFormats(dataDir: string, name: string): boolean {
  return placesOf(dataDir).every((dir) => {
    const formats = formatsIn(dir, name);
    return formats !== undefined && USER_FILES.every((file) => (formats[file] ?? undefined) === (existsSync(join(dir, file)) ? formatOf(join(dir, file)) : undefined));
  });
}

const PARTS = ['', '-wal', '-shm'];
/** 收起來：連同還沒併進去的紀錄（-wal、-shm），改名留著。收到一半斷電的話主檔已經不在，把剩下的收完：留著會套到還原的檔上。 */
function setAside(path: string): void {
  let target = `${path}.replaced`;
  if (basename(path) === DATABASE_FILE) {
    let last = target;
    for (let n = 2; existsSync(target); n++) { last = target; target = `${path}.replaced.${n}`; }
    if (!existsSync(path)) target = last;
  } else if (existsSync(path)) for (const part of PARTS) rmSync(`${target}${part}`, { force: true });
  for (const part of PARTS) if (existsSync(`${path}${part}`)) renameSync(`${path}${part}`, `${target}${part}`);
}

/** 照備份還原，回還原了哪幾個檔。中途斷電再做一次也是對的：已經還原好的，格式就一樣了。 */
export function restoreUserData(dataDir: string, name: string): string[] {
  // 帳務的資料夾是換版之後才有的話沒有備份，不動它；使用者的資料一定要有。
  return placesOf(dataDir).filter((dir, i) => i === 0 || existsSync(join(folderOf(dir), name))).flatMap((dir) => restoreFolder(dir, name));
}

function restoreFolder(dataDir: string, name: string): string[] {
  const folder = join(folderOf(dataDir), name);
  const formats = parseObject(readFileSync(join(folder, FORMATS), 'utf8'));
  if (!formats) throw new Error('備份看不懂');
  const restored: string[] = [];
  for (const [file, format] of Object.entries(formats)) {
    const path = join(dataDir, file);
    if (format === null || formatOf(path) === format) continue;
    if (file !== MARKET_FILE) {
      copyFileSync(join(folder, file), `${path}.restoring`);
      flush(`${path}.restoring`);
    }
    setAside(path);
    restored.push(file);
    if (file === MARKET_FILE) continue;
    renameSync(`${path}.restoring`, path);
    if (formatOf(path) !== format) throw new Error('還原之後格式還是不對');
  }
  flush(dataDir);
  return restored;
}
