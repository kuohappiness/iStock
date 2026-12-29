// 換版前備份使用者的資料、換回上一版時還原（docs/tasks/linux-host.md 3.3〈更新〉、D-008 第 4 點）。只在伺服器停著時做。
// - 備份的是重抓不回來的：userdata.sqlite，有的話加上帳務資料庫。行情檔很大、重抓得回來，只記它的格式。
// - 還原只在「新版把格式升級過」時做：格式沒變的話舊版看得懂，留著現在的，什麼都不掉。
//   換下來的那一份不刪，改名留著（.replaced）。行情檔的格式變了就改名收起來，舊版會重新下載。
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseObject } from './files.ts';

const USER_FILES = ['userdata.sqlite', 'accounting.sqlite'];
const MARKET_FILE = 'market.sqlite';
const FORMATS = 'formats.json';
/** 留幾次換版的備份。 */
const KEEP = 3;

const folderOf = (dataDir: string) => join(dataDir, 'update-backups');

/** 檔的格式版本（meta 表裡的 format、formatVersion），只拿來比一不一樣；讀不出來是 undefined。 */
function formatOf(path: string): string | undefined {
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return JSON.stringify(db.prepare("SELECT key, value FROM meta WHERE key IN ('format', 'formatVersion') ORDER BY key").all()); } finally { db.close(); }
  } catch { return undefined; }
}

const flush = (path: string) => { const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } };

/** 備份一次，叫 name。做不完就丟出錯誤，不換版。 */
export function backupUserData(dataDir: string, name: string): void {
  const root = folderOf(dataDir);
  const temporary = join(root, '.new');
  rmSync(temporary, { recursive: true, force: true });
  mkdirSync(temporary, { recursive: true, mode: 0o700 });
  const formats: Record<string, string | null> = {};
  for (const file of USER_FILES) {
    const path = join(dataDir, file);
    if (!existsSync(path)) continue;
    const db = new DatabaseSync(path);
    try { db.prepare('VACUUM INTO ?').run(join(temporary, file)); } finally { db.close(); }
    flush(join(temporary, file));
    formats[file] = formatOf(join(temporary, file)) ?? null;
    if (formats[file] === null) throw new Error('備份出來的檔讀不出格式');
  }
  if (existsSync(join(dataDir, MARKET_FILE))) formats[MARKET_FILE] = formatOf(join(dataDir, MARKET_FILE)) ?? null;
  writeFileSync(join(temporary, FORMATS), JSON.stringify(formats));
  flush(join(temporary, FORMATS));
  rmSync(join(root, name), { recursive: true, force: true });
  renameSync(temporary, join(root, name));
  flush(root);
  const kept = readdirSync(root).map((entry) => ({ entry, at: statSync(join(root, entry)).mtimeMs })).sort((a, b) => b.at - a.at);
  for (const { entry } of kept.filter((k) => k.entry !== name).slice(KEEP - 1)) rmSync(join(root, entry), { recursive: true, force: true });
}

const PARTS = ['', '-wal', '-shm'];
/** 收起來：連同還沒併進去的紀錄（-wal、-shm），改名留著。收到一半斷電的話主檔已經不在，把剩下的收完：留著會套到還原的檔上。 */
function setAside(path: string): void {
  if (existsSync(path)) for (const part of PARTS) rmSync(`${path}.replaced${part}`, { force: true });
  for (const part of PARTS) if (existsSync(`${path}${part}`)) renameSync(`${path}${part}`, `${path}.replaced${part}`);
}

/** 照備份還原，回還原了哪幾個檔。中途斷電再做一次也是對的：已經還原好的，格式就一樣了。 */
export function restoreUserData(dataDir: string, name: string): string[] {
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
